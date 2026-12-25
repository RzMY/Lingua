"""Exercise CI device selection without CoreSimulator on Linux."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).parents[1] / 'mobile/scripts/ios-simulator.py'
if SCRIPT.exists():
    spec = importlib.util.spec_from_file_location('simulator', SCRIPT)
    simulator = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(simulator)


def runtime(version):
    return f'com.apple.CoreSimulator.SimRuntime.iOS-{version}'


def device(name, state='Shutdown', available=True):
    return dict(name=name, state=state, isAvailable=available, udid=f'id-{name}')


@unittest.skipUnless(SCRIPT.exists(), 'CI scripts are excluded from the Docker image')
class SimulatorTests(unittest.TestCase):
    def test_prefer_baseline_regardless_of_enumeration_order(self):
        groups = {
            runtime('26-0'): [device('iPhone 17')],
            runtime('18-5'): [device('iPhone 16 Pro Max'), device('iPhone 16 Pro')],
        }
        for devices in (groups, dict(reversed(groups.items()))):
            self.assertEqual(simulator.select_iphone(devices, '26.0')[2], 'id-iPhone 16 Pro')

    def test_fallback_respects_platform_sdk_deployment_target_and_availability(self):
        groups = {
            'com.apple.CoreSimulator.SimRuntime.tvOS-26-0': [device('iPhone invalid')],
            runtime('26-1'): [device('iPhone too new')],
            runtime('18-5'): [device('iPhone 16 Pro', available=False), device('iPad')],
            runtime('15-3'): [device('iPhone too old')],
        }
        with self.assertRaisesRegex(SystemExit, 'No available iPhone'):
            simulator.select_iphone(groups, '26.0')
        groups[runtime('17-5')] = [device('iPhone 15')]
        groups[runtime('18-10-1')] = [device('iPhone 16')]
        self.assertEqual(simulator.select_iphone(groups, '26.0.1')[0], (18, 10))

    def test_boot_and_tests_use_the_same_device(self):
        for state in ('Shutdown', 'Booting', 'Booted'):
            with self.subTest(state=state), tempfile.TemporaryDirectory() as folder:
                env = Path(folder) / 'env'
                listing = {'devices': {runtime('18-5'): [device('iPhone', state)]}}
                with patch.dict(os.environ, GITHUB_ENV=str(env)), \
                     patch.object(simulator.subprocess, 'check_output', side_effect=['26.0', json.dumps(listing)]), \
                     patch.object(simulator.subprocess, 'run') as run:
                    simulator.main()
                if state == 'Shutdown':
                    run.assert_called_once_with(['xcrun', 'simctl', 'boot', 'id-iPhone'], check=True)
                else:
                    run.assert_not_called()
                self.assertEqual(env.read_text(), 'SIMULATOR_ID=id-iPhone\n')
