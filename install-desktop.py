"""Conservative installer. Build/probe are isolated; native bundles are immutable."""
from pathlib import Path
import fcntl
import json
import os
import plistlib
import shlex
import shutil
import sys
import tempfile
import time
from install_support import (InstallSafetyError, MacProcesses, apply_installation,
    assert_quiet, authorize_candidate, install_versioned_candidate, preserved_environment,
    previous_recorder, read_json)

LABEL = 'com.tangyi.tingwuclassassistant.agent'
GUARD = 'com.tangyi.tingwuclassassistant.guard'


def write_plist(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(plistlib.dumps(value))


def main(processes=None):
    processes = processes or MacProcesses()
    root = Path(__file__).resolve().parent
    base = Path.home() / 'Library/Application Support/TingwuClassAssistant'
    app = Path.home() / 'Desktop/听课搭子.app'
    agents = Path.home() / 'Library/LaunchAgents'
    plist, guard_plist = agents / (LABEL + '.plist'), agents / (GUARD + '.plist')
    version = json.loads((root / 'package.json').read_text())['version']
    prior = {}
    for target, label in [(plist, LABEL), (guard_plist, GUARD)]:
        if target.exists():
            value = plistlib.loads(target.read_bytes())
            if value.get('Label') != label:
                raise InstallSafetyError('后台服务名称冲突，未应用安装。')
            prior[label] = value
    if app.exists():
        info = app / 'Contents/Info.plist'
        if not info.exists() or plistlib.loads(info.read_bytes()).get('CFBundleIdentifier') != 'com.tangyi.tingwuclassassistant':
            raise InstallSafetyError('桌面同名应用不属于本项目，未应用安装。')
    # An unused candidate left by a denied permission prompt is not an old install.
    existing = bool(prior or (base / 'desktop/server.mjs').exists())
    loaded = {label: processes.service(label) is not None for label in [LABEL, GUARD]}
    check = lambda: assert_quiet(base, processes, existing=existing, expect_service=loaded[LABEL] and processes.service(LABEL) is not None)
    check()
    if any(not (root / 'node_modules' / name).exists() for name in ['ali-oss', 'playwright-core', 'parse5']):
        raise InstallSafetyError('请先运行 npm ci 安装依赖。')
    node_source = shutil.which('node')
    if not (base / 'runtime/node').exists() and not node_source:
        raise InstallSafetyError('请先安装 Node.js。')
    base.mkdir(parents=True, exist_ok=True)
    with (base / '.install.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallSafetyError('已有安装正在进行。')
        with tempfile.TemporaryDirectory(prefix='tingwu-install-build-') as temporary:
            stage = Path(temporary)
            processes.run([sys.executable, str(root / 'build-recorder.py'), '--output-dir', str(stage / 'native')], timeout=180)
            processes.run([sys.executable, str(root / 'build-transcriber.py'), '--output-dir', str(stage / 'native')], timeout=180)
            processes.run(['/usr/bin/swiftc', str(root / 'native/TingwuUI.swift'), '-O', '-o', str(stage / 'native/tingwu-ui')], timeout=180)
            processes.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(stage / 'native/听课搭子录音.app')])
            check()
            previous = previous_recorder(read_json(base / 'data/local/recorder-upgrade.json'), base / 'native') if existing else None
            candidate = install_versioned_candidate(stage / 'native/听课搭子录音.app', base / 'native')
            env = preserved_environment(prior.get(LABEL, {}).get('EnvironmentVariables', {}), candidate['appPath'], fresh=not existing)
            fallback = Path(previous['appPath']) if previous else Path(env.get('TINGWU_LOCAL_RECORDER_APP', str(base / 'native/听课搭子录音.app')))
            if existing and not (fallback / 'Contents/MacOS/recorder').is_file():
                raise InstallSafetyError('原组件回退路径不存在，保留现有安装，请先核对原组件。')
            config = {**prior.get(LABEL, {}), 'Label': LABEL, 'EnvironmentVariables': env,
                'ProgramArguments': [str(base / 'runtime/node'), str(base / 'desktop/server.mjs')],
                'WorkingDirectory': str(base), 'RunAtLoad': True, 'KeepAlive': True,
                'ThrottleInterval': 30, 'ProcessType': 'Background',
                'StandardOutPath': str(base / 'logs/service.log'), 'StandardErrorPath': str(base / 'logs/error.log')}
            guard_config = {**prior.get(GUARD, {}), 'Label': GUARD,
                'ProgramArguments': [str(base / 'runtime/node'), str(base / 'desktop/service-guard.mjs')],
                'WorkingDirectory': str(base), 'RunAtLoad': True, 'StartInterval': 30,
                'ThrottleInterval': 30, 'ProcessType': 'Background',
                'StandardOutPath': str(base / 'logs/guard-output.log'), 'StandardErrorPath': str(base / 'logs/guard-error.log')}
            write_plist(stage / 'agent.plist', config)
            write_plist(stage / 'guard.plist', guard_config)
            contents = stage / '听课搭子.app/Contents'
            (contents / 'MacOS').mkdir(parents=True)
            (contents / 'Resources').mkdir()
            write_plist(contents / 'Info.plist', {'CFBundleName': '听课搭子', 'CFBundleDisplayName': '听课搭子',
                'CFBundleIdentifier': 'com.tangyi.tingwuclassassistant', 'CFBundleVersion': version,
                'CFBundleShortVersionString': version, 'CFBundleExecutable': 'launcher',
                'CFBundlePackageType': 'APPL', 'LSUIElement': True, 'CFBundleIconFile': 'AppIcon',
                'NSAppleEventsUsageDescription': '听课搭子需要控制 Google Chrome，以打开通义听悟并同步课堂录音。'})
            launcher = '''#!/bin/bash
set -eu
USER_DOMAIN="gui/$(id -u)"
PLIST=''' + shlex.quote(str(plist)) + '''
GUARD_PLIST=''' + shlex.quote(str(guard_plist)) + '''
if ! /bin/launchctl print "$USER_DOMAIN/''' + LABEL + '''" >/dev/null 2>&1; then
 /bin/launchctl bootstrap "$USER_DOMAIN" "$PLIST"
fi
if ! /bin/launchctl print "$USER_DOMAIN/''' + GUARD + '''" >/dev/null 2>&1; then
 /bin/launchctl bootstrap "$USER_DOMAIN" "$GUARD_PLIST" >/dev/null 2>&1 || true
fi
/bin/launchctl kickstart "$USER_DOMAIN/''' + LABEL + '''" >/dev/null 2>&1 || true
for attempt in {1..30}; do
 if /usr/bin/curl --silent --fail --max-time 1 http://127.0.0.1:18766/api/status >/dev/null; then
  /usr/bin/open -a "Google Chrome" http://127.0.0.1:18766/
  exit 0
 fi
 /bin/sleep 0.2
done
/usr/bin/osascript -e 'display alert "听课搭子暂时无法启动" message "请检查后台服务日志。"'
'''
            (contents / 'MacOS/launcher').write_text(launcher)
            (contents / 'MacOS/launcher').chmod(0o755)
            iconset = stage / 'AppIcon.iconset'
            iconset.mkdir()
            for size in [16, 32, 128, 256, 512]:
                for scale in [1, 2]:
                    name = f'icon_{size}x{size}' + ('@2x' if scale == 2 else '') + '.png'
                    processes.run(['/usr/bin/sips', '-z', str(size * scale), str(size * scale), str(root / 'extension/icon.png'), '--out', str(iconset / name)])
            processes.run(['/usr/bin/iconutil', '-c', 'icns', str(iconset), '-o', str(contents / 'Resources/AppIcon.icns')])
            replacements = [(root / name, base / name) for name in ['desktop', 'extension', 'node_modules', 'package.json', 'package-lock.json', 'README.md', 'THIRD_PARTY_NOTICES.md', 'LICENSES'] if (root / name).exists()]
            replacements += [(stage / 'native' / name, base / 'native' / name) for name in ['tingwu-live-transcriber', 'tingwu-ui']]
            replacements += [(stage / '听课搭子.app', app), (stage / 'agent.plist', plist), (stage / 'guard.plist', guard_plist)]
            if not (base / 'runtime/node').exists():
                replacements.append((Path(node_source).resolve(), base / 'runtime/node'))
            if existing:
                replacements.append((stage / 'recorder-upgrade.json', base / 'data/local/recorder-upgrade.json'))
            services = [{'plist': target, 'label': label, 'loaded': loaded[label], 'start': not existing or loaded[label]} for target, label in [(guard_plist, GUARD), (plist, LABEL)]]

            proof = None

            def prepare():
                if existing:
                    previous = previous_recorder(read_json(base / 'data/local/recorder-upgrade.json'), base / 'native')
                    fallback = Path(previous['appPath']) if previous else Path(env.get('TINGWU_LOCAL_RECORDER_APP', str(base / 'native/听课搭子录音.app')))
                    if not (fallback / 'Contents/MacOS/recorder').is_file():
                        raise InstallSafetyError('原组件回退路径已改变，保留现有安装。')
                    descriptor = {'schema': 1, 'state': 'pending', **candidate, 'permissionProbe': proof}
                    if previous:
                        descriptor['previousRecorder'] = previous
                    (stage / 'recorder-upgrade.json').write_text(json.dumps(descriptor))

            def authorize():
                nonlocal proof
                proof = authorize_candidate(candidate, processes)
                prepare()  # Check descriptor validity before stopping anything too.

            def verify():
                if not existing or loaded[LABEL] or loaded[GUARD]:
                    for _ in range(100):
                        ready = processes.app_status()
                        if ready and ready.get('version') == version:
                            return
                        time.sleep(0.2)
                    raise InstallSafetyError('新版后台未通过启动验证。')

            (base / 'logs').mkdir(exist_ok=True)
            (base / 'data').mkdir(mode=0o700, exist_ok=True)
            apply_installation(replacements, services, processes=processes, check_idle=check, verify=verify, authorize=authorize, prepare=prepare)
    print('Installed:', app)
    print('Support:', base)
    print('Recorder candidate:', candidate['appPath'])
    if existing:
        print('原组件保留；新版由服务在确认空闲后切换。')


if __name__ == '__main__':
    try:
        main()
    except (InstallSafetyError, OSError, ValueError) as error:
        raise SystemExit(str(error))

