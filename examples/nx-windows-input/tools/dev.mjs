import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [project] = process.argv.slice(2);
const readerCount = Number(process.env.TERMHELM_NX_INPUT_READERS);
const isolateStdin = process.env.TERMHELM_NX_INPUT_ISOLATE === '1' && Number(project.split('-').at(-1)) <= readerCount;
const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.mjs', import.meta.url)), project], {
  stdio: [isolateStdin ? 'ignore' : 'inherit', 'inherit', 'inherit']
});

child.once('error', error => {
  console.error(`[${project}] ${error.message}`);
  process.exitCode = 1;
});

child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
