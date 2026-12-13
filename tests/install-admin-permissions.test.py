#!/usr/bin/env python3
"""Offline deployment-guard tests. No system service or production path is contacted."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('admin_installer',ROOT/'scripts/install-admin-permissions.py')
I=importlib.util.module_from_spec(spec);spec.loader.exec_module(I)
sha=lambda value:hashlib.sha256(value).hexdigest()

class Fixtures(unittest.TestCase):
 def setUp(self):
  self.temporary=tempfile.TemporaryDirectory();self.root=Path(self.temporary.name)
  self.app=self.root/'app';self.app.mkdir()
 def tearDown(self):self.temporary.cleanup()
 def manifest(self):
  guards={name:sha(('original '+name).encode()) for name in I.REQUIRED_GUARDS}
  for name in guards:
   path=self.app/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(('original '+name).encode())
  name='app/page.tsx';path=self.app/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(b'old page')
  return {'release':'0.67.17','files':{name:{'before':sha(b'old page'),'after':sha(b'new page')}},'guards':guards}
 def bundle(self,manifest=None,extra=()):
  manifest=manifest or self.manifest();destination=self.root/'bundle.tar.gz'
  with tarfile.open(destination,'w:gz') as archive:
   for name,value in [('manifest.json',json.dumps(manifest).encode()),('files/app/page.tsx',b'new page'),*extra]:
    info=tarfile.TarInfo(name);info.size=len(value);archive.addfile(info,io.BytesIO(value))
  return destination,I.digest(destination)
 def state(self,name='state',*,auth=False):
  root=self.root/name;directory=root/'v3/d1';directory.mkdir(parents=True)
  path=directory/'db.sqlite'
  with sqlite3.connect(path) as database:
   database.execute('CREATE TABLE ledgers (id TEXT PRIMARY KEY,data TEXT,version INTEGER)')
   database.execute('INSERT INTO ledgers VALUES (?,?,?)',('test-owner:live',json.dumps({'products':[],'entries':[{'id':'real-sale','total':520}]}),7))
   if auth:
    database.execute('CREATE TABLE pos_sessions (token_hash TEXT PRIMARY KEY,expires INTEGER)')
    database.execute('CREATE TABLE pos_session_roles (token_hash TEXT PRIMARY KEY,role TEXT)')
    database.executemany('INSERT INTO pos_sessions VALUES (?,1)',[('admin-session',),('director-session',)])
    database.executemany('INSERT INTO pos_session_roles VALUES (?,?)',[('admin-session','administrator'),('director-session','director')])
  return root

class BundleTests(Fixtures):
 def test_exact_bundle_and_preimages(self):
  bundle,checksum=self.bundle();manifest,payload=I.load_bundle(bundle,checksum)
  self.assertEqual(payload,{'app/page.tsx':b'new page'});I.verify_preimages(self.app,manifest)
  (self.app/'app/page.tsx').write_bytes(b'changed after collection')
  with self.assertRaisesRegex(I.Refusal,'Installed source differs'):I.verify_preimages(self.app,manifest)
 def test_archive_checksum_is_required(self):
  bundle,_=self.bundle()
  with self.assertRaisesRegex(I.Refusal,'Bundle SHA-256 mismatch'):I.load_bundle(bundle,'0'*64)
 def test_traversal_and_unlisted_and_duplicate_entries(self):
  for name in ('../escape','files/../../escape','/absolute','./files/app/page.tsx','files/app/page.tsx','unexpected.txt'):
   with self.subTest(name=name):
    bundle,checksum=self.bundle(extra=[(name,b'extra')])
    with self.assertRaises(I.Refusal):I.load_bundle(bundle,checksum)
  self.assertFalse((self.root/'escape').exists())
 def test_symlink_and_hardlink_members_are_rejected(self):
  for kind in (tarfile.SYMTYPE,tarfile.LNKTYPE):
   bundle,_=self.bundle()
   with tarfile.open(bundle,'w:gz') as archive:
    info=tarfile.TarInfo('manifest.json');info.type=kind;info.linkname='/etc/passwd';archive.addfile(info)
   with self.assertRaises(I.Refusal):I.load_bundle(bundle,I.digest(bundle))
 def test_duplicate_json_unknown_changes_missing_guard_hash_mismatch(self):
  modifications=[lambda m:m['files'].update({'lib/ledger.ts':{'before':None,'after':sha(b'x')}}),
   lambda m:m['guards'].pop('lib/ledger.ts'),lambda m:m['guards'].update({'lib/ledger.ts':123}),
   lambda m:m['files']['app/page.tsx'].update({'after':'0'*64}),lambda m:m.update({'unknown':True})]
  for mutate in modifications:
   manifest=self.manifest();mutate(manifest);bundle,checksum=self.bundle(manifest)
   with self.assertRaises(I.Refusal):I.load_bundle(bundle,checksum)
  with self.assertRaises(I.Refusal):json.loads('{"release":"one","release":"two"}',object_pairs_hook=I.unique_object)
 def test_source_parent_symlink_and_existing_new_file_are_rejected(self):
  manifest=self.manifest();external=self.root/'external';external.mkdir()
  (self.app/'app/page.tsx').unlink();(self.app/'app').rmdir();(self.app/'app').symlink_to(external,target_is_directory=True)
  with self.assertRaisesRegex(I.Refusal,'symlink'):I.verify_preimages(self.app,manifest)
  (self.app/'app').unlink();(self.app/'app').mkdir();(self.app/'app/page.tsx').write_bytes(b'old page')
  manifest['files']['app/page.tsx']['before']=None
  with self.assertRaisesRegex(I.Refusal,'already exists'):I.verify_preimages(self.app,manifest)
 def test_expanded_archive_limit_is_enforced_before_tar_processing(self):
  bundle,checksum=self.bundle()
  with patch.object(I,'MAX_CONTENT',128):
   with self.assertRaisesRegex(I.Refusal,'Expanded archive'):I.load_bundle(bundle,checksum)

class SymlinkIsolationTests(Fixtures):
 def test_dependency_copy_rejects_absolute_internal_and_external_links(self):
  modules=self.app/'node_modules';modules.mkdir();(modules/'target').mkdir()
  link=modules/'link';link.symlink_to(modules/'target',target_is_directory=True)
  with self.assertRaisesRegex(I.Refusal,'dependency symlink'):I.verify_dependency_links(modules)
  link.unlink();link.symlink_to('target',target_is_directory=True);I.verify_dependency_links(modules)
  link.unlink();link.symlink_to('../../outside',target_is_directory=True)
  with self.assertRaisesRegex(I.Refusal,'dependency symlink'):I.verify_dependency_links(modules)
 def test_source_copy_rejects_live_state_pointer_but_credentials_are_separately_copied(self):
  state=self.state();(self.app/'state-link').symlink_to(state,target_is_directory=True)
  with self.assertRaisesRegex(I.Refusal,'Source copy'):I.verify_stage_links(self.app,{})
  (self.app/'state-link').unlink();secret=self.root/'private-vars';secret.write_text('test-only')
  (self.app/'.dev.vars').symlink_to(secret)
  I.verify_stage_links(self.app,{'.dev.vars':object()})
  with self.assertRaisesRegex(I.Refusal,'Source copy'):I.verify_stage_links(self.app,{})

class SnapshotTests(Fixtures):
 def test_snapshot_preserves_live_ledger_and_checks_integrity(self):
  source=self.state();before=I.business_summary(source);original=I.digest(source/'v3/d1/db.sqlite')
  copied=self.root/'snapshot';manifest=I.snapshot_state(source,copied)
  self.assertEqual(manifest['business'],before);self.assertEqual(I.business_summary(copied),before)
  self.assertEqual(I.digest(source/'v3/d1/db.sqlite'),original)
  with sqlite3.connect(copied/'v3/d1/db.sqlite') as database:self.assertEqual(database.execute('PRAGMA integrity_check').fetchone(),('ok',))
 def test_snapshot_rejects_linked_state_and_own_source(self):
  source=self.state();(source/'linked').symlink_to('/etc/passwd')
  with self.assertRaisesRegex(I.Refusal,'symlink'):I.snapshot_state(source,self.root/'copy')
  with self.assertRaises(I.Refusal):I.snapshot_state(source,source)
 def test_missing_referenced_photo_fails_verification(self):
  source=self.state();path=source/'v3/d1/db.sqlite'
  with sqlite3.connect(path) as database:database.execute('UPDATE ledgers SET data=?',(json.dumps({'products':[{'imageKey':'missing.png'}]}),))
  with self.assertRaisesRegex(I.Refusal,'photo'):I.snapshot_state(source,self.root/'copy')

class ConfigurationRaceTests(Fixtures):
 def setUp(self):
  super().setUp();(self.app/'dist/server').mkdir(parents=True)
 def test_rotation_creation_and_symlink_change_are_detected_without_writing_credentials(self):
  secret=self.app/'.dev.vars';secret.write_bytes(b'test-only-original')
  deployment=I.Deployment(self.app,self.root/'unused','0'*64);deployment.collect_credentials()
  deployment.verify_credentials_unchanged();secret.write_bytes(b'test-only-rotated')
  with self.assertRaisesRegex(I.Refusal,'Login configuration changed'):deployment.verify_credentials_unchanged()
  self.assertEqual(secret.read_bytes(),b'test-only-rotated')
  secret.write_bytes(b'test-only-original');(self.app/'.env.production').write_bytes(b'new-private-file')
  with self.assertRaises(I.Refusal):deployment.verify_credentials_unchanged()
 def test_backup_links_reject_dist_directory_or_configuration_links_before_stop(self):
  config=self.root/'config';config.mkdir();outside=self.root/'outside';outside.mkdir()
  link=self.app/'dist/loop';link.symlink_to(outside,target_is_directory=True)
  with self.assertRaisesRegex(I.Refusal,'Backup tree'):I.verify_snapshot_links(self.app,config,{})
  link.unlink();(config/'loop').symlink_to(config,target_is_directory=True)
  with self.assertRaisesRegex(I.Refusal,'Backup tree'):I.verify_snapshot_links(self.app,config,{})
 def test_expected_small_dist_credential_file_link_is_supported(self):
  config=self.root/'config';config.mkdir();secret=config/'private-vars';secret.write_bytes(b'test-only')
  path=self.app/'dist/server/.dev.vars';path.symlink_to(secret)
  with patch.object(I,'CONFIG',config):records=I.read_credentials(self.app)
  I.verify_snapshot_links(self.app,config,records)
 def test_cgroup_worker_processes_must_be_empty(self):
  cgroup=self.root/'cgroup';(cgroup/'child').mkdir(parents=True)
  (cgroup/'cgroup.procs').write_text('');(cgroup/'child/cgroup.procs').write_text('12345\n')
  with self.assertRaisesRegex(I.Refusal,'worker processes'):I.verify_cgroup_empty(cgroup)
  (cgroup/'child/cgroup.procs').write_text('');I.verify_cgroup_empty(cgroup)

class RollbackTests(Fixtures):
 def test_atomic_new_source_creates_traversable_owned_parents_under_private_umask(self):
  old=os.umask(0o077)
  try:I.replace_source(self.app,'app/api/admin-access/route.ts',b'new code',os.getuid(),os.getgid(),0o644)
  finally:os.umask(old)
  for directory in ('app','app/api','app/api/admin-access'):
   self.assertEqual((self.app/directory).stat().st_mode & 0o777,0o755)
  self.assertEqual((self.app/'app/api/admin-access/route.ts').read_bytes(),b'new code')
 def test_rollback_restores_only_code_keeps_new_business_data_and_revokes_admin(self):
  state=self.state(auth=True);before=I.business_summary(state)
  deployment=I.Deployment(self.app,self.root/'unused','0'*64)
  deployment.manifest={'files':{'app/page.tsx':{'before':sha(b'old page')},'lib/admin-access.ts':{'before':None}}}
  for name,content in [('app/page.tsx',b'new page'),('lib/admin-access.ts',b'new module')]:
   path=self.app/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(content)
  deployment.job=self.root/'job';deployment.job.mkdir();deployment.backup=deployment.job/'backup'
  original=deployment.backup/'code/app/page.tsx';original.parent.mkdir(parents=True);original.write_bytes(b'old page')
  deployment.source_meta={'app/page.tsx':I.metadata(self.app/'app/page.tsx')}
  deployment.changed=['app/page.tsx','lib/admin-access.ts'];deployment.activation_started=True
  deployment.dist_moved=True;deployment.new_dist_installed=True;deployment.systemctl='/verified/systemctl'
  (self.app/'dist').mkdir();(self.app/'dist/new.txt').write_text('new build')
  (deployment.job/'old-dist-live').mkdir();(deployment.job/'old-dist-live/old.txt').write_text('old build')
  commands=[];deployment.command=lambda args,**kwargs:commands.append(args) or ''
  with patch.object(I,'STATE',state):deployment.rollback()
  self.assertEqual((self.app/'app/page.tsx').read_bytes(),b'old page');self.assertFalse((self.app/'lib/admin-access.ts').exists())
  self.assertTrue((self.app/'dist/old.txt').exists());self.assertEqual(I.business_summary(state),before)
  self.assertEqual(commands,[['/verified/systemctl','stop','vag-oil.service']])
  with sqlite3.connect(state/'v3/d1/db.sqlite') as database:
   self.assertEqual(database.execute('SELECT token_hash FROM pos_sessions').fetchall(),[('director-session',)])
   self.assertEqual(database.execute('SELECT version FROM ledgers').fetchone(),(7,))

class LegacyRollbackPolicyTests(Fixtures):
 def policy(self,value):
  state=self.state()
  with sqlite3.connect(state/'v3/d1/db.sqlite') as database:
   database.execute('CREATE TABLE pos_admin_access (id INTEGER PRIMARY KEY,permissions TEXT)')
   if value is not None:database.execute('INSERT INTO pos_admin_access VALUES (1,?)',(value,))
  return state
 def test_absent_policy_or_legacy_superset_does_not_expand_old_rights(self):
  for value in (None,json.dumps(sorted(I.LEGACY_ADMIN_FLAGS)),json.dumps(sorted(I.KNOWN_ADMIN_FLAGS))):
   with self.subTest(value=value):
    path=self.root/'state'
    if path.exists():__import__('shutil').rmtree(path)
    state=self.policy(value);before=I.business_summary(state);I.ensure_legacy_rollback_access(state)
    self.assertEqual(I.business_summary(state),before)
 def test_restricted_or_invalid_policy_refuses_old_login_permission_expansion(self):
  for value in ('[]','not-json',json.dumps(['unknown']),json.dumps(sorted(I.LEGACY_ADMIN_FLAGS)+['products.edit']),json.dumps(['finances.view'])):
   with self.subTest(value=value):
    path=self.root/'state'
    if path.exists():__import__('shutil').rmtree(path)
    state=self.policy(value);before=I.business_summary(state)
    with self.assertRaisesRegex(I.Refusal,'permissions would expand'):I.ensure_legacy_rollback_access(state)
    self.assertEqual(I.business_summary(state),before)

class WorkflowTests(Fixtures):
 def fake(self,fail=None):
  events=[];root=self.root
  class Fake(I.Deployment):
   def preflight(self):
    events.append('preflight')
    if fail=='preflight':raise I.Refusal('preimage mismatch')
    self.port=19088;self.manifest={'release':'0.67.17'};self.receipt={'after':{'sha256':'after'}};self.backup_summary={'sha256':'before'}
   def create_job(self):
    events.append('create');self.job=root/'job';self.job.mkdir();self.backup=self.job/'backup'
   def stage_build(self):
    events.append('build')
    if fail=='build':raise I.Refusal('build failed')
   def begin_maintenance(self):events.append('stop-old');self.stopped=True
   def make_backup(self):
    events.append('backup')
    if fail=='backup':raise I.Refusal('backup failed')
   def smoke(self):
    events.append('smoke-clone')
    if fail=='smoke':raise I.Refusal('smoke failed')
   def activate(self):
    events.append('activate');self.activation_started=True;self.stopped=False
    if fail=='activate':raise I.Refusal('activation failed')
    (self.job/'receipt.json').write_text('{}')
   def rollback(self):events.append('rollback-code-only');self.stopped=True
   def verify_dependencies_unchanged(self):events.append('verify-old-dependencies')
   def stop_smoke(self):events.append('stop-smoke')
   def finish_marker(self):events.append('remove-own-marker')
   def command(self,args,**kwargs):events.append(tuple(args));return ''
  deployment=Fake(self.app,self.root/'bundle','0'*64)
  deployment.systemctl='/verified/systemctl'
  return deployment,events
 def test_preimage_failure_happens_before_build_or_service_stop(self):
  deployment,events=self.fake('preflight')
  with self.assertRaisesRegex(I.Refusal,'preimage'):deployment.run()
  self.assertEqual(events,['preflight'])
 def test_build_failure_does_not_stop_production(self):
  deployment,events=self.fake('build')
  with self.assertRaises(I.Refusal):deployment.run()
  self.assertNotIn('stop-old',events);self.assertNotIn('rollback-code-only',events)
 def test_backup_and_smoke_failures_restart_unchanged_old_service(self):
  for failure in ('backup','smoke'):
   with self.subTest(failure=failure):
    if (self.root/'job').exists():__import__('shutil').rmtree(self.root/'job')
    deployment,events=self.fake(failure)
    with patch.object(I,'check_http',lambda *a,**k:None):
     with self.assertRaises(I.Refusal):deployment.run()
    self.assertNotIn('activate',events);self.assertNotIn('rollback-code-only',events)
    self.assertIn(('/verified/systemctl','start','vag-oil.service'),events);self.assertEqual(events[-1],'remove-own-marker')
 def test_success_sequence_smoke_precedes_activation(self):
  deployment,events=self.fake()
  with contextlib.redirect_stdout(io.StringIO()):deployment.run()
  self.assertLess(events.index('build'),events.index('stop-old'));self.assertLess(events.index('backup'),events.index('smoke-clone'))
  self.assertLess(events.index('smoke-clone'),events.index('activate'))
 def test_activation_failure_rolls_back_and_never_replaces_database(self):
  deployment,events=self.fake('activate')
  with patch.object(I,'check_http',lambda *a,**k:None):
   with self.assertRaises(I.Refusal):deployment.run()
  self.assertIn('rollback-code-only',events);self.assertIn(('/verified/systemctl','start','vag-oil.service'),events)
  self.assertFalse(any('vag-service' in str(event) for event in events))
 def test_failed_recovery_retains_maintenance_marker(self):
  deployment,events=self.fake('activate')
  def failed_rollback():raise I.Refusal('restore failed')
  deployment.rollback=failed_rollback
  with self.assertRaisesRegex(I.Refusal,'Maintenance marker retained.*restore failed'):deployment.run()
  self.assertNotIn('remove-own-marker',events)
  self.assertEqual(json.loads((self.root/'job/failure-receipt.json').read_text())['recoveryError'],'restore failed')
 def test_changed_live_dependencies_after_stop_prevent_old_restart_and_retain_marker(self):
  deployment,events=self.fake('backup')
  def changed():raise I.Refusal('dependency snapshot changed after stop')
  deployment.verify_dependencies_unchanged=changed
  with self.assertRaisesRegex(I.Refusal,'Maintenance marker retained.*dependency snapshot changed'):deployment.run()
  self.assertNotIn(('/verified/systemctl','start','vag-oil.service'),events)
  self.assertNotIn('remove-own-marker',events);self.assertNotIn('activate',events)
 def test_marker_cleanup_never_removes_someone_elses_marker(self):
  marker=self.root/'maintenance';marker.write_text('existing')
  deployment=I.Deployment(self.app,self.root/'bundle','0'*64)
  deployment.marker_inode=marker.stat().st_ino+1
  with patch.object(I,'MAINTENANCE',marker):deployment.finish_marker()
  self.assertEqual(marker.read_text(),'existing')

class RunningNodeDiscoveryTests(Fixtures):
 def service_node(self,name='node'):
  binary=self.root/'nonstandard-node/bin'/name;binary.parent.mkdir(parents=True)
  binary.write_bytes(b'not executed by these tests');binary.chmod(0o755)
  proc=self.root/'proc';process=proc/'42';process.mkdir(parents=True)
  (process/'exe').symlink_to(binary)
  (process/'stat').write_text('42 (node) '+' '.join(['S']+['0']*18+['123456']))
  return binary,proc
 def root_metadata(self,*,unsafe=None,owner=None,mode=None,inode_mismatch=None):
  original=Path.stat
  def fake(path,*args,**kwargs):
   info=original(path,*args,**kwargs);values=list(info);values[4]=0;values[0]&=~0o022
   if unsafe is not None and path == unsafe:
    if owner is not None:values[4]=owner
    if mode is not None:values[0]|=mode
   if inode_mismatch is not None and path == inode_mismatch:values[1]+=1
   return os.stat_result(values)
  return patch.object(Path,'stat',fake)
 def test_exact_running_node_outside_path_and_missing_default_candidates_is_discovered(self):
  binary,proc=self.service_node()
  actual=I.trusted_executable;seen=[]
  def verify(candidates):seen.extend(candidates);return actual(candidates)
  with self.root_metadata(),patch.dict(os.environ,{'PATH':'/no-node-here'}),patch.object(I,'trusted_executable',verify):
   result,identity=I.trusted_service_node(42,proc)
  self.assertEqual(result,str(binary));self.assertEqual(identity,(42,'123456'))
  self.assertEqual(seen,[str(binary)],'running service must not be replaced by guessed system candidates')
  self.assertEqual(I.node_search_path(result).split(':')[0],str(binary.parent))
 def test_non_node_running_process_is_rejected_without_execution(self):
  _,proc=self.service_node('python3')
  with self.root_metadata(),patch.object(I.subprocess,'run',side_effect=AssertionError('must not execute')):
   with self.assertRaisesRegex(I.Refusal,'not a node/nodejs'):I.trusted_service_node(42,proc)
 def test_running_node_file_owner_and_writable_mode_are_rejected(self):
  binary,proc=self.service_node()
  for unsafe in ({'owner':1001},{'mode':0o020},{'mode':0o002}):
   with self.subTest(unsafe=unsafe),self.root_metadata(unsafe=binary,**unsafe):
    with self.assertRaisesRegex(I.Refusal,r'not trusted \(owner/mode\)'):I.trusted_service_node(42,proc)
 def test_root_owned_node_in_replaceable_parent_is_rejected(self):
  binary,proc=self.service_node()
  for unsafe in ({'owner':1001},{'mode':0o020},{'mode':0o002}):
   with self.subTest(unsafe=unsafe),self.root_metadata(unsafe=binary.parent,**unsafe):
    with self.assertRaisesRegex(I.Refusal,'unsafe parent'):I.trusted_service_node(42,proc)
 def test_process_identity_and_executable_inode_races_are_rejected(self):
  _,proc=self.service_node()
  with self.root_metadata(),patch.object(I,'process_identity',side_effect=[(42,'first'),(42,'second')]):
   with self.assertRaisesRegex(I.Refusal,'changed during Node discovery'):I.trusted_service_node(42,proc)
  with self.root_metadata(inode_mismatch=proc/'42/exe'):
   with self.assertRaisesRegex(I.Refusal,'changed on disk'):I.trusted_service_node(42,proc)
 def test_service_pid_and_start_identity_must_remain_stable(self):
  deployment=I.Deployment(self.app,self.root/'unused','0'*64)
  deployment.properties={'ActiveState':'active','MainPID':'42','WorkingDirectory':str(self.app),'ExecStart':'verified launcher','ControlGroup':'/system.slice/vag-oil.service'}
  deployment.service_identity=(42,'original')
  deployment.service_properties=lambda:dict(deployment.properties)
  with patch.object(I,'process_identity',return_value=(42,'original')):deployment.verify_service_identity()
  with patch.object(I,'process_identity',return_value=(42,'reused-pid')):
   with self.assertRaisesRegex(I.Refusal,'changed during preflight'):deployment.verify_service_identity()
  deployment.service_properties=lambda:{**deployment.properties,'MainPID':'43'}
  with self.assertRaisesRegex(I.Refusal,'changed during preflight'):deployment.verify_service_identity()
 def test_build_path_prepends_validated_service_node_directory(self):
  deployment=I.Deployment(self.app,self.root/'unused','0'*64)
  deployment.job=self.root/'job';deployment.job.mkdir();deployment.stage=deployment.job/'stage';deployment.stage.mkdir()
  deployment.payload={};deployment.credentials={};deployment.uid=os.getuid();deployment.gid=os.getgid()
  deployment.dependency_root=self.root/'dependencies';deployment.dependency_root.mkdir();deployment.dependency_guard={}
  deployment.verify_dependencies_unchanged=lambda:None
  deployment.node='/nonstandard-validated/bin/node';deployment.node_path=I.node_search_path(deployment.node)
  deployment.systemctl='/verified/systemctl';deployment.systemd_run='/verified/systemd-run';deployment.cp='/verified/cp'
  commands=[];deployment.command=lambda args,**kwargs:commands.append(args) or ''
  deployment.validate_build=lambda:None
  with patch.object(I.subprocess,'run',return_value=object()),patch.object(I,'verify_staged_dependencies',lambda *args:None):deployment.stage_build()
  build=next(args for args in commands if args[0]==deployment.systemd_run)
  path=next(argument for argument in build if argument.startswith('--setenv=PATH='))
  self.assertEqual(path.split('=',2)[2].split(':')[0],'/nonstandard-validated/bin')
  self.assertIn(deployment.node,build)

class DependencyAliasTests(Fixtures):
 def dependencies(self,*,alias=True):
  canonical=self.root/'approved-vag-oil-sibling/node_modules' if alias else self.app/'node_modules'
  canonical.mkdir(parents=True)
  for name in I.DEPENDENCY_PACKAGES:
   package=canonical/name;package.mkdir();(package/'package.json').write_text(json.dumps({'name':name,'version':'test-existing'}))
   (package/'index.js').write_text('existing '+name)
  # pnpm-style links must continue to resolve inside the copy.
  (canonical/'.pnpm').mkdir();(canonical/'react').rename(canonical/'.pnpm/react-copy')
  (canonical/'react').symlink_to('.pnpm/react-copy',target_is_directory=True)
  if alias:(self.app/'node_modules').symlink_to(canonical,target_is_directory=True)
  lock=self.app/'pnpm-lock.yaml';lock.write_text('existing frozen lock');lock.chmod(0o666)
  return canonical
 def deployment(self,canonical):
  deployment=I.Deployment(self.app,self.root/'unused','0'*64)
  deployment.dependency_root=canonical;deployment.dependency_guard=I.dependency_snapshot(self.app,canonical)
  return deployment
 def test_approved_alias_is_copied_as_real_isolated_directory_without_touching_live_tree(self):
  canonical=self.dependencies();source=(canonical/'react/index.js').read_bytes()
  original_alias=I.inode_identity(self.app/'node_modules',link=True);original_link=os.readlink(self.app/'node_modules')
  original_root=I.inode_identity(canonical);original_lock=I.inode_identity(self.app/'pnpm-lock.yaml')
  stage=self.root/'stage';stage.mkdir();(stage/'node_modules').mkdir()
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   snapshot=I.dependency_snapshot(self.app,canonical)
   I.verify_stage_links(self.app,{},self.app/'node_modules')
   I.subprocess.run(['/usr/bin/cp','-a','--reflink=auto','--',str(canonical)+'/.',str(stage/'node_modules')],check=True)
   __import__('shutil').copy2(self.app/'pnpm-lock.yaml',stage/'pnpm-lock.yaml')
   I.verify_staged_dependencies(stage,canonical,snapshot)
   (stage/'node_modules/react/index.js').write_text('changed only staged copy')
   self.assertEqual((canonical/'react/index.js').read_bytes(),source)
   self.assertEqual(I.dependency_snapshot(self.app,canonical),snapshot)
  self.assertFalse((stage/'node_modules').is_symlink());self.assertTrue((self.app/'node_modules').is_symlink())
  self.assertEqual(I.inode_identity(self.app/'node_modules',link=True),original_alias)
  self.assertEqual(os.readlink(self.app/'node_modules'),original_link)
  self.assertEqual(I.inode_identity(canonical),original_root)
  self.assertEqual(I.inode_identity(self.app/'pnpm-lock.yaml'),original_lock)
  self.assertEqual((self.app/'pnpm-lock.yaml').stat().st_mode & 0o777,0o666)
 def test_actual_stage_build_materializes_alias_without_source_alias_or_lock_mutation(self):
  canonical=self.dependencies();stage=self.root/'job/stage';stage.mkdir(parents=True)
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   deployment=self.deployment(canonical);initial=deployment.dependency_guard
   deployment.stage=stage;deployment.job=stage.parent;deployment.payload={};deployment.credentials={}
   deployment.uid=os.getuid();deployment.gid=os.getgid();deployment.node='/verified/node'
   deployment.node_path=I.node_search_path(deployment.node);deployment.cp='/usr/bin/cp'
   deployment.systemctl='/verified/systemctl';deployment.systemd_run='/verified/systemd-run'
   commands=[];original_run=I.subprocess.run
   def command(args,**kwargs):
    commands.append(args)
    if args[0]==deployment.cp:original_run(args,check=True,capture_output=True)
    return ''
   deployment.command=command
   deployment.validate_build=lambda:I.verify_staged_dependencies(stage,canonical,initial)
   with patch.object(I.subprocess,'run',return_value=object()):deployment.stage_build()
   self.assertEqual(I.dependency_snapshot(self.app,canonical),initial)
   self.assertFalse((stage/'node_modules').is_symlink())
   self.assertTrue(any(args[0]==deployment.cp and args[-2]==str(canonical)+'/.' for args in commands))
   self.assertFalse(any(args[0]==deployment.cp and args[-2]==str(self.app/'node_modules') for args in commands))
   (stage/'node_modules/react/index.js').write_text('isolated write')
   self.assertEqual((canonical/'react/index.js').read_text(),'existing react')
 def test_normal_real_dependency_directory_still_works(self):
  canonical=self.dependencies(alias=False)
  self.assertEqual(I.resolve_dependency_root(self.app),canonical)
  self.assertEqual(set(I.dependency_snapshot(self.app)['packages']),set(I.DEPENDENCY_PACKAGES))
 def test_unknown_shared_service_dependency_alias_is_rejected(self):
  canonical=self.dependencies()
  with patch.object(I,'LEGACY_DEPENDENCIES',self.root/'different-approved/node_modules'):
   with self.assertRaisesRegex(I.Refusal,'outside the approved VAG Oil'):I.resolve_dependency_root(self.app)
  unknown=self.root/'vag-service-pro/node_modules';unknown.mkdir(parents=True)
  (self.app/'node_modules').unlink();(self.app/'node_modules').symlink_to(unknown,target_is_directory=True)
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   with self.assertRaises(I.Refusal):I.resolve_dependency_root(self.app)
 def test_approved_literal_path_cannot_itself_be_a_symlink_to_somewhere_else(self):
  canonical=self.dependencies();literal=self.root/'approved-literal/node_modules';literal.parent.mkdir()
  literal.symlink_to(canonical,target_is_directory=True)
  with patch.object(I,'LEGACY_DEPENDENCIES',literal):
   with self.assertRaises(I.Refusal):I.resolve_dependency_root(self.app)
 def test_unknown_source_link_is_not_exempted_by_dependency_alias_support(self):
  canonical=self.dependencies();external=self.root/'outside';external.mkdir()
  (self.app/'unrelated').symlink_to(external,target_is_directory=True)
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   I.resolve_dependency_root(self.app)
   with self.assertRaisesRegex(I.Refusal,'Source copy'):I.verify_stage_links(self.app,{},self.app/'node_modules')
 def test_lock_change_refuses_before_any_copy_or_build(self):
  canonical=self.dependencies()
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   deployment=self.deployment(canonical);commands=[];deployment.command=lambda *args,**kwargs:commands.append(args)
   (self.app/'pnpm-lock.yaml').write_text('concurrently changed lock')
   with self.assertRaisesRegex(I.Refusal,'changed during preparation'):deployment.stage_build()
   self.assertEqual(commands,[])
 def test_alias_inode_or_link_repoint_is_detected(self):
  canonical=self.dependencies()
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   deployment=self.deployment(canonical)
   (self.app/'node_modules').rename(self.app/'held-old-alias')
   (self.app/'node_modules').symlink_to(canonical,target_is_directory=True)
   with self.assertRaisesRegex(I.Refusal,'changed during preparation'):deployment.verify_dependencies_unchanged()
 def test_canonical_directory_replacement_or_package_metadata_change_is_detected(self):
  canonical=self.dependencies()
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   deployment=self.deployment(canonical)
   (canonical/'typescript/package.json').write_text('{"name":"typescript","version":"changed"}')
   with self.assertRaisesRegex(I.Refusal,'changed during preparation'):deployment.verify_dependencies_unchanged()
   original=deployment.dependency_guard
   (canonical/'typescript/package.json').write_text(json.dumps({'name':'typescript','version':'test-existing'}))
   canonical.rename(canonical.with_name('held-old-dependencies'))
   __import__('shutil').copytree(canonical.with_name('held-old-dependencies'),canonical,symlinks=True)
   with self.assertRaisesRegex(I.Refusal,'changed during preparation'):deployment.verify_dependencies_unchanged()
 def test_canonical_internal_dependency_links_must_remain_relative_and_internal(self):
  canonical=self.dependencies();target=canonical/'vite'
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   I.resolve_dependency_root(self.app)
   (canonical/'absolute-link').symlink_to(target,target_is_directory=True)
   with self.assertRaisesRegex(I.Refusal,'dependency symlink'):I.resolve_dependency_root(self.app)
 def test_all_six_packages_are_checked_at_canonical_root(self):
  canonical=self.dependencies()
  with patch.object(I,'LEGACY_DEPENDENCIES',canonical):
   snapshot=I.dependency_snapshot(self.app)
   self.assertEqual(set(snapshot['packages']),set(I.DEPENDENCY_PACKAGES))
   (canonical/'wrangler/package.json').unlink()
   with self.assertRaisesRegex(I.Refusal,'missing or external: wrangler'):I.dependency_snapshot(self.app)

class RuntimeRelocationTests(Fixtures):
 def config(self):
  stage=self.root/'stage';(stage/'dist/server').mkdir(parents=True);(stage/'dist/client').mkdir()
  (stage/'dist/server/index.js').write_text('compiled code')
  config={'main':str(stage/'dist/server/index.js'),'assets':{'directory':str(stage/'dist/client')},
          'd1_databases':[{'binding':'DB','database_id':'unchanged-id','migrations_dir':str(stage/'migrations')}],
          'vars':{'private_path_like_value':str(stage/'never-translate-this-secret')}}
  (stage/'dist/server/wrangler.json').write_text(json.dumps(config))
  return stage,config
 def test_absolute_build_paths_relocate_only_after_smoke_without_translating_vars_or_ids(self):
  stage,config=self.config();I.verify_runtime_paths(config,stage)
  comparison=I.binding_comparison(config,stage,self.app)
  self.assertEqual(comparison['d1_databases'][0]['migrations_dir'],str(self.app/'migrations'))
  self.assertEqual(comparison['vars'],config['vars'])
  I.relocate_runtime_config(stage,self.app)
  result=json.loads((stage/'dist/server/wrangler.json').read_text())
  self.assertEqual(result['main'],str(self.app/'dist/server/index.js'))
  self.assertEqual(result['assets']['directory'],str(self.app/'dist/client'))
  self.assertEqual(result['vars'],config['vars']);self.assertEqual(result['d1_databases'][0]['database_id'],'unchanged-id')
 def test_smoke_cannot_use_original_production_runtime_or_assets(self):
  stage,config=self.config();config['main']=str(self.app/'dist/server/index.js')
  with self.assertRaisesRegex(I.Refusal,'entry escapes'):I.verify_runtime_paths(config,stage)
  config['main']='index.js';config['assets']['directory']=str(self.app/'dist/client')
  with self.assertRaisesRegex(I.Refusal,'assets escape'):I.verify_runtime_paths(config,stage)

class SmokeIsolationTests(Fixtures):
 def test_actual_smoke_method_uses_fresh_clone_and_isolated_registries(self):
  state=self.state();before=I.business_summary(state)
  deployment=I.Deployment(self.app,self.root/'bundle','0'*64)
  deployment.job=self.root/'job';deployment.job.mkdir();deployment.stage=deployment.job/'stage';deployment.stage.mkdir()
  deployment.backup=deployment.job/'backup';deployment.backup.mkdir()
  __import__('shutil').copytree(state,deployment.backup/'state')
  deployment.backup_summary=before;deployment.port=9088;deployment.node='/verified/node';deployment.node_path=I.node_search_path(deployment.node);deployment.uid=os.getuid();deployment.gid=os.getgid()
  deployment.environment={'VAG_OIL_STATE':str(state),'WRANGLER_REGISTRY_PATH':'/production/registry','POS_LOGIN':'test','UNRELATED_SECRET':'do-not-forward'}
  captured=[]
  class Process:
   pid=999999999
   def poll(self):return None
   def wait(self,timeout=None):return 0
  def spawn(args,**kwargs):captured.append((args,kwargs));return Process()
  with patch.object(I,'STATE',state),patch.object(I.subprocess,'Popen',spawn),patch.object(I,'check_http',lambda *a,**k:None),patch.object(I.os,'killpg',lambda *a:None):deployment.smoke()
  args,options=captured[0];environment=options['env'];clone=Path(environment['VAG_OIL_STATE'])
  self.assertNotEqual(clone.resolve(),state.resolve());self.assertEqual(I.business_summary(clone),before);self.assertEqual(I.business_summary(state),before)
  self.assertTrue(Path(environment['WRANGLER_REGISTRY_PATH']).is_relative_to(deployment.stage))
  self.assertTrue(Path(environment['MINIFLARE_REGISTRY_PATH']).is_relative_to(deployment.stage))
  self.assertNotIn('UNRELATED_SECRET',environment)
  self.assertEqual(environment['PATH'].split(':')[0],'/verified')
  self.assertEqual(options['extra_groups'],[],'smoke child must not inherit installer root groups')
  self.assertEqual(args,[deployment.node,str(deployment.stage/'scripts/serve-managed.mjs')])

if __name__=='__main__':unittest.main(verbosity=2)
