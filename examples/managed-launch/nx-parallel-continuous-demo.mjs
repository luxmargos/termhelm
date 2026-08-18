#!/usr/bin/env node
// Plain native-terminal Nx continuous parallel demo.

import { launchTerminalWindows } from '../../dist/index.js';
import { prepareNxParallelConfig } from './nx-parallel-continuous-config.mjs';

let session;
try {
  const config = prepareNxParallelConfig();
  console.log(`[demo-nx-parallel] workspace: ${config.workspace}`);
  console.log(`[demo-nx-parallel] command: ${config.command}`);
  console.log(`[demo-nx-parallel] mode: ${config.usesExternalWorkspace ? 'configured Nx workspace' : 'isolated examples/nx-sandbox workspace'}`);
  console.log('[demo-nx-parallel] the terminal remains open while Nx runs');
  console.log('[demo-nx-parallel] press Ctrl+C inside it to stop the parallel run');

  session = launchTerminalWindows([{
    title: process.env.TERMHELM_NX_TITLE ?? 'termhelm-nx-parallel-continuous',
    cwd: config.workspace,
    // The runner keeps this window alive and displays command failures.
    command: config.runnerCommand,
    env: config.environment,
    exitMessage: '[demo-nx-parallel] Nx continuous run ended.'
  }], {
    autoClose: false,
    exitAfterCommand: false
  });
} catch (error) {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error('[demo-nx-parallel] launch failed before readiness:');
  console.error(detail);
  process.exitCode = 1;
}

if (session) {
  await session.closed;
  console.log('[demo-nx-parallel] native terminal session ended');
}
