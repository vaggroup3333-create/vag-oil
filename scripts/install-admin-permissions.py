#!/usr/bin/env python3
"""Pinned, fail-closed VAG Oil source/build deployment. Never restores a live database."""
from __future__ import annotations
import argparse
import fcntl
import grp
import hashlib
import gzip
import io
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

SERVICE = 'vag-oil.service'
APP = Path('/opt/vag-oil/app')
STATE = Path('/var/lib/vag-oil/state')
LEGACY_DEPENDENCIES = Path('/opt/vag-oil/app-before-finance-overview-20261031/node_modules')
DEPENDENCY_PACKAGES = ('vinext','wrangler','vite','typescript','react','react-dom')
CONFIG = Path('/etc/vag-oil')
MAINTENANCE = Path('/run/vag-oil-maintenance')
REQUIRED_GUARDS = {'lib/ledger.ts', *('scripts/'+name for name in (
    'serve-managed.mjs','serve-worker.mjs','run-framework.mjs','sites-env.mjs',
    'execution-profile.mjs','prepare-offline.mjs','build-verified.sh','sites-env.sh'))}
ALLOWED_CHANGES = {
    'package.json','app/page.tsx','app/layout.tsx','app/globals.css','app/admin-permissions.css',
    'app/api/admin-access/route.ts','app/api/store/route.ts','app/api/photos/route.ts',
    'components/admin-credentials-settings.tsx','components/admin-permissions-settings.tsx',
    'components/category-picker.tsx','components/product-photo-catalog.tsx',
    'lib/password-auth.ts','lib/admin-access.ts','lib/admin-permissions.ts'}
LEGACY_ADMIN_FLAGS={'products.edit','categories.edit','inventory.create','writeoff.create','purchases.edit',
    'purchases.post','purchases.unpost','purchases.cancel','sales.create','parties.edit','services.edit'}
KNOWN_ADMIN_FLAGS=LEGACY_ADMIN_FLAGS|{'photos.upload','finances.view'}
MAX_ARCHIVE = 8 * 1024 * 1024
MAX_CONTENT = 16 * 1024 * 1024
SHA = re.compile(r'^[0-9a-f]{64}$')

class Refusal(RuntimeError):
    pass

def require(condition, message):
    if not condition:
        raise Refusal(message)

def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'Duplicate JSON key')
        result[key] = value
    return result

def safe_relative(name):
    require(isinstance(name, str) and name and '\\' not in name, 'Invalid relative path')
    path = PurePosixPath(name)
    require(not path.is_absolute() and str(path) == name and all(
        part not in ('.','..') and re.fullmatch(r'[A-Za-z0-9._-]+', part)
        for part in path.parts), 'Unsafe relative path')
    return name

def load_bundle(bundle, expected_sha):
    bundle = Path(bundle)
    require(bundle.is_file() and not bundle.is_symlink(), 'Bundle must be a regular file')
    require(bundle.stat().st_size <= MAX_ARCHIVE, 'Bundle is too large')
    require(SHA.fullmatch(expected_sha or '') is not None and digest(bundle) == expected_sha,
            'Bundle SHA-256 mismatch')
    contents = {}
    total = 0
    try:
        with gzip.open(bundle, 'rb') as compressed:
            expanded = compressed.read(MAX_CONTENT+1)
        require(len(expanded) <= MAX_CONTENT, 'Expanded archive is too large')
        with tarfile.open(fileobj=io.BytesIO(expanded), mode='r:') as archive:
            for member in archive:
                require(member.name not in contents and member.isfile() and not member.islnk() and not member.sparse,
                        'Archive contains duplicate, directory or linked entries')
                safe_relative(member.name)
                require(member.name == 'manifest.json' or member.name.startswith('files/'),
                        'Archive contains an unexpected entry')
                require(0 <= member.size <= 2*1024*1024, 'Archive entry is too large')
                total += member.size
                require(total <= MAX_CONTENT and len(contents) < 60, 'Archive exceeds size/count limit')
                stream = archive.extractfile(member)
                require(stream is not None, 'Missing archive content')
                value = stream.read(member.size+1)
                require(len(value) == member.size, 'Truncated archive content')
                contents[member.name] = value
    except (tarfile.TarError, OSError) as error:
        raise Refusal('Cannot read deployment bundle') from error
    require('manifest.json' in contents, 'Bundle has no manifest')
    try:
        manifest = json.loads(contents.pop('manifest.json'), object_pairs_hook=unique_object)
    except (ValueError, UnicodeError) as error:
        raise Refusal('Invalid deployment manifest') from error
    require(isinstance(manifest, dict) and set(manifest) == {'release','files','guards'},
            'Invalid manifest fields')
    require(isinstance(manifest['release'], str) and re.fullmatch(r'0\.67\.[0-9]+', manifest['release']),
            'Invalid release number')
    files, guards = manifest['files'], manifest['guards']
    require(isinstance(files, dict) and 1 <= len(files) <= 30 and isinstance(guards, dict),
            'Invalid manifest maps')
    require(REQUIRED_GUARDS <= set(guards), 'Runtime and ledger guards are required')
    for name, sha in guards.items():
        safe_relative(name)
        require(name.startswith(('lib/','scripts/','app/','components/')) and Path(name).suffix in ('.ts','.tsx','.css','.mjs','.sh','.json') and isinstance(sha,str) and SHA.fullmatch(sha), 'Invalid guard')
    payload = {}
    for name, record in files.items():
        safe_relative(name)
        require(name in ALLOWED_CHANGES and isinstance(record, dict) and set(record) == {'before','after'},
                'Unapproved source change')
        require(record['before'] is None or isinstance(record['before'], str) and SHA.fullmatch(record['before']),
                'Invalid preimage hash')
        require(isinstance(record['after'], str) and SHA.fullmatch(record['after']), 'Invalid result hash')
        member = 'files/'+name
        require(member in contents and hashlib.sha256(contents[member]).hexdigest() == record['after'],
                'Source content SHA-256 mismatch')
        payload[name] = contents.pop(member)
    require(not contents, 'Unlisted archive files')
    return manifest, payload

