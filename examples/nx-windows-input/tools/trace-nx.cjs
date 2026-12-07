const { readFileSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

const { TERMHELM_NX_INPUT_RUN_DIRECTORY: runDirectory, TERMHELM_NX_INPUT_RUN_ID: runId } = process.env;
const argv = process.argv.slice(1);
const entry = argv[0] ?? '';

if (runDirectory && runId && argv[1] === 'run-many' && /[\\/]nx[\\/]dist[\\/]bin[\\/]nx\.js$/i.test(entry)) {
  const { version: nxVersion } = JSON.parse(readFileSync(resolve(dirname(entry), '../../package.json'), 'utf8'));
  if (nxVersion !== process.env.TERMHELM_NX_INPUT_EXPECTED_NX_VERSION) {
    throw new Error(`Nx input fixture expected ${process.env.TERMHELM_NX_INPUT_EXPECTED_NX_VERSION} but started ${nxVersion}.`);
  }
  const metadata = {
    runId,
    pid: process.pid,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    nodeExecutable: process.execPath,
    nodeVersion: process.version,
    nxVersion,
    argv,
    platform: process.platform,
    stdio: {
      stdinTty: process.stdin.isTTY === true,
      stdoutTty: process.stdout.isTTY === true,
      stderrTty: process.stderr.isTTY === true,
      columns: process.stdout.columns ?? null,
      rows: process.stdout.rows ?? null
    },
    windowsTerminalSession: Boolean(process.env.WT_SESSION)
  };
  writeFileSync(join(runDirectory, 'nx-process.json'), `${JSON.stringify(metadata, null, 2)}\n`);
}
