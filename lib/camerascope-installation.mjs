import {execFile} from 'node:child_process';
import {readdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

const execute = promisify(execFile);
const isFile = async file => (await stat(file).catch(() => null))?.isFile() === true;
export const cliSetupHelp = 'Place the CameraScope checkout beside this app and install Python on the lab computer, or set CAMERASCOPE_ROOT and CAMERASCOPE_PYTHON. Then restart the rig server.';

export function cameraScopeCli(root) {
  return path.join(root, 'scripts', 'camerascope_cli.py');
}

export async function hasCameraScopeCli(root) {
  return !!root && isFile(cameraScopeCli(root));
}

export async function findCameraScopeRoot(projectRoot) {
  for (const base of [projectRoot, path.dirname(projectRoot)]) {
    for (const relative of ['CameraScope', 'CloneCameraScope', 'CloneCameraScope/CameraScope-main/CameraScope-main', 'CameraScope-main']) {
      const root = path.join(base, relative);
      if (await hasCameraScopeCli(root)) return root;
    }
  }
  return '';
}

export async function findPythonExecutable(env) {
  const windows = process.platform === 'win32';
  // Windows app aliases may open the Store in place of running Python.
  const directories = (env.PATH ?? env.Path ?? '').split(path.delimiter)
    .map(directory => directory.replace(/^"|"$/g, ''))
    .filter(directory => path.isAbsolute(directory) && (!windows || path.basename(directory).toLowerCase() !== 'windowsapps'));
  const names = windows ? ['python.exe', 'python3.exe', 'py.exe'] : ['python3', 'python'];
  const candidates = [...new Set(directories.flatMap(directory => names.map(name => path.join(directory, name))))];
  if (windows && env.LOCALAPPDATA) {
    const installRoot = path.join(env.LOCALAPPDATA, 'Programs', 'Python');
    const installs = await readdir(installRoot, {withFileTypes:true}).catch(() => []);
    for (const install of installs.filter(entry => /^Python\d/.test(entry.name)).sort((a, b) => b.name.localeCompare(a.name, 'en', {numeric:true}))) {
      candidates.push(path.join(installRoot, install.name, 'python.exe'));
    }
  }
  const home = env.USERPROFILE || env.HOME;
  if (home) {
    const bundled = path.join(home, '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python');
    candidates.push(path.join(bundled, windows ? 'python.exe' : 'bin/python3'));
  }
  for (const candidate of candidates) {
    if (!await isFile(candidate)) continue;
    const launcher = windows && path.basename(candidate).toLowerCase() === 'py.exe' ? ['-3'] : [];
    try {
      const {stdout} = await execute(candidate, [...launcher, '-I', '-c', 'import sys; sys.exit(1) if sys.version_info < (3, 8) else print(sys.executable)'],
        {env, timeout:2000, windowsHide:true, maxBuffer:8192});
      const executable = stdout.trim();
      if (path.isAbsolute(executable) && await isFile(executable)) return executable;
    } catch {
      // A broken or incompatible candidate can be skipped.
    }
  }
  return '';
}