def guarded_path(root, relative):
    target = root / safe_relative(relative)
    current = root
    for part in PurePosixPath(relative).parts:
        current = current / part
        require(not current.is_symlink(), 'Source path contains a symlink: '+relative)
    require(target.resolve().is_relative_to(root.resolve()), 'Source path escapes application')
    return target

def verify_preimages(app, manifest):
    for name, sha in manifest['guards'].items():
        path = guarded_path(app, name)
        require(path.is_file() and digest(path) == sha, 'Installed guard differs: '+name)
    for name, record in manifest['files'].items():
        path = guarded_path(app, name)
        if record['before'] is None:
            require(not path.exists(), 'New file already exists: '+name)
        else:
            require(path.is_file() and digest(path) == record['before'], 'Installed source differs: '+name)

def metadata(path):
    info = path.lstat()
    return {'mode':stat.S_IMODE(info.st_mode),'uid':info.st_uid,'gid':info.st_gid,
            'link':os.readlink(path) if path.is_symlink() else None}

def private_json(path, value):
    with Path(path).open('x', encoding='utf-8') as stream:
        os.chmod(path, 0o600)
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.flush(); os.fsync(stream.fileno())

def regular_tree_size(root):
    return sum(path.stat().st_size for path in root.rglob('*') if path.is_file() and not path.is_symlink())

def business_summary(root):
    records = []
    database_count = 0
    for path in sorted((root/'v3/d1').rglob('*.sqlite')):
        uri = path.as_uri()+'?mode=ro'
        with sqlite3.connect(uri, uri=True, timeout=5) as database:
            if database.execute("SELECT 1 FROM sqlite_master WHERE name='ledgers'").fetchone():
                database_count += 1
                for key, data, version in database.execute('SELECT id,data,version FROM ledgers ORDER BY id'):
                    records.append((key, version, hashlib.sha256(data.encode()).hexdigest()))
    require(database_count and records, 'No business ledger found at the verified state path')
    value = json.dumps(sorted(records), separators=(',',':')).encode()
    return {'sha256':hashlib.sha256(value).hexdigest(),'ledgers':len(records),'databases':database_count}

def verify_photos(root):
    from urllib.parse import quote
    refs, objects = set(), {}
    for path in root.rglob('*.sqlite'):
        with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=5) as database:
            tables = {row[0] for row in database.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if 'ledgers' in tables:
                for key, raw in database.execute('SELECT id,data FROM ledgers'):
                    owner, mode = key.rsplit(':', 1)
                    for product in json.loads(raw).get('products', []):
                        if product.get('imageKey'):
                            refs.add('product-photos/'+quote(owner, safe='')+'/'+mode+'/'+product['imageKey'])
            if '_mf_objects' in tables:
                objects.update({key:(blob,size) for key,blob,size in database.execute('SELECT key,blob_id,size FROM _mf_objects')})
    blobs = {path.name:path for path in (root/'v3/r2').rglob('*') if path.is_file()}
    for ref in refs:
        require(ref in objects, 'A referenced photo is missing from copied state')
        blob, size = objects[ref]
        require(blob in blobs and blobs[blob].stat().st_size == size, 'A photo blob is incomplete')
    return len(refs)

def snapshot_state(source, destination):
    require(source.resolve() != destination.resolve() and not destination.exists(), 'Invalid snapshot path')
    before = business_summary(source)
    destination.mkdir(mode=0o700)
    for path in source.rglob('*'):
        require(not path.is_symlink(), 'State contains an unsupported symlink')
        if not path.is_file() or path.name.endswith(('-wal','-shm')):
            continue
        target = destination/path.relative_to(source)
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if path.suffix == '.sqlite':
            with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=5) as original:
                with sqlite3.connect(target) as copied:
                    original.backup(copied)
                    require(copied.execute('PRAGMA integrity_check').fetchall() == [('ok',)],
                            'Copied database integrity failed')
        else:
            shutil.copy2(path, target)
    require(before == business_summary(source) == business_summary(destination), 'Ledger changed during snapshot')
    photo_count = verify_photos(destination)
    manifest = {str(path.relative_to(destination)):digest(path) for path in destination.rglob('*') if path.is_file()}
    for name, sha in manifest.items():
        require(digest(destination/name) == sha, 'Copied state checksum mismatch')
    return {'business':before,'photos':photo_count,'files':manifest}

def read_credentials(app):
    records={}
    for directory in (app,app/'dist/server'):
        for path in directory.iterdir():
            if path.name.startswith(('.env','.dev.vars')):
                require(path.is_file() and path.stat().st_size <= 1024*1024, 'Unsupported credential configuration entry')
                if path.is_symlink():
                    require(path.resolve().is_relative_to(CONFIG) or path.resolve().is_relative_to(app), 'Unsupported credential symlink target')
                records[str(path.relative_to(app))]={'bytes':path.read_bytes(),'meta':metadata(path)}
    return records

def verify_snapshot_links(app, configuration, credentials):
    for root in (app/'dist',configuration):
        for path in root.rglob('*'):
            if path.is_symlink():
                name=str(path.relative_to(app)) if path.is_relative_to(app) else ''
                require(root == app/'dist' and name in credentials and path.is_file(),
                        'Backup tree contains an unsupported symlink')

def verify_cgroup_empty(root):
    if root.exists():
        for path in [root/'cgroup.procs',*root.rglob('cgroup.procs')]:
            if path.exists():require(not path.read_text().strip(), 'VAG Oil still has running worker processes')

