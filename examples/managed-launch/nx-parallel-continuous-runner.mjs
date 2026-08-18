#!/usr/bin/env node
// Runs the configured Nx command and keeps the terminal available when the
// command exits immediately or fails. This makes workspace/command errors
// visible instead of allowing the native terminal window to disappear.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const command = process.env.TERMHELM_NX_COMMAND ??
  'pnpm exec nx run-many --target=serve --parallel';
const workspace = process.cwd();

console.log(`[termhelm-nx-runner] workspace: ${workspace}`);
console.log(`[termhelm-nx-runner] command: ${command}`);
console.log('[termhelm-nx-runner] starting continuous parallel run...');

function waitForTerminalExit(message) {
  if (!process.stdin.isTTY) {
    console.error(`${message} stdin is not interactive; exiting.`);
    return Promise.resolve();
  }
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    readline.question(`${message} Press Enter to close this terminal.\n`, () => {
      readline.close();
      resolve();
    });
  });
}

let child;
try {
  child = spawn(command, {
    cwd: workspace,
    shell: true,
    stdio: 'inherit'
  });
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  await waitForTerminalExit(`[termhelm-nx-runner] failed to start Nx: ${detail}`);
  process.exitCode = 1;
}

if (child) {
  child.once('error', async error => {
    const detail = error instanceof Error ? error.message : String(error);
    await waitForTerminalExit(`[termhelm-nx-runner] Nx process error: ${detail}`);
    process.exitCode = 1;
  });

  child.once('exit', async (code, signal) => {
    const status = signal !== null
      ? `signal ${signal}`
      : `exit code ${String(code)}`;
    console.log(`[termhelm-nx-runner] Nx parallel run ended with ${status}.`);
    await waitForTerminalExit('[termhelm-nx-runner]');
    if (signal !== null) process.exitCode = 128;
    else if (code !== 0) process.exitCode = code ?? 1;
  });
}