#!/usr/bin/env node
const project = process.argv[2] ?? 'unknown';
let tick = 0;

console.log(`[${project}] READY pid=${process.pid}`);
const timer = setInterval(() => {
  console.log(`[${project}] heartbeat ${++tick}`);
}, 1_000);

function stop(signal) {
  clearInterval(timer);
  console.log(`[${project}] stopping on ${signal}`);
  process.exit(0);
}

process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));
process.once('SIGBREAK', () => stop('SIGBREAK'));