def ensure_legacy_rollback_access(state):
    # Old source ignores granular policy even after a fresh login. Sessions alone are not a guard.
    for path in (state/'v3/d1').rglob('*.sqlite'):
        try:
            with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=5) as database:
                if not database.execute("SELECT 1 FROM sqlite_master WHERE name='pos_admin_access'").fetchone():continue
                row=database.execute('SELECT permissions FROM pos_admin_access WHERE id=1').fetchone()
                if row is None:continue
                try:permissions=json.loads(row[0])
                except (ValueError,TypeError):permissions=None
                valid=(isinstance(permissions,list) and all(isinstance(value,str) and value in KNOWN_ADMIN_FLAGS for value in permissions)
                       and len(set(permissions)) == len(permissions))
                require(valid and LEGACY_ADMIN_FLAGS <= set(permissions),
                        'Old administrator permissions would expand after rollback; manual recovery is required')
        except sqlite3.Error as error:
            raise Refusal('Cannot verify administrator policy for safe old-code recovery') from error

def replace_source(app, name, content, uid, gid, mode):
    path = guarded_path(app, name)
    missing=[];directory=path.parent
    while not directory.exists():missing.append(directory);directory=directory.parent
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    for directory in reversed(missing):
        directory.chmod(0o755);os.chown(directory,uid,gid)
    fd, temporary = tempfile.mkstemp(prefix='.admin-update-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content); stream.flush(); os.fsync(stream.fileno())
        os.chmod(temporary, mode); os.chown(temporary, uid, gid)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)

def chown_tree(root, uid, gid):
    for path in [root, *root.rglob('*')]:
        os.chown(path, uid, gid, follow_symlinks=False)

def verify_dependency_links(root):
    for path in root.rglob('*'):
        if path.is_symlink():
            require(not Path(os.readlink(path)).is_absolute() and path.resolve().is_relative_to(root),
                    'Absolute/external dependency symlink is unsupported')

def verify_stage_links(app, credential_names, validated_dependency_alias=None):
    excluded={'.git','.selfhost-data','.wrangler','.sites-runtime','dist','.next'}
    for path in app.rglob('*'):
        relative=path.relative_to(app)
        if relative.parts[0] in excluded or str(relative) in credential_names:continue
        if validated_dependency_alias is not None and path == validated_dependency_alias:continue
        if path.is_symlink():
            require(not Path(os.readlink(path)).is_absolute() and path.resolve().is_relative_to(app),
                    'Source copy contains an absolute/external symlink: '+str(relative))

def resolve_dependency_root(app):
    alias=app/'node_modules'
    require(alias.is_dir(), 'Installed dependency directory is unavailable')
    canonical=alias.resolve()
    if alias.is_symlink():
        require(canonical == LEGACY_DEPENDENCIES,
                'Dependency alias points outside the approved VAG Oil dependency tree')
    else:
        require(canonical == alias, 'Installed dependency directory has an unexpected canonical path')
    require(canonical.is_dir() and not canonical.is_symlink() and canonical.resolve() == canonical,
            'Canonical VAG Oil dependency directory is not a real directory')
    verify_dependency_links(canonical)
    return canonical

def inode_identity(path, *, link=False):
    info=path.lstat() if link else path.stat()
    return {'device':info.st_dev,'inode':info.st_ino,'uid':info.st_uid,'gid':info.st_gid,'mode':stat.S_IMODE(info.st_mode)}

def dependency_snapshot(app, expected_root=None):
    canonical=resolve_dependency_root(app)
    require(expected_root is None or canonical == expected_root, 'Approved dependency root changed')
    alias=app/'node_modules'
    packages={}
    for name in DEPENDENCY_PACKAGES:
        package=canonical/name/'package.json'
        require(package.is_file() and package.resolve().is_relative_to(canonical),
                'Installed dependency is missing or external: '+name)
        packages[name]=digest(package)
    locks={}
    for name in ('pnpm-lock.yaml','package-lock.json'):
        path=guarded_path(app,name)
        if path.exists():
            require(path.is_file(), 'Dependency lockfile is not a regular file')
            locks[name]=digest(path)
    require(locks, 'Existing dependency lockfile is missing')
    return {'canonical':str(canonical),'root':inode_identity(canonical),
            'entry':inode_identity(alias,link=True),'link':os.readlink(alias) if alias.is_symlink() else None,
            'lockfiles':locks,'packages':packages}

def verify_staged_dependencies(stage, source_root, snapshot):
    target=stage/'node_modules'
    require(target.is_dir() and not target.is_symlink() and target.resolve() == target,
            'Staged dependencies must be a real isolated directory')
    require(not os.path.samestat(target.stat(),source_root.stat()), 'Staged dependencies share the live directory inode')
    verify_dependency_links(target)
    for name, expected in snapshot['packages'].items():
        package=target/name/'package.json'
        require(package.is_file() and package.resolve().is_relative_to(target) and digest(package) == expected,
                'Staged dependency metadata differs: '+name)
        require(not os.path.samestat(package.stat(),(source_root/name/'package.json').stat()),
                'Staged dependency file is hard-linked to production')
    for name, expected in snapshot['lockfiles'].items():
        require((stage/name).is_file() and digest(stage/name) == expected, 'Staged dependency lockfile differs')

def trusted_executable(candidates):
    for candidate in candidates:
        path = Path(candidate)
        if path.is_file() and os.access(path, os.X_OK):
            info = path.resolve().stat()
            if info.st_uid == 0 and not info.st_mode & 0o022:
                return str(path.resolve())
    raise Refusal('Required trusted executable is unavailable: '+candidates[0])

def process_identity(pid, proc_root=Path('/proc')):
    require(isinstance(pid,int) and pid > 1, 'Cannot identify running VAG Oil process')
    try:
        raw=(proc_root/str(pid)/'stat').read_text()
        fields=raw[raw.rfind(')')+1:].split()
        require(len(fields) >= 20 and fields[19].isdigit(), 'Cannot verify VAG Oil process identity')
        return (pid,fields[19])
    except OSError as error:
        raise Refusal('Running VAG Oil process is unavailable; retry preflight') from error

