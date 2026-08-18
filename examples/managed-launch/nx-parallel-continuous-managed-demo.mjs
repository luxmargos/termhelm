#!/usr/bin/env node
// Managed/detached native-terminal Nx continuous parallel demo.
// Re-running this script replaces the previous session for the same
// project-scoped label after its process trees are confirmed stopped.

import { launchDetachedManagedTerminalWindows } from '../../dist/index.js';
import { prepareNxParallelConfig } from './nx-parallel-continuous-config.mjs';

try {
  const config = prepareNxParallelConfig();
  const label = process.env.TERMHELM_NX_LABEL ?? 'termhelm-nx-parallel-continuous';
  const options = {
    label,
    labelScope: { type: 'project', root: config.workspace },
    autoClose: false,
    exitAfterCommand: false,
    shutdownDelayMs: 2_000,
    closeWaitTimeoutMs: 6_000,
    replaceTimeoutMs: 60_000
  };

  console.log(`[demo-nx-parallel-managed] workspace: ${config.workspace}`);
  console.log(`[demo-nx-parallel-managed] command: ${config.command}`);
  console.log(`[demo-nx-parallel-managed] label: ${label}`);
  console.log('[demo-nx-parallel-managed] launching detached managed Nx session');

  const result = await launchDetachedManagedTerminalWindows([{
    title: process.env.TERMHELM_NX_TITLE ?? 'termhelm-nx-parallel-managed',
    cwd: config.workspace,
    command: config.runnerCommand,
    env: config.environment,
    exitMessage: '[demo-nx-parallel-managed] Nx continuous run ended.'
  }], options);

  console.log(`[demo-nx-parallel-managed] ready: label=${result.label} session=${result.sessionId}`);
  console.log('[demo-nx-parallel-managed] run this command again to replace the managed session:');
  console.log('  pnpm run demo:nx:parallel:managed');
  console.log('[demo-nx-parallel-managed] stop it with:');
  console.log(`  node dist/cli.js kill --label ${label} --label-scope project --project-root "${config.workspace}"`);
} catch (error) {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error('[demo-nx-parallel-managed] launch failed before readiness:');
  console.error(detail);
  process.exitCode = 1;
}
