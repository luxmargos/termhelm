import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [project] = process.argv.slice(2);
const env = process.env;
const duration = Number(env.TERMHELM_NX_INPUT_DURATION_MS);
const readerDelay = Number(env.TERMHELM_NX_INPUT_READER_DELAY_MS);
const readerCount = Number(env.TERMHELM_NX_INPUT_READERS);
const projectNumber = Number(project?.split('-').at(-1));
const requestedReader = projectNumber <= readerCount;
const stdinTty = process.stdin.isTTY === true;

function record(event, details = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), event, pid: process.pid, ...details });
  appendFileSync(join(env.TERMHELM_NX_INPUT_RUN_DIRECTORY, `${project}.jsonl`), `${line}\n`);
}

record('started', {
  requestedReader,
  stdinTty,
  stdoutTty: process.stdout.isTTY === true,
  stderrTty: process.stderr.isTTY === true,
  node: process.version,
  nodeExecutable: process.execPath
});
console.log(`[${project}] READY pid=${process.pid} stdinTTY=${stdinTty}`);

let tick = 0;
const heartbeat = setInterval(() => console.log(`[${project}] heartbeat ${++tick}`), 1000);
let reader;
const readerTimer = setTimeout(() => {
  if (!requestedReader) return;
  if (!stdinTty) {
    record('reader-disabled');
    return;
  }
  reader = createInterface({ input: process.stdin });
  process.stdin.on('data', recordInput);
  record('reader-started');
  console.log(`[${project}] stdin reader enabled`);
}, readerDelay);

function recordInput(chunk) {
  record('input-consumed', { bytes: chunk.length });
}

function stop(reason) {
  clearInterval(heartbeat);
  clearTimeout(readerTimer);
  clearTimeout(deadline);
  if (reader) {
    process.stdin.off('data', recordInput);
    reader.close();
    process.stdin.pause();
  }
  console.log(`[${project}] stopped (${reason})`);
  record('stopped', { reason });
  process.exit(0);
}

const deadline = setTimeout(() => stop('duration'), duration);
process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));
process.once('SIGBREAK', () => stop('SIGBREAK'));
