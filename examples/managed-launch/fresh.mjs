#!/usr/bin/env node
import { launchDetachedManagedTerminalWindows } from '../../dist/index.js';
import { checkDemoHealth } from './health.mjs';
import {
  demoEnvironment,
  demoManagedOptions,
  demoTargets
} from './session.mjs';

console.log('[demo-fresh] starting or replacing the managed session in a hidden detached supervisor');
try {
  const result = await launchDetachedManagedTerminalWindows(
    demoTargets(),
    demoManagedOptions()
  );
  console.log(`[demo-fresh] detached session ready: label=${result.label} session=${result.sessionId}`);
  await checkDemoHealth(demoEnvironment());
  console.log('[demo-fresh] health check passed; the four managed daemon windows remain open');
  console.log('[demo-fresh] stop them with: pnpm run demo:managed:kill');
} catch (error) {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error('[demo-fresh] managed launch or health check failed:');
  console.error(detail);
  console.error('[demo-fresh] check terminal diagnostics; stop any surviving demo session with: pnpm run demo:managed:kill');
  process.exitCode = 1;
}
