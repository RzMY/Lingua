"""Start one available iPhone early, then reuse its UDID for the whole CI job."""
import json
import os
import re
import subprocess


def select_iphone(devices, sdk):
    sdk_version = tuple(map(int, sdk.split('.')[:2]))
    candidates = []
    for runtime, group in devices.items():
        match = re.fullmatch(r'com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+)-(\d+)(?:-\d+)?', runtime)
        if not match:
            continue
        version = tuple(map(int, match.groups()))
        if not (15, 4) <= version <= sdk_version:
            continue
        for device in group:
            name = device['name']
            if name.startswith('iPhone') and device.get('isAvailable', True):
                candidates.append((version, name, device['udid'], device['state']))
    if not candidates:
        raise SystemExit(f'No available iPhone for iOS 15.4 through {sdk}')
    # Match the existing CI test environment. Fall back when the image retires it.
    def priority(candidate):
        version, name, udid, _ = candidate
        return (version == (18, 5), version, name == 'iPhone 16 Pro', name, udid)

    return max(candidates, key=priority)


def main():
    sdk = subprocess.check_output(['xcrun', '--sdk', 'iphonesimulator', '--show-sdk-version'], text=True).strip()
    devices = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'devices', 'available', '-j']))
    version, name, udid, state = select_iphone(devices['devices'], sdk)
    print(f'{name} / iOS {version[0]}.{version[1]} / SDK {sdk} / {udid} / {state}', flush=True)
    if state not in ('Booted', 'Booting'):
        subprocess.run(['xcrun', 'simctl', 'boot', udid], check=True)
    with open(os.environ['GITHUB_ENV'], 'a', encoding='utf-8') as env:
        print(f'SIMULATOR_ID={udid}', file=env)


if __name__ == '__main__':
    main()
