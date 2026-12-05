import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The Python collector's platform contract is unchanged; this only selects a test interpreter for developers.
const cwd = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const python = windows ? 'py' : 'python3';
const args = [...(windows ? ['-3'] : []), '-I', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'];
execFileSync(python, args, { cwd, stdio: 'inherit', windowsHide: true, shell: false });