def trusted_service_node(pid, proc_root=Path('/proc')):
    # /proc identifies the already-running service binary, never the caller's PATH.
    identity=process_identity(pid,proc_root)
    link=proc_root/str(pid)/'exe'
    try:target=os.readlink(link)
    except OSError as error:
        raise Refusal('Cannot inspect running VAG Oil executable; no Node path was guessed') from error
    path=Path(target)
    require(path.is_absolute() and path.name in ('node','nodejs'),
            'Running VAG Oil executable is not a node/nodejs binary')
    require(path.is_file() and os.access(path,os.X_OK), 'Running Node binary is unavailable at '+str(path))
    resolved=path.resolve()
    require(resolved.name in ('node','nodejs'), 'Resolved service executable is not node/nodejs')
    info=resolved.stat()
    require(info.st_uid == 0 and not info.st_mode & 0o022,
            'Running Node binary is not trusted (owner/mode): '+str(resolved))
    selected=trusted_executable([str(resolved)])
    # A root-owned file in a replaceable parent is not a trusted executable.
    for directory in dict.fromkeys([*path.parents,*resolved.parents]):
        info=directory.stat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                'Running Node binary has an unsafe parent directory: '+str(directory))
    current=path.stat();running=link.stat()
    require((current.st_dev,current.st_ino) == (running.st_dev,running.st_ino),
            'Running Node executable changed on disk; retry preflight')
    require(process_identity(pid,proc_root) == identity and os.readlink(link) == target,
            'Running VAG Oil process changed during Node discovery; retry preflight')
    return selected,identity

def node_search_path(node):
    return ':'.join(dict.fromkeys([str(Path(node).parent),'/usr/local/bin','/usr/bin','/bin']))

def translated_stage_path(value, stage, app):
    if isinstance(value,str) and Path(value).is_absolute() and Path(value).is_relative_to(stage):
        return str(app/Path(value).relative_to(stage))
    return value

def binding_comparison(config, stage=None, app=None):
    result=json.loads(json.dumps(config))
    if stage is not None:
        for database in result.get('d1_databases',[]):
            if 'migrations_dir' in database:
                database['migrations_dir']=translated_stage_path(database['migrations_dir'],stage,app)
    return result

def verify_runtime_paths(config, stage):
    directory=stage/'dist/server'
    require(isinstance(config.get('main'),str), 'Runtime entry point is missing')
    assets=config.get('assets')
    require(isinstance(assets,dict) and isinstance(assets.get('directory'),str), 'Runtime assets directory is missing')
    main=Path(config['main']);main=main if main.is_absolute() else directory/main
    public=Path(assets['directory']);public=public if public.is_absolute() else directory/public
    require(main.resolve().is_relative_to(stage/'dist') and main.is_file(), 'Runtime entry escapes the staged build')
    require(public.resolve() == stage/'dist/client' and public.is_dir(), 'Runtime assets escape the staged build')

def relocate_runtime_config(stage, app):
    path=stage/'dist/server/wrangler.json';config=json.loads(path.read_text())
    verify_runtime_paths(config,stage)
    config['main']=translated_stage_path(config['main'],stage,app)
    config['assets']['directory']=translated_stage_path(config['assets']['directory'],stage,app)
    for database in config.get('d1_databases',[]):
        if 'migrations_dir' in database:
            database['migrations_dir']=translated_stage_path(database['migrations_dir'],stage,app)
    path.write_text(json.dumps(config,ensure_ascii=False,indent=2))

def no_proxy_opener():
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs): return None
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

def request_local(port, path, limit=1024*1024):
    require(isinstance(port, int) and 1024 <= port <= 65535, 'Invalid local port')
    try:
        with no_proxy_opener().open('http://127.0.0.1:'+str(port)+path, timeout=5) as response:
            return response.status, response.read(limit), response.headers
    except urllib.error.HTTPError as error:
        return error.code, error.read(limit), error.headers

def check_http(port, *, new_route):
    status, body, _ = request_local(port, '/vag-oil/api/health', 1024)
    require(status == 200 and json.loads(body) == {'ok':True}, 'Readiness check failed')
    status, body, _ = request_local(port, '/vag-oil/api/auth', 2048)
    require(status == 200 and json.loads(body).get('authenticated') is False, 'Authentication configuration check failed')
    if new_route:
        status, body, _ = request_local(port, '/vag-oil/api/admin-access', 2048)
        require(status == 401 and isinstance(json.loads(body).get('error'), str), 'New permissions route is not protected')
    status, body, headers = request_local(port, '/vag-oil/')
    require(status == 200 and 'text/html' in headers.get('Content-Type','') and b'<html' in body.lower(), 'Login page did not render')
    for asset in ('cashier-sw.js','cashier.webmanifest','director.webmanifest'):
        status, body, _ = request_local(port, '/vag-oil/'+asset)
        require(status == 200 and body and not body.lstrip().lower().startswith(b'<!doctype html'), 'Application asset is missing: '+asset)

