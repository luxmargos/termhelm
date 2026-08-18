import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { posixShellQuote, windowsCmdQuote } from '../../dist/index.js';

const quote = process.platform === 'win32' ? windowsCmdQuote : posixShellQuote;
const SANDBOX_WORKSPACE = fileURLToPath(new URL('../nx-sandbox/', import.meta.url));
const DEFAULT_NX_COMMAND =
  'nx run-many -t dev -p nx-project1 nx-project2 nx-project3 --parallel=3 --nxBail';

function ensureSandboxDependencies(workspace, externalWorkspace) {
  if (externalWorkspace) return;
  const nxExecutable = process.platform === 'win32' ? 'nx.cmd' : 'nx';
  const nxBinDirectory = join(workspace, 'node_modules', '.bin');
  if (existsSync(join(nxBinDirectory, nxExecutable))) return;

  console.log(`[demo-nx-parallel] installing isolated sandbox dependencies in ${workspace}`);
  const packageManager = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const result = spawnSync(packageManager, ['install', '--dir', workspace], {
    cwd: process.cwd(),
    stdio: 'inherit',
    windowsHide: true
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Nx sandbox dependency installation failed with exit code ${String(result.status)}.`);
  }
}

export function prepareNxParallelConfig() {
  const configuredWorkspace = process.env.TERMHELM_NX_WORKSPACE;
  const configuredCommand = process.env.TERMHELM_NX_COMMAND;
  const usesExternalWorkspace = configuredWorkspace !== undefined;
  const workspace = configuredWorkspace ?? SANDBOX_WORKSPACE;
  const command = configuredCommand ?? DEFAULT_NX_COMMAND;
  ensureSandboxDependencies(workspace, usesExternalWorkspace);

  const runner = fileURLToPath(new URL('./nx-parallel-continuous-runner.mjs', import.meta.url));
  const runnerCommand = `${quote(process.execPath)} ${quote(runner)}`;
  const nxBinDirectory = join(workspace, 'node_modules', '.bin');
  const inheritedPath = process.env.PATH ?? process.env.Path ?? '';

  return {
    workspace,
    command,
    runnerCommand,
    environment: {
      TERMHELM_NX_COMMAND: command,
      PATH: `${nxBinDirectory}${delimiter}${inheritedPath}`
    },
    usesExternalWorkspace
  };
}

export { DEFAULT_NX_COMMAND, SANDBOX_WORKSPACE };
