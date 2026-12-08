"""Conservative, testable installation policies. Importing this module is read-only."""
from pathlib import Path
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import tempfile
import time
import urllib.request
import uuid


class InstallSafetyError(RuntimeError):
    pass


class FileSystem:
    def copy(self, source, target):
        source, target = Path(source), Path(target)
        if source.is_dir():
            shutil.copytree(source, target)
        else:
            shutil.copy2(source, target)

    def replace(self, source, target):
        os.replace(source, target)

    def remove(self, target):
        target = Path(target)
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
        elif target.exists() or target.is_symlink():
            target.unlink()


def validate_idle_status(status, *, existing, now_ms):
    if status is None:
        if existing:
            raise InstallSafetyError('已有安装的录音状态未知，请先打开 App 核对后再安装。')
        return
    if not isinstance(status, dict):
        raise InstallSafetyError('录音状态格式未知，未应用安装。')
    stamp = status.get('updatedAt')
    if not isinstance(stamp, (int, float)) or isinstance(stamp, bool) or not -5000 <= now_ms - stamp <= 6000:
        raise InstallSafetyError('录音状态已过期或未知，未应用安装。')
    active = status.get('active')
    if status.get('recording') is not False or active is not None and (not isinstance(active, dict) or active.get('status') not in ('saved', 'interrupted', 'failed')):
        raise InstallSafetyError('本地录音正在进行或尚未确认结束，请在本节结束后安装。')


def _bundle_fingerprint(app):
    digest = hashlib.sha256()
    for item in sorted(Path(app).rglob('*')):
        if item.is_symlink():
            raise InstallSafetyError('录音组件包含未允许的符号链接。')
        if item.is_file():
            digest.update(str(item.relative_to(app)).encode('utf-8'))
            digest.update(hashlib.sha256(item.read_bytes()).digest())
            digest.update(str(item.stat().st_mode & 0o777).encode())
    return digest.hexdigest()


def install_versioned_candidate(staged_app, native_root, fs=None):
    fs = fs or FileSystem()
    staged_app, native_root = Path(staged_app), Path(native_root)
    info = plistlib.loads((staged_app / 'Contents/Info.plist').read_bytes())
    version, identity = info.get('CFBundleShortVersionString'), info.get('CFBundleIdentifier', '')
    if not re.fullmatch(r'\d+\.\d+\.\d+', version or '') or not identity.startswith('com.tangyi.tingwuclassassistant.recorder'):
        raise InstallSafetyError('录音组件版本或身份无效。')
    binary = staged_app / 'Contents/MacOS/recorder'
    if not binary.is_file() or binary.is_symlink():
        raise InstallSafetyError('录音组件缺少可验证的二进制文件。')
    target = native_root / 'versions' / version / '听课搭子录音.app'
    if any(directory.is_symlink() for directory in [native_root, target.parent.parent, target.parent]):
        raise InstallSafetyError('录音组件版本目录身份未知，拒绝通过符号链接安装。')
    fingerprint = _bundle_fingerprint(staged_app)
    if target.exists():
        if target.is_symlink() or _bundle_fingerprint(target) != fingerprint:
            raise InstallSafetyError('同版本录音组件内容不同，拒绝覆盖；请先核对版本或使用不同的组件版本。')
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name('.recorder-stage-' + uuid.uuid4().hex)
        try:
            fs.copy(staged_app, temporary)
            if target.exists():
                raise InstallSafetyError('录音组件目录刚刚发生变化，未覆盖。')
            fs.replace(temporary, target)
        finally:
            if temporary.exists():
                fs.remove(temporary)
    return {'version': version, 'appPath': str(target), 'sha256': hashlib.sha256(binary.read_bytes()).hexdigest(), 'bundleIdentifier': identity}


def preserved_environment(prior_env, candidate_app, *, fresh):
    result = dict(prior_env or {})
    if fresh:
        result.setdefault('TINGWU_LOCAL_RECORDER_APP', str(candidate_app))
    return result


