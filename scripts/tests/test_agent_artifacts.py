import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('agent_artifacts', Path(__file__).resolve().parents[1] / 'agent-artifacts.py')
artifacts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(artifacts)


class AgentArtifactTests(unittest.TestCase):
    def test_batch_changes_and_records_actual_bytes_for_every_platform(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            binary = root / 'native'
            binary.write_bytes(b'fixture bytes')
            directory = root / 'agent-downloads'
            artifacts.prepare(directory)
            batch = (directory / 'build-id').read_text()
            for target in artifacts.PLATFORMS:
                artifacts.record(directory, binary, target + ('_v1' if target.endswith('amd64') else '_v8.0'), 'dev-test')
                record = json.loads((directory / (target + '.json')).read_text())
                self.assertEqual(batch, record['buildID'])
                self.assertEqual('dev-test', record['version'])
                name = 'tunnel_' + target + ('.exe' if target.startswith('windows') else '')
                self.assertEqual(binary.read_bytes(), (directory / name).read_bytes())
                self.assertEqual(artifacts.hashlib.sha256(binary.read_bytes()).hexdigest(), record['sha256'])
            artifacts.prepare(directory)
            self.assertNotEqual(batch, (directory / 'build-id').read_text())
            with self.assertRaises(ValueError):
                artifacts.record(directory, binary, '../outside', 'dev')
