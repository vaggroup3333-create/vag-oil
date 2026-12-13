#!/usr/bin/env python3
"""Reproducibly package the reviewed, exact VPS-source update. No database inputs."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile


def build(root: Path, output: Path):
    manifest_path = root / 'deployments/admin-permissions-0.67.17.manifest.json'
    manifest = json.loads(manifest_path.read_text())
    entries = {'manifest.json': (json.dumps(manifest, sort_keys=True, separators=(',', ':'))+'\n').encode()}
    for name, record in manifest['files'].items():
        data = (root/name).read_bytes()
        if hashlib.sha256(data).hexdigest() != record['after']:
            raise ValueError('Reviewed source changed: '+name)
        entries['files/'+name] = data
    for name, expected in manifest['guards'].items():
        if hashlib.sha256((root/name).read_bytes()).hexdigest() != expected:
            raise ValueError('Preserved source changed: '+name)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for name, data in sorted(entries.items()):
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = 0o600
            item.mtime = 0
            item.uid = item.gid = 0
            archive.addfile(item, io.BytesIO(data))
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('wb') as target:
        with gzip.GzipFile(fileobj=target, mode='wb', filename='', mtime=0) as compressed:
            compressed.write(buffer.getvalue())
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    project_root = Path(__file__).resolve().parent.parent
    build(project_root, args.output or project_root/'deployments/admin-permissions-0.67.17.tar.gz')