def previous_recorder(descriptor, native_root):
    """Retain a verified applied component across pending component upgrades."""
    if descriptor is None:
        return None
    if not isinstance(descriptor, dict) or descriptor.get('schema') != 1 or descriptor.get('state') not in ('applied', 'pending', 'permission_required'):
        raise InstallSafetyError('原录音组件更新配置未知，保留现有安装。')
    value = descriptor if descriptor['state'] == 'applied' else descriptor.get('previousRecorder')
    if value is None:
        return None
    if not isinstance(value, dict) or not isinstance(value.get('version'), str) or not isinstance(value.get('sha256'), str) or not re.fullmatch(r'\d+\.\d+\.\d+', value['version']) or not re.fullmatch(r'[a-f0-9]{64}', value['sha256']) or not isinstance(value.get('appPath'), str):
        raise InstallSafetyError('原版本化录音组件身份无效。')
    native_root = Path(native_root)
    app = native_root / 'versions' / value['version'] / '听课搭子录音.app'
    binary = app / 'Contents/MacOS/recorder'
    info_file = app / 'Contents/Info.plist'
    if Path(value['appPath']).resolve() != app.resolve() or any(part.is_symlink() for part in [native_root, app.parent.parent, app.parent, app, app / 'Contents', binary.parent, binary, info_file]) or not binary.is_file() or hashlib.sha256(binary.read_bytes()).hexdigest() != value['sha256']:
        raise InstallSafetyError('原版本化录音组件路径或校验值不符，保留现有安装。')
    try:
        info = plistlib.loads(info_file.read_bytes())
    except (OSError, ValueError, plistlib.InvalidFileException) as error:
        raise InstallSafetyError('原版本化录音组件版本资料无法验证。') from error
    if info.get('CFBundleShortVersionString') != value['version']:
        raise InstallSafetyError('原版本化录音组件版本不符，保留现有安装。')
    return {'version': value['version'], 'appPath': str(app), 'sha256': value['sha256']}


