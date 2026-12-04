import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {stat} from 'node:fs/promises';
import {PROJECT_ROOT,RigConfigStore} from '../lib/rig-config.mjs';

function fail(message) {
  console.error(`Capture setup: ${message}`);
  process.exitCode=1;
}

function findPython(executable) {
  if(path.isAbsolute(executable)||executable.includes('/')||executable.includes('\\'))return path.resolve(executable);
  const finder=process.platform==='win32'?'where.exe':'which';
  const result=spawnSync(finder,[executable],{encoding:'utf8',windowsHide:true,timeout:5000});
  if(result.status!==0||result.error)return null;
  const candidate=(result.stdout||'').split(/\r?\n/).find(Boolean);
  return candidate?path.resolve(candidate):null;
}

const [rootArgument,pythonArgument]=process.argv.slice(2);
if(!rootArgument||!pythonArgument) {
  fail('Pass the CameraScope desktop tools folder and Python executable. Example: npm run configure-capture -- "C:\\CameraScope\\CameraScope-main\\CameraScope-main" "C:\\Python311\\python.exe"');
} else {
  const cameraScopeRoot=path.resolve(rootArgument);
  const cli=path.join(cameraScopeRoot,'scripts','camerascope_cli.py');
  try {
    if(!(await stat(cli).catch(()=>null))?.isFile())throw Error(`The selected folder does not contain scripts/camerascope_cli.py: ${cameraScopeRoot}`);
    const pythonExecutable=findPython(pythonArgument);
    if(!pythonExecutable)throw Error(`Could not find Python executable "${pythonArgument}". Enter its full path or a command available on PATH.`);
    if(process.platform==='win32'&&/\\Microsoft\\WindowsApps\\python(?:\d+(?:\.\d+)?)?\.exe$/i.test(pythonExecutable))
      throw Error('This path is the WindowsApps Python shortcut, not an installed interpreter. Install Python from python.org and enter the full path to python.exe.');
    const version=spawnSync(pythonExecutable,['--version'],{encoding:'utf8',windowsHide:true,timeout:10000});
    if(version.error||version.status!==0)throw Error(`Python could not start: ${version.stderr||version.error?.message||`exit code ${version.status}`}`);
    const check=spawnSync(pythonExecutable,[cli,'capture-sequence','--help'],{cwd:cameraScopeRoot,encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:2*1024*1024});
    if(check.error||check.status!==0)throw Error(`CameraScope could not load its capture command. Check the Python version and CLI dependencies. ${String(check.stderr||check.error?.message||'').trim().slice(-1200)}`);
    const configFile=process.env.RIG_CONFIG_PATH||path.join(PROJECT_ROOT,'.camerascope','rig-config.json');
    const store=new RigConfigStore({file:configFile,env:{}});
    const current=await store.initialize();
    await store.write({...current,cameraScopeRoot,pythonExecutable});
    console.log(`Capture tools found: ${cli}`);
    console.log(`Python ready: ${version.stdout.trim()||version.stderr.trim()}`);
    console.log(`Saved the paths to ${configFile}. Local rig configuration is excluded from Git. Restart the web app, then open Capture.`);
    if(process.env.CAMERASCOPE_ROOT||process.env.CAMERASCOPE_PYTHON)console.log('This terminal already has CameraScope environment overrides; those override the saved paths until you remove or update them.');
  } catch(error) {
    fail(error.message);
  }
}
