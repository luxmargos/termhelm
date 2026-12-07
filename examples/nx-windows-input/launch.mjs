import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const workspace = fileURLToPath(new URL('.', import.meta.url));
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const defaultNxBin = fileURLToPath(new URL('../nx-sandbox/node_modules/.bin', import.meta.url));
const command = 'pnpm run dev:host-apps:run';
const runs = join(workspace, '.runs');
const states = join(workspace, '.state');

function integerOption(value, name, minimum, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return number;
}

function runInCmd(command, targetEnv, stdio) {
  return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/q', '/v:off', '/c', command], {
    cwd: workspace,
    env: windowsEnvironment(targetEnv),
    stdio,
    encoding: 'utf8',
    windowsVerbatimArguments: true
  });
}

function windowsEnvironment(overrides) {
  const names = new Set(Object.keys(overrides).map(key => key.toUpperCase()));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !names.has(key.toUpperCase())));
  return { ...inherited, ...overrides };
}

function runTermhelm(mode, config, state) {
  return spawnSync(process.execPath, [cli, mode, '--config', config], {
    cwd: workspace,
    env: windowsEnvironment({ LOCALAPPDATA: state }),
    stdio: 'inherit'
  });
}

function managedStatePath(runId) {
  return join(states, runId.replaceAll('-', '').slice(0, 12));
}

function createManagedState(runId) {
  const state = managedStatePath(runId);
  mkdirSync(states, { recursive: true });
  if (!lstatSync(states).isDirectory()) throw new Error('The fixture state root must be a directory.');
  // A short path leaves room for the controller's temporary marker filenames.
  mkdirSync(state);
  writeFileSync(join(state, 'owner'), runId, { flag: 'wx' });
  return state;
}

