#!/usr/bin/env python3
"""Build and package the six Agent downloads beside the Server executable."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import uuid

PLATFORMS = [f'{system}_{arch}' for system in ('linux', 'darwin', 'windows') for arch in ('amd64', 'arm64')]


def prepare(directory):
    directory.mkdir(parents=True, exist_ok=True)
    # Invalidate the old batch before any build. Never publish a mixed batch.
    (directory / 'build-id').write_text(uuid.uuid4().hex)


def record(directory, binary, target, version):
    # GoReleaser appends the default GOAMD64 / GOARM64 level to .Target.
    target = target.removesuffix('_v1').removesuffix('_v8.0')
    if target not in PLATFORMS:
        raise ValueError(f'Unsupported platform: {target}')
    system, arch = target.split('_')
    name = f'tunnel_{target}' + ('.exe' if system == 'windows' else '')
    destination = directory / name
    temporary = destination.with_suffix('.tmp')
    shutil.copyfile(binary, temporary)
    temporary.chmod(0o755)
    temporary.replace(destination)
    with destination.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    metadata = {'os': system, 'arch': arch, 'version': version, 'buildID': (directory / 'build-id').read_text().strip(), 'sha256': digest}
    temporary = directory / f'{target}.json.tmp'
    temporary.write_text(json.dumps(metadata) + '\n')
    temporary.replace(directory / f'{target}.json')


def build(directory, native, version, ldflags, go):
    prepare(directory)
    native_target = '_'.join(subprocess.check_output([go, 'env', 'GOOS', 'GOARCH'], text=True).split())
    for target in PLATFORMS:
        if target == native_target:
            binary = native
        else:
            system, arch = target.split('_')
            binary = directory / ('.build-' + target)
            subprocess.run([go, 'build', '-trimpath', '-ldflags', ldflags, '-o', str(binary), './cmd/tunnel'],
                           env={**os.environ, 'CGO_ENABLED': '0', 'GOOS': system, 'GOARCH': arch}, check=True)
        record(directory, binary, target, version)
        if binary != native:
            binary.unlink()
        print(f'Agent download ready: {target}', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'record', 'build'])
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--binary', type=Path)
    parser.add_argument('--target')
    parser.add_argument('--version', default='dev')
    parser.add_argument('--ldflags', default='')
    parser.add_argument('--go', default='go')
    args = parser.parse_args()
    if args.action == 'prepare':
        prepare(args.directory)
    elif args.action == 'record':
        if not args.binary or not args.target:
            parser.error('record requires --binary and --target')
        record(args.directory, args.binary, args.target, args.version)
    else:
        if not args.binary:
            parser.error('build requires --binary (the already built native Server)')
        build(args.directory, args.binary, args.version, args.ldflags, args.go)


if __name__ == '__main__':
    main()
