"""Check Xcode export handling without loading a certificate or calling security."""
from contextlib import chdir
import importlib.util
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).parents[1] / 'mobile/scripts/ios-release.py'
if SCRIPT.exists():
    spec = importlib.util.spec_from_file_location('ios_release', SCRIPT)
    ios_release = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ios_release)


@unittest.skipUnless(SCRIPT.exists(), 'CI scripts are excluded from the Docker image')
class IPAExportTests(unittest.TestCase):
    def test_signed_build_uses_locked_dependencies_and_propagates_failures(self):
        profile = plistlib.dumps({
            'UUID': '00000000-0000-0000-0000-000000000001',
            'Entitlements': {'application-identifier': 'TEST.app.linguatrack.mobile'},
        })

        def simulate(command, **kwargs):
            if command[0] == 'security':
                return subprocess.CompletedProcess(command, 0, stdout=profile if command[1] == 'cms' else '')
            self.assertEqual(command[0], 'xcodebuild')
            if '-exportArchive' in command:
                self.assertEqual(operations, ['archive'])
                operations.append('export')
                directory = Path(command[command.index('-exportPath') + 1])
                directory.mkdir(parents=True)
                (directory / 'App.ipa').write_bytes(b'export')
            else:
                self.assertEqual(command[-1], 'archive')
                self.assertIn('-disableAutomaticPackageResolution', command)
                packages = command[command.index('-clonedSourcePackagesDirPath') + 1]
                self.assertEqual(Path(packages), root / 'SourcePackages')
                operations.append('archive')
            if operations[-1] == failure:
                raise subprocess.CalledProcessError(1, command[0])
            return subprocess.CompletedProcess(command, 0)

        for failure in (None, 'archive', 'export'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temp, chdir(temp):
                operations = []
                root = Path(temp)
                env = dict(IOS_TEAM_ID='TEST', IOS_CERTIFICATE_BASE64='dGVzdA==',
                           IOS_PROVISION_PROFILE_BASE64='dGVzdA==', RUNNER_TEMP=temp)
                with patch.dict(os.environ, env, clear=True), patch.object(Path, 'home', return_value=root), \
                     patch.object(subprocess, 'run', side_effect=simulate) as run:
                    ipa = root / 'ios/App/build/ipa/Lingua.ipa'
                    if failure:
                        with self.assertRaises(subprocess.CalledProcessError):
                            ios_release.main()
                        self.assertFalse(ipa.exists())
                    else:
                        ios_release.main()
                        self.assertEqual(ipa.read_bytes(), b'export')
                self.assertEqual(operations, ['archive'] if failure == 'archive' else ['archive', 'export'])
                self.assertFalse(list(root.rglob('*.mobileprovision')))
                self.assertEqual(run.call_args.args[0][:2], ['security', 'delete-keychain'])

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