function stopRun(runId) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(runId)) throw new Error('--stop requires a fixture run ID.');
  const directory = join(runs, runId);
  const config = join(directory, 'termhelm.json');
  const state = managedStatePath(runId);
  const owner = join(state, 'owner');
  if (!lstatSync(states, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(state, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(config, { throwIfNoEntry: false })?.isFile() ||
    !lstatSync(owner, { throwIfNoEntry: false })?.isFile() || readFileSync(owner, 'utf8') !== runId) {
    throw new Error('No isolated managed session exists for that fixture run ID.');
  }
  const metadata = JSON.parse(readFileSync(join(directory, 'run.json'), 'utf8'));
  const { options } = JSON.parse(readFileSync(config, 'utf8'));
  if (metadata.runId !== runId || metadata.managedState !== state ||
    options?.label !== `termhelm-nx-input-${runId}` ||
    options.labelScope?.type !== 'project' || options.labelScope.root !== workspace) {
    throw new Error('The fixture run metadata and config do not identify the same managed session.');
  }
  return runTermhelm('kill', config, state);
}

function finish(result) {
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

function run() {
  if (process.platform !== 'win32') throw new Error('Use this fixture from a Windows Terminal window.');
  const { values } = parseArgs({ options: {
    backend: { type: 'string', default: 'foreground' },
    'nx-bin-dir': { type: 'string', default: defaultNxBin },
    readers: { type: 'string', default: '0' },
    'isolate-child-stdin': { type: 'boolean' },
    'second-target': { type: 'boolean' },
    'duration-ms': { type: 'string', default: '300000' },
    'reader-delay-ms': { type: 'string', default: '4000' },
    tui: { type: 'boolean' },
    stream: { type: 'boolean' },
    stop: { type: 'string' }
  } });
  if (values.stop) {
    finish(stopRun(values.stop));
    return;
  }
  const { backend, tui, stream } = values;
  if (!['direct', 'foreground', 'detached'].includes(backend)) throw new Error('Choose direct, foreground or detached.');
  if (backend === 'direct' && values['second-target']) throw new Error('The second target requires a termhelm backend.');
  if (tui && stream) throw new Error('Choose one of --tui or --stream.');

  const readers = integerOption(values.readers, '--readers', 0, 2);
  const duration = integerOption(values['duration-ms'], '--duration-ms', 1000, 900000);
  const readerDelay = integerOption(values['reader-delay-ms'], '--reader-delay-ms', 0, 900000);
  const nxBin = resolve(values['nx-bin-dir']);
  const nxModules = dirname(nxBin);
  if (!existsSync(join(nxBin, 'nx.cmd'))) throw new Error(`Could not find nx.cmd in ${nxBin}.`);
  const { version: nxVersion } = JSON.parse(readFileSync(join(nxModules, 'nx', 'package.json'), 'utf8'));
  if (backend !== 'direct' && !existsSync(cli)) throw new Error('Build termhelm before launching the fixture.');

  const pnpmLookup = runInCmd('where.exe pnpm', {}, 'pipe');
  if (pnpmLookup.error || pnpmLookup.status !== 0) throw pnpmLookup.error ?? new Error('Could not find pnpm in PATH.');
  const pnpmExecutable = pnpmLookup.stdout.trim().split(/\r?\n/)[0];

  const runId = randomUUID();
  const directory = join(runs, runId);
  const label = `termhelm-nx-input-${runId}`;
  mkdirSync(directory, { recursive: true });
  const state = backend === 'direct' ? join(directory, 'state') : createManagedState(runId);
  if (backend === 'direct') mkdirSync(state);

  const probe = join(workspace, 'tools', 'trace-nx.cjs').replaceAll('\\', '/');
  const environment = {
    PATH: [dirname(process.execPath), dirname(pnpmExecutable), nxBin, process.env.PATH ?? process.env.Path].filter(Boolean).join(delimiter),
    NODE_PATH: [nxModules, process.env.NODE_PATH].filter(Boolean).join(delimiter),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require "${probe}"`].filter(Boolean).join(' '),
    LOCALAPPDATA: state,
    NX_DAEMON: 'false',
    NX_NATIVE_FILE_CACHE_DIRECTORY: join(directory, 'nx-native-cache'),
    NX_WORKSPACE_DATA_DIRECTORY: join(directory, 'nx-workspace-data'),
    NX_CACHE_DIRECTORY: join(directory, 'nx-cache'),
    TERMHELM_NX_INPUT_RUN_DIRECTORY: directory,
    TERMHELM_NX_INPUT_RUN_ID: runId,
    TERMHELM_NX_INPUT_EXPECTED_NX_VERSION: nxVersion,
    TERMHELM_NX_INPUT_DURATION_MS: String(duration),
    TERMHELM_NX_INPUT_READER_DELAY_MS: String(readerDelay),
    TERMHELM_NX_INPUT_READERS: String(readers),
    TERMHELM_NX_INPUT_ISOLATE: values['isolate-child-stdin'] ? '1' : '0'
  };
  if (tui) environment.NX_TUI = 'true';
  if (stream) {
    environment.NX_TUI = 'false';
    environment.NX_DEFAULT_OUTPUT_STYLE = 'stream';
  }

  const pnpm = runInCmd('pnpm --version', environment, 'pipe');
  if (pnpm.error || pnpm.status !== 0) throw pnpm.error ?? new Error(pnpm.stderr.trim() || 'pnpm --version failed.');
  const manifest = {
    runId,
    label,
    backend,
    createdAt: new Date().toISOString(),
    nxVersion,
    nodeVersion: process.version,
    pnpmVersion: pnpm.stdout.trim(),
    pnpmExecutable,
    readers,
    readerDelay,
    duration,
    isolateChildStdin: values['isolate-child-stdin'] === true,
    managedState: backend === 'direct' ? undefined : state,
    secondTarget: values['second-target'] === true,
    output: tui ? 'tui' : stream ? 'stream' : 'default'
  };
  writeFileSync(join(directory, 'run.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[nx-input] dir=${directory}`);
  console.log(`[nx-input] run=${runId} backend=${backend} Nx=${nxVersion} Node=${process.version} pnpm=${manifest.pnpmVersion}`);

  let result;
  if (backend === 'direct') {
    result = runInCmd(command, environment, 'inherit');
  } else {
    const targets = [{ title: `Nx input ${nxVersion} ${runId.slice(0, 8)}`, cwd: workspace, command, env: environment }];
    if (values['second-target']) {
      targets.push({
        title: `Nx input companion ${runId.slice(0, 8)}`,
        cwd: workspace,
        command: 'node tools/worker.mjs companion',
        env: environment
      });
    }
    const config = join(directory, 'termhelm.json');
    writeFileSync(config, `${JSON.stringify({
      detached: backend === 'detached',
      targets,
      options: {
        label,
        labelScope: { type: 'project', root: workspace },
        autoClose: true,
        exitAfterCommand: true,
        shutdownDelayMs: 2500,
        closeWaitTimeoutMs: 6000,
        replaceTimeoutMs: 11500
      }
    }, null, 2)}\n`);
    console.log(`[nx-input] config=${config}`);
    console.log(`[nx-input] stop: node examples/nx-windows-input/launch.mjs --stop=${runId}`);
    result = runTermhelm('launch', config, state);
  }
  finish(result);
}

try {
  run();
} catch (error) {
  console.error(`[nx-input] ${error.message}`);
  process.exitCode = 1;
}
