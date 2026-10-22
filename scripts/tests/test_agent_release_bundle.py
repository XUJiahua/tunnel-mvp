import hashlib
import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('verify_release', Path(__file__).resolve().parents[1] / 'verify-release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class AgentReleaseBundleTests(unittest.TestCase):
    def bundle(self):
        files = {}
        for system in ('linux', 'darwin', 'windows'):
            for arch in ('amd64', 'arm64'):
                target = f'{system}_{arch}'
                content = target.encode()
                files['agent-downloads/tunnel_' + target + ('.exe' if system == 'windows' else '')] = content
                files[f'agent-downloads/{target}.json'] = json.dumps({'os': system, 'arch': arch, 'version': 'test', 'buildID': 'batch', 'sha256': hashlib.sha256(content).hexdigest()}).encode()
        files['tunnel'] = b'linux_amd64'
        return files

    def test_complete_bundle_matches_server(self):
        release.verify_agents(self.bundle().__getitem__, 'tunnel', 'linux_amd64')

    def test_rejects_corrupt_agent_mixed_batches_or_unrelated_server(self):
        for failure in ('agent', 'batch', 'server', 'platform'):
            with self.subTest(failure=failure):
                files = self.bundle()
                if failure == 'agent':
                    files['agent-downloads/tunnel_darwin_arm64'] = b'corrupt'
                elif failure == 'platform':
                    files['tunnel'] = b'darwin_arm64'
                elif failure == 'server':
                    files['tunnel'] = b'unrelated'
                else:
                    name = 'agent-downloads/windows_arm64.json'
                    record = json.loads(files[name])
                    record['buildID'] = 'old-batch'
                    files[name] = json.dumps(record).encode()
                with self.assertRaises(ValueError):
                    release.verify_agents(files.__getitem__, 'tunnel', 'linux_amd64')