class Deployment:
    def __init__(self, app, bundle, expected_sha, *, preflight_only=False):
        self.app = Path(app)
        self.bundle = Path(bundle)
        self.expected_sha = expected_sha
        self.preflight_only = preflight_only
        self.job = None; self.stage = None; self.backup = None
        self.marker_fd = None; self.marker_inode = None
        self.activation_started = False; self.stopped = False; self.smoke_process = None
        self.changed = []; self.dist_moved = False; self.new_dist_installed = False
        self.credentials = {}; self.environment = {}; self.before = None; self.supplementary_groups=[]
        self.receipt = {'format':'vag-oil-admin-install-v1','startedAt':datetime.now(timezone.utc).isoformat()}

    def command(self, args, *, timeout=30):
        result = subprocess.run(args, capture_output=True, timeout=timeout, check=False)
        if self.job:
            with (self.job/'commands.log').open('ab') as log:
                os.chmod(log.name, 0o600)
                # Output may contain configuration values; keep logs private, never forward to stdout.
                log.write(result.stdout); log.write(result.stderr)
        require(result.returncode == 0, 'A deployment command failed; see the private deployment log')
        return result.stdout.decode(errors='replace')

    def service_properties(self):
        output = self.command([self.systemctl,'show',SERVICE,'--property=ActiveState,MainPID,User,Group,WorkingDirectory,ExecStart,KillMode,ControlGroup'])
        return dict(line.split('=',1) for line in output.splitlines() if '=' in line)

    def preflight(self):
        require(os.geteuid() == 0, 'Run this installer as root')
        require(self.app == APP and self.app.resolve() == self.app and self.app.is_dir(), 'Unexpected application path')
        script_info = Path(__file__).resolve().stat()
        require(script_info.st_uid == 0 and not script_info.st_mode & 0o022, 'Installer must be root-owned and not group/world writable')
        require(self.bundle.stat().st_uid == 0 and not self.bundle.stat().st_mode & 0o022, 'Bundle must be protected and owned by root')
        self.manifest, self.payload = load_bundle(self.bundle, self.expected_sha)
        verify_preimages(self.app, self.manifest)
        self.systemctl = trusted_executable(['/usr/bin/systemctl','/bin/systemctl'])
        self.systemd_run = trusted_executable(['/usr/bin/systemd-run','/bin/systemd-run'])
        self.cp = trusted_executable(['/usr/bin/cp','/bin/cp'])
        self.properties = self.service_properties()
        require(self.properties.get('ActiveState') == 'active', 'VAG Oil must already be active before deployment')
        require(self.properties.get('WorkingDirectory') == str(self.app), 'Service working directory differs')
        require(str(self.app/'scripts/serve-managed.mjs') in self.properties.get('ExecStart',''), 'Service launcher is not the verified managed launcher')
        require(self.properties.get('KillMode') in ('control-group','mixed'), 'Service must stop its entire process group')
        control=self.properties.get('ControlGroup','')
        require(control.startswith('/') and '..' not in PurePosixPath(control).parts and PurePosixPath(control).name == SERVICE, 'Unknown VAG Oil control group')
        require(Path('/sys/fs/cgroup/cgroup.controllers').is_file(), 'cgroup v2 is required for worker shutdown verification')
        self.cgroup_path=Path('/sys/fs/cgroup')/control.lstrip('/')
        pid = int(self.properties.get('MainPID') or 0)
        require(pid > 1, 'Cannot identify running VAG Oil process')
        self.node,self.service_identity=trusted_service_node(pid)
        self.node_path=node_search_path(self.node)
        self.verify_service_identity()
        pairs = Path('/proc/'+str(pid)+'/environ').read_bytes().split(b'\0')
        self.environment = {key.decode():value.decode() for pair in pairs if b'=' in pair for key,value in [pair.split(b'=',1)]}
        require(Path(self.environment.get('VAG_OIL_STATE',str(STATE))).resolve() == STATE, 'Unknown production state path')
        config = Path(self.environment.get('VAG_OIL_CONFIG',str(self.app/'dist/server/wrangler.json')))
        if not config.is_absolute(): config = self.app/config
        require(config.resolve() == self.app/'dist/server/wrangler.json', 'Unknown runtime configuration path')
        self.port = int(self.environment.get('VAG_OIL_PORT','9088'))
        require(1024 <= self.port <= 65535, 'Invalid production port')
        username = self.properties.get('User') or 'root'
        self.user = pwd.getpwuid(int(username)) if username.isdigit() else pwd.getpwnam(username)
        status=dict(line.split(':',1) for line in Path('/proc/'+str(pid)+'/status').read_text().splitlines() if ':' in line)
        self.uid = self.user.pw_uid
        self.gid = int(status['Gid'].split()[1])
        self.supplementary_groups=[int(value) for value in status.get('Groups','').split()]
        configured_group=self.properties.get('Group')
        if configured_group:
            expected_gid=int(configured_group) if configured_group.isdigit() else grp.getgrnam(configured_group).gr_gid
            require(expected_gid == self.gid, 'Service group and running process differ')
        process_uid = int(status['Uid'].split()[1])
        require(process_uid == self.uid, 'Service user and running process differ')
        node_version = self.command([self.node,'--version']).strip()
        version = tuple(map(int,node_version.lstrip('v').split('.')[:3]))
        require(version >= (22,13,0), 'Node version is too old')
        require(STATE.is_dir() and STATE.resolve() == STATE, 'Verified production state is unavailable')
        require(CONFIG.is_dir() and CONFIG.resolve() == CONFIG, 'Verified private configuration directory is unavailable')
        require((self.app/'dist').is_dir() and not (self.app/'dist').is_symlink() and config.is_file(), 'Current build is missing')
        self.dependency_root=resolve_dependency_root(self.app)
        self.dependency_guard=dependency_snapshot(self.app,self.dependency_root)
        require(not MAINTENANCE.exists(), 'Another maintenance operation is active')
        self.old_config = json.loads(config.read_text())
        self.before = business_summary(STATE)
        self.collect_credentials()
        verify_stage_links(self.app,self.credentials,self.app/'node_modules' if (self.app/'node_modules').is_symlink() else None)
        verify_snapshot_links(self.app,CONFIG,self.credentials)
        self.source_meta = {name:metadata(self.app/name) for name, entry in self.manifest['files'].items() if entry['before'] is not None}
        if 'package.json' in self.payload:
            old = json.loads((self.app/'package.json').read_text()); new = json.loads(self.payload['package.json'])
            require(new.pop('version',None) == self.manifest['release'], 'Package release does not match manifest')
            old.pop('version',None); require(old == new, 'Dependency/package configuration changes are not permitted')
        source_size=regular_tree_size(self.app)
        if self.dependency_root != self.app/'node_modules':source_size+=regular_tree_size(self.dependency_root)
        self.required_bytes = 2*regular_tree_size(STATE)+2*regular_tree_size(CONFIG)+source_size+2*regular_tree_size(self.app/'dist')+1024*1024*1024
        require(shutil.disk_usage(self.app).free >= self.required_bytes, 'Insufficient free disk space for staging and verified backups')
        available = next((int(line.split()[1])*1024 for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:')),0)
        require(available >= 2400*1024*1024, 'Insufficient available memory for a bounded build')
        check_http(self.port, new_route=False)
        self.verify_service_identity()
        self.receipt.update(release=self.manifest['release'],bundleSha256=self.expected_sha,
                            before=self.before,serviceUser=username,node=node_version,dependencies=self.dependency_guard)

    def verify_dependencies_unchanged(self):
        require(dependency_snapshot(self.app,self.dependency_root) == self.dependency_guard,
                'VAG Oil dependency alias, directory, lockfile or package metadata changed during preparation')

    def verify_service_identity(self):
        current=self.service_properties()
        require(current.get('ActiveState') == 'active'
                and current.get('MainPID') == self.properties.get('MainPID')
                and all(current.get(key) == self.properties.get(key) for key in ('WorkingDirectory','ExecStart','ControlGroup'))
                and process_identity(int(current.get('MainPID') or 0)) == self.service_identity,
                'Running VAG Oil service changed during preflight; retry verification')

    def collect_credentials(self):
        self.credentials=read_credentials(self.app)

    def verify_credentials_unchanged(self):
        require(read_credentials(self.app) == self.credentials,
                'Login configuration changed during preparation; no credential values were changed')

    def create_job(self):
        for directory in (self.app.parent,*self.app.parent.parents):
            require(directory.stat().st_uid == 0 and not directory.stat().st_mode & 0o022, 'Deployment parent is not root-controlled')
        base = self.app.parent/'admin-updates'
        require(not base.is_symlink(), 'Deployment directory cannot be linked')
        base.mkdir(mode=0o711, exist_ok=True)
        require(base.stat().st_uid == 0 and not base.stat().st_mode & 0o022, 'Deployment directory is not root-controlled')
        base.chmod(0o711)
        require(base.stat().st_dev == self.app.stat().st_dev, 'Staging must share the application filesystem')
        self.job = Path(tempfile.mkdtemp(prefix='admin-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-',dir=base))
        self.job.chmod(0o711)
        self.stage = self.job/'stage'; self.stage.mkdir(mode=0o700)
        self.backup = self.job/'backup'; self.backup.mkdir(mode=0o700)
        private_json(self.job/'manifest.json', self.manifest)
        self.lock_fd = os.open(str(base/'install.lock'),os.O_CREAT|os.O_RDWR,0o600)
        try: fcntl.flock(self.lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise Refusal('Another VAG Oil installation is running')

    def stage_build(self):
        self.verify_dependencies_unchanged()
        excluded = {'.git','.selfhost-data','.wrangler','.sites-runtime','dist','.next','node_modules'}
        for path in self.app.iterdir():
            if path.name not in excluded:
                self.command([self.cp,'-a','--reflink=auto','--',str(path),str(self.stage/path.name)],timeout=300)
        dependencies=self.stage/'node_modules';dependencies.mkdir(mode=0o700)
        self.command([self.cp,'-a','--reflink=auto','--',str(self.dependency_root)+'/.',str(dependencies)],timeout=300)
        self.verify_dependencies_unchanged()
        verify_staged_dependencies(self.stage,self.dependency_root,self.dependency_guard)
        profile = self.app/'.sites-runtime/execution-profile.json'
        if profile.is_file():
            destination = self.stage/'.sites-runtime'; destination.mkdir(mode=0o700)
            shutil.copy2(profile,destination/profile.name)
        for name, content in self.payload.items():
            target = self.stage/name; target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(content)
        for name, record in self.credentials.items():
            if name.startswith('dist/server/'):continue
            target=self.stage/name
            if target.is_symlink():target.unlink()
            target.write_bytes(record['bytes']);target.chmod(0o600)
        # Only staged files receive ownership changes; never recursively chown production.
        chown_tree(self.stage,self.uid,self.gid)
        unit = 'vag-oil-admin-build-'+self.job.name.replace('_','-')
        command = [self.systemd_run,'--wait','--pipe','--collect','--unit='+unit,
                   '--uid='+str(self.uid),'--gid='+str(self.gid),
                   '--property=WorkingDirectory='+str(self.stage),
                   '--property=SupplementaryGroups='+' '.join(map(str,self.supplementary_groups)),
                   '--property=MemoryMax=2200M','--property=RuntimeMaxSec=900',
                   '--setenv=PATH='+self.node_path,
                   '--setenv=NODE_OPTIONS=--max-old-space-size=1536',
                   '--setenv=WRANGLER_SEND_METRICS=false','--setenv=CLOUDFLARE_CF_FETCH_ENABLED=false',
                   '--setenv=VAG_OIL_STATE='+str(self.stage/'unused-build-state'),
                   self.node,str(self.stage/'scripts/run-framework.mjs'),'build']
        self.build_unit=unit+'.service'
        try:self.command(command,timeout=930)
        finally:
            subprocess.run([self.systemctl,'stop',self.build_unit],capture_output=True,timeout=30,check=False)
        self.validate_build()

    def validate_build(self):
        dist = self.stage/'dist'
        config = dist/'server/wrangler.json'
        require(config.is_file() and config.resolve().is_relative_to(dist), 'Build did not create runtime configuration')
        new_config = json.loads(config.read_text())
        verify_runtime_paths(new_config,self.stage)
        comparison=binding_comparison(new_config,self.stage,self.app)
        for key in ('d1_databases','r2_buckets','vars','services','compatibility_date','compatibility_flags'):
            require(comparison.get(key) == self.old_config.get(key), 'Runtime bindings/configuration changed unexpectedly: '+key)
        for name, record in self.credentials.items():
            if name.startswith('dist/server/'):
                target = self.stage/name
                if target.is_symlink(): target.unlink()
                target.parent.mkdir(parents=True,exist_ok=True)
                target.write_bytes(record['bytes']); target.chmod(0o600); os.chown(target,self.uid,self.gid)
        for name, content in self.payload.items():
            require(digest(self.stage/name) == hashlib.sha256(content).hexdigest(), 'Build modified a protected source file')
        for name, original_sha in self.manifest['guards'].items():
            expected=self.manifest['files'][name]['after'] if name in self.manifest['files'] else original_sha
            require(digest(guarded_path(self.stage,name)) == expected, 'Build modified a protected guard: '+name)
        verify_staged_dependencies(self.stage,self.dependency_root,self.dependency_guard)
        for name in ('cashier-sw.js','cashier.webmanifest','director.webmanifest'):
            require((dist/'client/vag-oil'/name).is_file(), 'Offline application asset missing: '+name)
        sw = (dist/'client/vag-oil/cashier-sw.js').read_text()
        require('__CASHIER_BUILD_VERSION__' not in sw and '/*__CASHIER_ASSETS__*/[]' not in sw, 'Offline assets were not prepared')
        require(any((dist/'client/vag-oil/_next/static').rglob('*.js')), 'Compiled JavaScript assets missing')

    def begin_maintenance(self):
        self.verify_dependencies_unchanged()
        self.verify_credentials_unchanged()
        verify_snapshot_links(self.app,CONFIG,self.credentials)
        self.marker_fd = os.open(str(MAINTENANCE),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        os.write(self.marker_fd,self.job.name.encode()); os.fsync(self.marker_fd)
        self.marker_inode = os.fstat(self.marker_fd).st_ino
        self.stopped = True
        self.command([self.systemctl,'stop',SERVICE],timeout=60)
        props = self.service_properties()
        require(props.get('ActiveState') == 'inactive' and int(props.get('MainPID') or 0) == 0, 'VAG Oil did not stop cleanly')
        verify_cgroup_empty(self.cgroup_path)

    def make_backup(self):
        verify_preimages(self.app,self.manifest)
        captured = snapshot_state(STATE,self.backup/'state')
        shutil.copytree(CONFIG,self.backup/'config',symlinks=False)
        shutil.copytree(self.app/'dist',self.backup/'dist',symlinks=False)
        for name, record in self.manifest['files'].items():
            if record['before'] is not None:
                target = self.backup/'code'/name; target.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
                shutil.copy2(self.app/name,target)
                require(digest(target) == record['before'], 'Old source backup mismatch')
        self.backup_summary = captured['business']
        files = {str(path.relative_to(self.backup)):digest(path) for path in self.backup.rglob('*') if path.is_file()}
        private_json(self.backup/'verified-manifest.json',{'state':captured,'files':files,'createdAt':datetime.now(timezone.utc).isoformat()})
        for name, sha in files.items(): require(digest(self.backup/name) == sha, 'Backup verification failed')

    def smoke(self):
        clone = self.job/'smoke-state'
        require(clone.resolve() != STATE and not clone.exists(), 'Smoke state must be a fresh private copy')
        shutil.copytree(self.backup/'state',clone,symlinks=False)
        require(business_summary(clone) == self.backup_summary, 'Smoke copy differs from snapshot')
        chown_tree(clone,self.uid,self.gid)
        sockets=[]
        try:
            for _ in range(2):
                sock=socket.socket();sock.bind(('127.0.0.1',0));sockets.append(sock)
            ports=[sock.getsockname()[1] for sock in sockets]
        finally:
            for sock in sockets:sock.close()
        require(self.port not in ports and len(set(ports)) == 2, 'Smoke ports collide')
        environment={key:value for key,value in self.environment.items() if key.startswith('POS_') or key in ('LANG','LC_ALL','TZ')}
        runtime=self.stage/'.smoke-runtime'
        environment.update(PATH=self.node_path,VAG_OIL_STATE=str(clone),VAG_OIL_CONFIG=str(self.stage/'dist/server/wrangler.json'),
                         VAG_OIL_PORT=str(ports[0]),VAG_OIL_BACKEND_PORT=str(ports[1]),
                         SITES_RUNTIME_ROOT=str(runtime),WRANGLER_LOG_PATH=str(runtime/'logs'),
                         WRANGLER_REGISTRY_PATH=str(runtime/'dev-registry'),MINIFLARE_REGISTRY_PATH=str(runtime/'registry'),
                         WRANGLER_SEND_METRICS='false',CLOUDFLARE_CF_FETCH_ENABLED='false',
                         NODE_OPTIONS='--max-old-space-size=1536')
        require(Path(environment['VAG_OIL_STATE']).resolve() != STATE, 'Smoke isolation guard failed')
        with (self.job/'smoke.log').open('xb') as log:
            os.chmod(log.name,0o600)
            self.smoke_process=subprocess.Popen([self.node,str(self.stage/'scripts/serve-managed.mjs')],
                cwd=self.stage,env=environment,stdout=log,stderr=subprocess.STDOUT,start_new_session=True,
                user=self.uid,group=self.gid,extra_groups=self.supplementary_groups)
            deadline=time.monotonic()+40
            try:
                while True:
                    require(self.smoke_process.poll() is None, 'Isolated worker exited')
                    try:
                        check_http(ports[0],new_route=True);break
                    except (Refusal,ValueError,OSError):
                        if time.monotonic() >= deadline:raise Refusal('Isolated runtime checks failed')
                        time.sleep(0.5)
            finally:self.stop_smoke()
        require(business_summary(clone) == self.backup_summary, 'Smoke check unexpectedly changed business records')
        require(business_summary(STATE) == self.backup_summary, 'Production state changed while stopped')

    def stop_smoke(self):
        process=self.smoke_process
        if process is not None:
            try:os.killpg(process.pid,signal.SIGTERM)
            except ProcessLookupError:pass
            try:process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                try:os.killpg(process.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                process.wait(timeout=10)
        self.smoke_process=None

    def restore_live_credential_references(self):
        for name, record in self.credentials.items():
            if not name.startswith('dist/server/'):continue
            target=self.app/name
            if target.exists() or target.is_symlink():target.unlink()
            meta=record['meta']
            if meta['link'] is not None:
                target.symlink_to(meta['link']);os.chown(target,meta['uid'],meta['gid'],follow_symlinks=False)
            else:
                target.write_bytes(record['bytes']);target.chmod(meta['mode']);os.chown(target,meta['uid'],meta['gid'])

    def activate(self):
        self.verify_dependencies_unchanged()
        self.verify_credentials_unchanged()
        verify_preimages(self.app,self.manifest)
        require(business_summary(STATE) == self.backup_summary, 'Production records changed before activation')
        relocate_runtime_config(self.stage,self.app)
        self.activation_started=True
        for name, content in self.payload.items():
            record=self.source_meta.get(name,{'uid':self.uid,'gid':self.gid,'mode':0o644})
            self.changed.append(name)
            replace_source(self.app,name,content,record['uid'],record['gid'],record['mode'])
        os.replace(self.app/'dist',self.job/'old-dist-live');self.dist_moved=True
        os.replace(self.stage/'dist',self.app/'dist');self.new_dist_installed=True
        self.restore_live_credential_references()
        self.command([self.systemctl,'start',SERVICE],timeout=60)
        self.stopped=False
        deadline=time.monotonic()+40
        while True:
            try:check_http(self.port,new_route=True);break
            except (Refusal,ValueError,OSError):
                if time.monotonic()>=deadline:raise Refusal('Installed runtime did not pass checks')
                time.sleep(0.5)
        self.receipt.update(installed=True,backup=str(self.backup),after=business_summary(STATE),
                            changedFiles=sorted(self.payload),finishedAt=datetime.now(timezone.utc).isoformat())
        private_json(self.job/'receipt.json',self.receipt)

    def revoke_admin_sessions(self):
        # Old code ignores granular policy. End admin sessions on rollback, without touching ledger data.
        for path in (STATE/'v3/d1').rglob('*.sqlite'):
            with sqlite3.connect(path,timeout=5) as database:
                names={row[0] for row in database.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if {'pos_sessions','pos_session_roles'} <= names:
                    database.execute("DELETE FROM pos_sessions WHERE token_hash IN (SELECT token_hash FROM pos_session_roles WHERE role='administrator')")

    def rollback(self):
        if not self.activation_started:return
        self.command([self.systemctl,'stop',SERVICE],timeout=60);self.stopped=True
        for name in reversed(self.changed):
            before=self.manifest['files'][name]['before']
            if before is None:
                path=guarded_path(self.app,name)
                if path.exists():path.unlink()
            else:
                record=self.source_meta[name]
                replace_source(self.app,name,(self.backup/'code'/name).read_bytes(),record['uid'],record['gid'],record['mode'])
        if self.new_dist_installed and (self.app/'dist').exists():
            os.replace(self.app/'dist',self.job/'failed-dist')
        if self.dist_moved:os.replace(self.job/'old-dist-live',self.app/'dist')
        self.revoke_admin_sessions()
        ensure_legacy_rollback_access(STATE)
        self.receipt.update(installed=False,rolledBack=True,after=business_summary(STATE))
        private_json(self.job/'rollback-receipt.json',self.receipt)

    def finish_marker(self):
        if self.marker_fd is not None:
            os.close(self.marker_fd);self.marker_fd=None
        try:
            if self.marker_inode is not None and MAINTENANCE.lstat().st_ino == self.marker_inode:
                MAINTENANCE.unlink()
        except FileNotFoundError:pass

    def run(self):
        self.preflight()
        if self.preflight_only:
            print('PREFLIGHT_OK: verified source, runtime, state path, dependencies and resources. No changes applied.')
            return
        self.create_job()
        try:
            self.stage_build()
            self.begin_maintenance()
            self.make_backup()
            self.smoke()
            self.activate()
        except BaseException as installation_error:
            try:
                self.stop_smoke()
                if self.activation_started:self.rollback()
                if self.stopped:
                    self.verify_dependencies_unchanged()
                    self.command([self.systemctl,'start',SERVICE],timeout=60);self.stopped=False
                    deadline=time.monotonic()+40
                    while True:
                        try:check_http(self.port,new_route=False);break
                        except (Refusal,ValueError,OSError):
                            if time.monotonic()>=deadline:raise Refusal('Previous service could not be verified after recovery')
                            time.sleep(0.5)
            except BaseException as recovery_error:
                self.keep_marker=True
                reason=str(recovery_error) if isinstance(recovery_error,Refusal) else type(recovery_error).__name__
                failure={'installationError':str(installation_error) if isinstance(installation_error,Refusal) else type(installation_error).__name__,
                         'recoveryError':reason,'maintenanceRetained':True,'at':datetime.now(timezone.utc).isoformat()}
                try:private_json(self.job/'failure-receipt.json',failure)
                except OSError:pass
                raise Refusal('Automatic recovery incomplete. Maintenance marker retained. '+reason) from recovery_error
            raise
        finally:
            if not getattr(self,'keep_marker',False):self.finish_marker()
            if hasattr(self,'lock_fd'):os.close(self.lock_fd)
        print('INSTALLED:',self.manifest['release'])
        print('Verified backup and private receipt:',str(self.job))
        print('Receipt SHA-256:',digest(self.job/'receipt.json'))
        print('Ledger summary before:',self.backup_summary['sha256'])
        print('Ledger summary after:',self.receipt['after']['sha256'])

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle',required=True,type=Path)
    parser.add_argument('--bundle-sha256',required=True)
    parser.add_argument('--app',default=str(APP),type=Path)
    parser.add_argument('--preflight',action='store_true')
    args=parser.parse_args()
    os.umask(0o077)
    def interrupted(_signal,_frame):raise Refusal('Installation interrupted; prior service recovery was attempted if needed')
    for selected in (signal.SIGTERM,signal.SIGHUP):signal.signal(selected,interrupted)
    try:Deployment(args.app,args.bundle,args.bundle_sha256,preflight_only=args.preflight).run()
    except (Refusal,OSError,ValueError,UnicodeError,KeyError,TypeError,KeyboardInterrupt,subprocess.SubprocessError) as error:
        # Do not print subprocess/configuration output or credential values.
        print('INSTALLATION_STOPPED:',str(error) if isinstance(error,Refusal) else type(error).__name__)
        raise SystemExit(1)

if __name__=='__main__':main()
