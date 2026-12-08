from pathlib import Path
import argparse,subprocess,tempfile
root=Path(__file__).resolve().parent
parser=argparse.ArgumentParser(description='Build the local speech helper without launching it.')
parser.add_argument('--output-dir',type=Path)
options=parser.parse_args()
target=(options.output_dir.resolve() if options.output_dir else root/'native')/'tingwu-live-transcriber'
target.parent.mkdir(parents=True,exist_ok=True)
subprocess.run(['/usr/bin/xcrun','swiftc',str(root/'native/LiveTranscriber.swift'),'-O','-o',str(target),'-module-cache-path',str(Path(tempfile.gettempdir())/'tingwu-swift-cache')],check=True)
subprocess.run(['/usr/bin/codesign','--force','--sign','-','--identifier','com.tangyi.tingwuclassassistant.transcriber',str(target)],check=True)
print(target)