class FileTransaction:
    """Sibling temporary paths make each replacement atomic on its own volume."""
    def __init__(self, fs=None):
        self.fs = fs or FileSystem()
        self.actions = []

    def replace(self, source, target):
        target = Path(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        token = uuid.uuid4().hex
        item = {'target': target, 'new': target.with_name('.' + target.name + '.new-' + token), 'old': target.with_name('.' + target.name + '.old-' + token), 'moved': False, 'installed': False, 'activating': False}
        self.actions.append(item)
        self.fs.copy(Path(source), item['new'])
        if target.exists() or target.is_symlink():
            self.fs.replace(target, item['old'])
            item['moved'] = True
        item['activating'] = True
        self.fs.replace(item['new'], target)
        item['installed'] = True

    def rollback(self):
        errors, remaining = [], []
        for item in reversed(self.actions):
            try:
                # SIGINT can arrive after rename succeeds but before its flag is
                # assigned. These UUID siblings identify this transaction only.
                if item['old'].exists() or item['old'].is_symlink():
                    item['moved'] = True
                if item['activating'] and not (item['new'].exists() or item['new'].is_symlink()):
                    item['installed'] = item['target'].exists() or item['target'].is_symlink()
                if item['installed']:
                    self.fs.remove(item['target'])
                    item['installed'] = False
                if item['moved']:
                    self.fs.replace(item['old'], item['target'])
                    item['moved'] = False
                item['activating'] = False
            except Exception as error:
                errors.append(str(item['target']) + ': ' + str(error))
                remaining.append(item)  # Keep the old sibling backup for manual recovery.
            try:
                self.fs.remove(item['new'])
            except Exception:
                pass  # An unused staging file cannot block restarting restored code.
        self.actions = list(reversed(remaining))
        if errors:
            raise InstallSafetyError('部分文件未能恢复；保留原文件备份：' + '; '.join(errors))

    def commit(self):
        committed, self.actions = self.actions, []
        for item in committed:
            for target in [item['old'], item['new']]:
                try:
                    self.fs.remove(target)
                except Exception:
                    pass  # Installation is committed; leftover backups are safer than rollback.


def apply_installation(replacements, services, *, processes, check_idle, verify, authorize=lambda: None, prepare=lambda: None, fs=None):
    authorize()  # Permission-only validation must finish before any service disruption.
    check_idle()
    for service in services:
        if (processes.service(service['label']) is not None) != service['loaded']:
            raise InstallSafetyError('构建或授权期间后台服务状态发生变化，请重新运行安装。')
    transaction, removed, started, unconfirmed_stops = FileTransaction(fs), [], [], []
    try:
        for service in services:
            if service['loaded']:
                removed.append(service)
                unconfirmed_stops.append(service)
                processes.stop_service(service['plist'], service['label'])
                unconfirmed_stops.remove(service)
        check_idle()  # A capture may have started during staging or service shutdown.
        if any(processes.service(service['label']) is not None for service in services):
            raise InstallSafetyError('后台服务刚刚重新加载，未替换程序文件。')
        prepare()  # Re-read upgrade state only after the old Node service has exited.
        for source, target in replacements:
            transaction.replace(source, target)
        for service in reversed(services):  # Start the main agent before its guard.
            if service['start']:
                started.append(service)
                processes.start_service(service['plist'])
                if processes.service(service['label']) is None:
                    raise InstallSafetyError('后台服务尚未加载：' + service['label'])
        verify()
        transaction.commit()
    except BaseException as original:
        errors, safe_to_restore = [], not unconfirmed_stops
        if unconfirmed_stops:
            errors.append('原服务退出未确认，未自动重新加载服务：' + ', '.join(service['label'] for service in unconfirmed_stops))
        for service in reversed(started):
            try:
                # bootstrap can load a job before reporting failure. Check it too.
                if processes.service(service['label']) is not None:
                    processes.stop_service(service['plist'], service['label'])
            except Exception as error:
                safe_to_restore = False
                errors.append('停止新服务 ' + service['label'] + ': ' + str(error))
        if safe_to_restore:
            try:
                transaction.rollback()
            except Exception as error:
                safe_to_restore = False
                errors.append(str(error))
        else:
            errors.append('服务退出未确认，未替换其运行文件；原文件备份保留在各目标目录旁。')
        if safe_to_restore:
            for service in reversed(removed):
                try:
                    if processes.service(service['label']) is None:
                        processes.start_service(service['plist'])
                except Exception as error:
                    errors.append('恢复原服务 ' + service['label'] + ': ' + str(error))
        if errors:
            if not isinstance(original, Exception):
                if hasattr(original, 'add_note'):
                    original.add_note('恢复情况：' + '; '.join(errors))
                else:
                    original.args = (*original.args, '恢复情况：' + '; '.join(errors))
                raise
            raise InstallSafetyError(str(original) + '；恢复情况：' + '; '.join(errors)) from original
        raise


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return default


class MacProcesses:
    def run(self, args, *, check=True, timeout=30):
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env={**os.environ, 'LC_ALL': 'en_US.UTF-8'})
        if check and result.returncode:
            raise InstallSafetyError('安装命令未完成：' + Path(str(args[0])).name)
        return result

    def executable(self, pid):
        if not isinstance(pid, int) or pid <= 1:
            raise InstallSafetyError('录音组件进程编号未知。')
        result = self.run(['/bin/ps', '-ww', '-p', str(pid), '-o', 'comm='], timeout=3)
        return result.stdout.strip()

    def helper_pids(self, native_root):
        root = str(Path(native_root).resolve()) + '/'
        result = self.run(['/bin/ps', '-ww', '-axo', 'pid=,comm='], timeout=3)
        found = []
        for line in result.stdout.splitlines():
            match = re.match(r'^\s*(\d+)\s+(.+)$', line)
            if match and match[2].startswith(root) and match[2].endswith('/Contents/MacOS/recorder'):
                found.append(int(match[1]))
        return found

    def service(self, label):
        result = self.run(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{label}'], check=False)
        if result.returncode:
            if 'Could not find' in result.stderr:
                return None
            raise InstallSafetyError('后台服务状态未知，未应用安装。')
        match = re.search(r'^\s*pid = (\d+)', result.stdout, re.M)
        return {'pid': int(match[1]) if match else None}

    def stop_service(self, plist, label):
        state = self.service(label)
        if state is None:
            return False
        self.run(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}', str(plist)])
        pid = state['pid']
        for _ in range(120):
            if pid is None:
                return True
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
            time.sleep(0.1)
        raise InstallSafetyError('原后台服务尚未退出，未替换程序文件。')

    def start_service(self, plist):
        self.run(['/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', str(plist)])

    def app_status(self):
        try:
            with urllib.request.urlopen('http://127.0.0.1:18766/api/status', timeout=3) as response:
                return json.load(response)
        except Exception:
            return None


def assert_quiet(base, processes, *, existing, expect_service=False):
    base = Path(base)
    folder = base / 'data/local'
    snapshot = read_json(folder / 'status.json')
    validate_idle_status(snapshot, existing=existing, now_ms=time.time() * 1000)
    if snapshot is None and processes.helper_pids(base / 'native'):
        raise InstallSafetyError('已有录音组件但状态未知，未应用安装。')
    if snapshot is not None:
        executable = processes.executable(snapshot.get('pid'))
        native_root = str((base / 'native').resolve()) + '/'
        if not executable.startswith(native_root) or not executable.endswith('/Contents/MacOS/recorder'):
            raise InstallSafetyError('录音组件进程身份未知，未应用安装。')
        if processes.helper_pids(base / 'native') != [snapshot.get('pid')]:
            raise InstallSafetyError('录音组件数量或身份未确认，未应用安装。')
    command, reply = read_json(folder / 'command.json', {}), read_json(folder / 'reply.json', {})
    if command.get('expiresAt', 0) > time.time() * 1000 and command.get('id') != reply.get('id'):
        raise InstallSafetyError('录音操作仍在途，请完成后再安装。')
    if any(job.get('status') == 'syncing' for job in read_json(folder / 'note-sync.json', {}).values()):
        raise InstallSafetyError('笔记正在同步，请完成后再安装。')
    app = processes.app_status()
    if expect_service and app is None:
        raise InstallSafetyError('已有服务尚未通过状态核查，未应用安装。')
    if app:
        validate_idle_status(app.get('local'), existing=True, now_ms=time.time() * 1000)
        runtime = app.get('runtime', {})
        if any(runtime.get(key) for key in ['busy', 'ticking', 'autoStopBusy', 'namingBusy', 'libraryBusy', 'detailBusy']) or app.get('local', {}).get('uploads', {}).get('busy'):
            raise InstallSafetyError('后台正在处理录音、上传或笔记，请稍后安装。')
    return snapshot


def authorize_candidate(candidate, processes):
    app = Path(candidate['appPath'])
    processes.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(app)])
    with tempfile.TemporaryDirectory(prefix='tingwu-install-permission-') as temporary:
        output = Path(temporary) / 'probe.json'
        for mode in ['--probe', '--request-permission']:
            if output.exists():
                output.unlink()
            processes.run(['/usr/bin/open', '-W', '-n', '-g', '-j', str(app), '--args', mode, str(output)], timeout=180)
            report = read_json(output, {})
            if report.get('helperVersion') != candidate['version'] or report.get('bundleIdentifier') != candidate['bundleIdentifier'] or Path(report.get('bundlePath', '/')).resolve() != app.resolve() or report.get('audioRecorderCreated') is not False or report.get('recordingStarted') is not False:
                raise InstallSafetyError('录音组件授权探测身份不符，旧安装未改动。')
            if report.get('permission') == 'authorized':
                binary = app / 'Contents/MacOS/recorder'
                if hashlib.sha256(binary.read_bytes()).hexdigest() != candidate['sha256']:
                    raise InstallSafetyError('录音组件在授权后发生变化，旧安装未改动。')
                return {'permission': 'authorized', 'helperVersion': candidate['version'], 'sha256': candidate['sha256'], 'bundleIdentifier': candidate['bundleIdentifier'], 'checkedAt': report.get('checkedAt')}
    raise InstallSafetyError('新版录音组件尚未取得麦克风授权，保留旧安装；请授权后重试。')
