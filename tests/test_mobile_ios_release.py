"""Check Xcode export handling without loading a certificate or calling security."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).parents[1] / 'mobile/scripts/ios-release.py'
if SCRIPT.exists():
    spec = importlib.util.spec_from_file_location('ios_release', SCRIPT)
    ios_release = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ios_release)


@unittest.skipUnless(SCRIPT.exists(), 'CI scripts are excluded from the Docker image')
class IPAExportTests(unittest.TestCase):
    def test_normalize_ipa_without_including_export_metadata(self):
        for name in ('App.ipa', 'Lingua.ipa'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temp:
                folder = Path(temp)
                (folder / 'ExportOptions.plist').write_bytes(b'metadata')
                (folder / name).write_bytes(b'export')
                ios_release.normalize_export(folder)
                self.assertEqual((folder / 'Lingua.ipa').read_bytes(), b'export')
                self.assertEqual(len(list(folder.glob('*.ipa'))), 1)

    def test_missing_empty_or_ambiguous_exports_fail(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            with self.assertRaises(RuntimeError):
                ios_release.normalize_export(folder)
            (folder / 'App.ipa').touch()
            with self.assertRaises(RuntimeError):
                ios_release.normalize_export(folder)
            (folder / 'App.ipa').write_bytes(b'first')
            (folder / 'Other.ipa').write_bytes(b'second')
            with self.assertRaises(RuntimeError):
                ios_release.normalize_export(folder)
