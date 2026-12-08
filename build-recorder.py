"""Build the background microphone helper without launching or requesting access."""
from pathlib import Path
import argparse, plistlib, subprocess, tempfile
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output-dir', type=Path, help='Build into this staging directory; never launches the helper.')
options = parser.parse_args()
root = Path(__file__).resolve().parent
app = (options.output_dir.resolve() if options.output_dir else root / 'native') / '听课搭子录音.app'
mac = app / 'Contents/MacOS'
mac.mkdir(parents=True, exist_ok=True)
subprocess.run(['/usr/bin/xcrun', 'swiftc', '-parse-as-library', str(root/'native/RecorderLifecycle.swift'), str(root/'native/LocalRecorder.swift'), '-O', '-o', str(mac/'recorder'), '-module-cache-path', str(Path(tempfile.gettempdir())/'tingwu-swift-cache')], check=True)
info = {'CFBundleName':'听课搭子录音 2', 'CFBundleDisplayName':'听课搭子录音 2', 'CFBundleIdentifier':'com.tangyi.tingwuclassassistant.recorder.v2', 'CFBundleVersion':'0.21.0', 'CFBundleShortVersionString':'0.21.0', 'CFBundleExecutable':'recorder', 'CFBundlePackageType':'APPL', 'LSUIElement':True, 'NSMicrophoneUsageDescription':'新版听课搭子录音组件按课表将课堂声音保存在电脑；授权后只有你或课表明确开始才录音。'}
(app/'Contents/Info.plist').write_bytes(plistlib.dumps(info))
subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--identifier', info['CFBundleIdentifier'], str(app)], check=True)
print(app)
