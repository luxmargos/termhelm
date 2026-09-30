#!/usr/bin/env node
import { checkDemoHealth } from './health.mjs';

let stopping = false;
let wake;
const stopWatching = () => {
  stopping = true;
  wake?.();
};
process.once('SIGINT', stopWatching);
process.once('SIGTERM', stopWatching);

console.log('[demo-watch] watching demo services every 5 seconds; press Ctrl+C to stop watching');
let previousState;
while (!stopping) {
  try {
    await checkDemoHealth(undefined, { timeoutMs: 2_000, log: () => undefined });
    if (stopping) break;
    if (previousState !== 'healthy') console.log('[demo-watch] services healthy');
    previousState = 'healthy';
  } catch (error) {
    if (stopping) break;
    if (previousState !== 'unhealthy') {
      console.error(`[demo-watch] services unhealthy: ${error instanceof Error ? error.message : String(error)}`);
    }
    previousState = 'unhealthy';
  }
  if (!stopping) {
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, 5_000);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  }
}
console.log('[demo-watch] stopped watching; managed daemons continue running');
