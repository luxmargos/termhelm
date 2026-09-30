import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openManagedControlServer } from '../src/control.js';
import {
  createPosixSidecarLaunch,
  finalizePosixRunner,
  parsePosixSidecarPayload,
  waitAndFinalizePosixRunner
} from '../src/platforms/posix-sidecar.js';
import {
  createTerminalControlPaths,
  MarkerTerminalProcessController,
  type TerminalControlPaths
} from '../src/platforms/controller.js';
import { buildSupervisedPosixCommand, posixShellQuote } from '../src/shell.js';
import type { InternalTerminalLaunchOptions, TerminalTarget } from '../src/types.js';

const temporaryDirectories: string[] = [];
const childProcesses: ChildProcess[] = [];
const runnerProcessGroups: number[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'termhelm-sidecar-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

function payloadFromLaunch(
  launch: ReturnType<typeof createPosixSidecarLaunch>
): ReturnType<typeof parsePosixSidecarPayload> {
  return parsePosixSidecarPayload(readFileSync(launch.payloadPath, 'utf8').trim());
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid(path: string): number {
  const pid = Number(readFileSync(path, 'utf8').trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid test process ID in ${path}.`);
  return pid;
}

function processIdentity(pid: number): { parentPid: number; processGroupId: number } {
  const output = execFileSync('/bin/ps', ['-o', 'ppid=,pgid=', '-p', String(pid)], {
    encoding: 'utf8'
  }).trim();
  const match = /^([0-9]+)\s+([0-9]+)$/.exec(output);
  if (!match) throw new Error(`Invalid test process identity for ${pid}.`);
  return { parentPid: Number(match[1]), processGroupId: Number(match[2]) };
}

function writeProcessTree(directory: string, termBehavior: 'ignore' | 'exit', ignoreHangup = false): {
  rootScriptPath: string;
  rootPidPath: string;
  childPidPath: string;
  grandchildPidPath: string;
  termObservedPaths: [string, string, string];
  environment: Record<string, string>;
} {
  const rootScriptPath = join(directory, 'root.mjs');
  const childScriptPath = join(directory, 'child.mjs');
  const grandchildScriptPath = join(directory, 'grandchild.mjs');
  const rootPidPath = join(directory, 'root.pid');
  const childPidPath = join(directory, 'child.pid');
  const grandchildPidPath = join(directory, 'grandchild.pid');
  const rootTermPath = join(directory, 'root.term');
  const childTermPath = join(directory, 'child.term');
  const grandchildTermPath = join(directory, 'grandchild.term');
  const termHandler = (pathEnvironmentName: string): string => termBehavior === 'ignore'
    ? "process.on('SIGTERM', () => {});"
    : `process.on('SIGTERM', () => { writeFileSync(process.env.${pathEnvironmentName}, 'SIGTERM\\n'); process.exit(0); });`;

  const hangupHandler = ignoreHangup ? "process.on('SIGHUP', () => {});" : '';
  writeFileSync(grandchildScriptPath, [
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.GRANDCHILD_PID_PATH, `${process.pid}\\n`);",
    hangupHandler,
    termHandler('GRANDCHILD_TERM_PATH'),
    'setInterval(() => {}, 1_000);'
  ].filter(Boolean).join('\n'));
  writeFileSync(childScriptPath, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.CHILD_PID_PATH, `${process.pid}\\n`);",
    hangupHandler,
    termHandler('CHILD_TERM_PATH'),
    "spawn(process.execPath, [process.env.GRANDCHILD_SCRIPT_PATH], { env: process.env, stdio: 'ignore' });",
    'setInterval(() => {}, 1_000);'
  ].filter(Boolean).join('\n'));
  writeFileSync(rootScriptPath, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.ROOT_PID_PATH, `${process.pid}\\n`);",
    hangupHandler,
    termHandler('ROOT_TERM_PATH'),
    "spawn(process.execPath, [process.env.CHILD_SCRIPT_PATH], { env: process.env, stdio: 'ignore' });",
    'setInterval(() => {}, 1_000);'
  ].filter(Boolean).join('\n'));

  return {
    rootScriptPath,
    rootPidPath,
    childPidPath,
    grandchildPidPath,
    termObservedPaths: [rootTermPath, childTermPath, grandchildTermPath],
    environment: {
      ROOT_PID_PATH: rootPidPath,
      CHILD_PID_PATH: childPidPath,
      GRANDCHILD_PID_PATH: grandchildPidPath,
      ROOT_TERM_PATH: rootTermPath,
      CHILD_TERM_PATH: childTermPath,
      GRANDCHILD_TERM_PATH: grandchildTermPath,
      CHILD_SCRIPT_PATH: childScriptPath,
      GRANDCHILD_SCRIPT_PATH: grandchildScriptPath
    }
  };
}

function launchWrapper(
  target: TerminalTarget,
  gracefulShutdownMs: number | null = 250,
  extraOptions: InternalTerminalLaunchOptions = {},
  shellPath = process.env.SHELL,
  providedControl?: TerminalControlPaths,
  enableErrexit = false,
  inheritedEnvironment: NodeJS.ProcessEnv = {}
): {
  child: ChildProcess;
  control: TerminalControlPaths;
  sidecarLaunch: NonNullable<InternalTerminalLaunchOptions['posixSidecar']>;
  stderr: () => string;
} {
  const control = providedControl ?? createTerminalControlPaths({
    stateDirectory: temporaryDirectory(),
    gracefulShutdownMs
  });
  const baseOptions: InternalTerminalLaunchOptions = {
    exitAfterCommand: true,
    closeWaitTimeoutMs: 3_000,
    ...extraOptions
  };
  const options: InternalTerminalLaunchOptions = {
    ...baseOptions,
    posixSidecar: {
      ...createPosixSidecarLaunch(target, control, baseOptions),
      scriptPath: join(process.cwd(), 'dist/platforms/posix-sidecar.js')
    }
  };
  const managedCommand = buildSupervisedPosixCommand(target, options, control);
  const command = enableErrexit ? `set -e\n${managedCommand}` : managedCommand;
  const child = spawn('/bin/bash', ['-c', command], {
    detached: true,
    env: {
      ...process.env,
      ...inheritedEnvironment,
      ...(shellPath === undefined ? {} : { SHELL: shellPath })
    },
    stdio: ['pipe', 'ignore', 'pipe']
  });
  childProcesses.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  return { child, control, sidecarLaunch: options.posixSidecar!, stderr: () => stderr };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for POSIX runner test state.');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function waitForExit(child: ChildProcess, timeoutMs = 5_000): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  return await new Promise<number | null>((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for POSIX wrapper exit.')), timeoutMs);
    child.once('exit', code => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const processGroupId of runnerProcessGroups.splice(0)) {
    try { process.kill(-processGroupId, 'SIGKILL'); } catch { /* The group already terminated. */ }
  }
  for (const child of childProcesses.splice(0)) {
    if (child.pid && processExists(child.pid)) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')('POSIX Node group-leader runner', () => {
  it('stores sensitive runner data only in private payload files and sanitizes finalizer state', () => {
    const secretCommand = 'printf termhelm-command-secret';
    const secretEnvironment = 'termhelm-environment-secret';
    const secretToken = 'a'.repeat(43);
    const control = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    const launch = createPosixSidecarLaunch({
      title: 'private payload',
      cwd: temporaryDirectory(),
      command: secretCommand,
      env: { TERMHELM_SECRET: secretEnvironment }
    }, control, {
      exitAfterCommand: true,
      controlEndpoint: join('/tmp', `.tw-${randomUUID()}.sock`),
      authenticationToken: secretToken
    });

    expect(statSync(launch.payloadPath).mode & 0o777).toBe(0o600);
    expect(statSync(launch.finalizerPayloadPath).mode & 0o777).toBe(0o600);
    expect(statSync(launch.detachedFinalizerPayloadPath).mode & 0o777).toBe(0o600);
    expect(launch.payloadPath).not.toContain(secretCommand);
    expect(launch.finalizerPayloadPath).not.toContain(secretToken);
    expect(payloadFromLaunch(launch)).toMatchObject({
      command: secretCommand,
      env: { TERMHELM_SECRET: secretEnvironment },
      authenticationToken: secretToken,
      detachedFinalizerPayloadPath: launch.detachedFinalizerPayloadPath
    });
    const finalizer = parsePosixSidecarPayload(readFileSync(launch.finalizerPayloadPath, 'utf8').trim());
    const detachedFinalizer = parsePosixSidecarPayload(readFileSync(launch.detachedFinalizerPayloadPath, 'utf8').trim());
    expect(finalizer.command).toBe('');
    expect(finalizer.inheritedEnv).toBeUndefined();
    expect(finalizer.env).toBeUndefined();
    expect(finalizer.authenticationToken).toBeUndefined();
    expect(finalizer.detachedFinalizerPayloadPath).toBeUndefined();
    expect(detachedFinalizer).toEqual(finalizer);
  });

  it('accepts OS-compatible inherited names separately and rejects oversized payloads before launch', () => {
    const control = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    const target: TerminalTarget = {
      title: 'inherited environment',
      cwd: temporaryDirectory(),
      command: 'exit 0',
      env: { PATH: '/explicit/path' }
    };
    const launch = createPosixSidecarLaunch(target, control, { exitAfterCommand: true }, {
      'runtime.manager-path': '/private/runtime',
      PATH: '/inherited/path'
    });
    expect(payloadFromLaunch(launch)).toMatchObject({
      inheritedEnv: {
        'runtime.manager-path': '/private/runtime',
        PATH: '/inherited/path'
      },
      env: { PATH: '/explicit/path' }
    });

    const oversizedControl = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    expect(() => createPosixSidecarLaunch(
      target,
      oversizedControl,
      { exitAfterCommand: true },
      { TERMHELM_OVERSIZED: 'x'.repeat(2 * 1024 * 1024) }
    )).toThrow('safe size limit');
    expect(readdirSync(oversizedControl.directory).some(name => name.endsWith('.payload'))).toBe(false);
  });

  it('keeps the target command out of shell process argv', async () => {
    const markerPath = join(temporaryDirectory(), 'argv-ready');
    const secret = `termhelm-argv-secret-${randomUUID()}`;
    const target: TerminalTarget = {
      title: 'argv privacy',
      cwd: temporaryDirectory(),
      command: `secret=${posixShellQuote(secret)}; : > ${posixShellQuote(markerPath)}; while :; do sleep 1; done`
    };
    const { child, control, stderr } = launchWrapper(target);

    await waitFor(() => existsSync(control.readyPath) && existsSync(markerPath));
    const processArguments = execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8' });
    expect(processArguments).not.toContain(secret);
    rmSync(control.targetTokenPath);
    await waitFor(() => existsSync(control.stoppedPath));
    await waitForExit(child);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
  });

  it('drops inherited temporary-directory variables after their directories disappear', async () => {
    const missingTemporaryDirectory = join(temporaryDirectory(), 'removed-context-temp');
    const outputPath = join(temporaryDirectory(), 'effective-temp.txt');
    const command = [
      "const { writeFileSync } = require('node:fs');",
      "const { tmpdir } = require('node:os');",
      `writeFileSync(${JSON.stringify(outputPath)}, tmpdir(), 'utf8');`
    ].join(' ');
    const target: TerminalTarget = {
      title: 'stale inherited temp',
      cwd: temporaryDirectory(),
      command: `${posixShellQuote(process.execPath)} -e ${posixShellQuote(command)}`
    };
    const { child, control, stderr } = launchWrapper(
      target,
      250,
      {},
      process.env.SHELL,
      undefined,
      false,
      {
        TMPDIR: missingTemporaryDirectory,
        TMP: missingTemporaryDirectory,
        TEMP: missingTemporaryDirectory
      }
    );

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(0);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(readFileSync(outputPath, 'utf8')).not.toBe(missingTemporaryDirectory);
    expect(existsSync(readFileSync(outputPath, 'utf8'))).toBe(true);
  });

  it('normalizes relative inherited temp paths and removes empty or non-directory values', async () => {
    const cwd = temporaryDirectory();
    const relativeTemporaryDirectory = 'relative-temp';
    const expectedTemporaryDirectory = join(cwd, relativeTemporaryDirectory);
    mkdirSync(expectedTemporaryDirectory);
    const nonDirectory = join(cwd, 'not-a-directory');
    writeFileSync(nonDirectory, 'file', 'utf8');
    const outputPath = join(cwd, 'temp-environment.json');
    const command = [
      "const { writeFileSync } = require('node:fs');",
      "const { tmpdir } = require('node:os');",
      `writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify({`,
      'TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP, effective: tmpdir()',
      "}), 'utf8');"
    ].join(' ');
    const { child, control } = launchWrapper(
      {
        title: 'relative inherited temp',
        cwd,
        command: `${posixShellQuote(process.execPath)} -e ${posixShellQuote(command)}`
      },
      250,
      {},
      process.env.SHELL,
      undefined,
      false,
      { TMPDIR: '', TMP: nonDirectory, TEMP: relativeTemporaryDirectory }
    );

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(0);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual({
      TEMP: expectedTemporaryDirectory,
      effective: expectedTemporaryDirectory
    });
  });

  it('preserves an explicit target temp value even when it is currently unavailable', async () => {
    const cwd = temporaryDirectory();
    const explicitTemporaryDirectory = join(cwd, 'explicit-future-temp');
    const outputPath = join(cwd, 'explicit-temp.txt');
    const { child, control } = launchWrapper({
      title: 'explicit target temp',
      cwd,
      command: `printf '%s' "$TMPDIR" > ${posixShellQuote(outputPath)}`,
      env: { TMPDIR: explicitTemporaryDirectory }
    });

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(0);
    expect(readFileSync(outputPath, 'utf8')).toBe(explicitTemporaryDirectory);
  });

  it('hands sanitized finalizer state to the detached watcher before readiness', async () => {
    const target: TerminalTarget = {
      title: 'payload lifetime',
      cwd: temporaryDirectory(),
      command: `${posixShellQuote(process.execPath)} -e ${posixShellQuote('setInterval(() => {}, 1000)')}`
    };
    const { child, control, sidecarLaunch, stderr } = launchWrapper(target);

    await waitFor(() => existsSync(control.readyPath));
    expect(existsSync(sidecarLaunch.payloadPath)).toBe(false);
    expect(existsSync(sidecarLaunch.finalizerPayloadPath)).toBe(true);
    expect(existsSync(sidecarLaunch.detachedFinalizerPayloadPath)).toBe(false);
    rmSync(control.targetTokenPath);
    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(143);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(existsSync(sidecarLaunch.finalizerPayloadPath)).toBe(false);
  });

  it('runs target commands under a POSIX login shell without changing the controller wrapper shell', async () => {
    const outputPath = join(temporaryDirectory(), 'shell-output');
    const target: TerminalTarget = {
      title: 'target shell',
      cwd: temporaryDirectory(),
      command: `printf '%s' "$0" > ${posixShellQuote(outputPath)}`
    };
    const { child, control, stderr } = launchWrapper(target, 250, {}, '/bin/sh');

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(0);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(readFileSync(outputPath, 'utf8')).toMatch(/\.command$/);
  });

  it('acknowledges natural completion only after the wrapper observes an empty group', async () => {
    const target: TerminalTarget = { title: 'duplicate title', cwd: temporaryDirectory(), command: 'exit 0' };
    const { child, control, sidecarLaunch, stderr } = launchWrapper(target);

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(0);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(existsSync(control.readyPath)).toBe(true);
    expect(existsSync(control.stoppingPath)).toBe(false);
    expect(existsSync(control.forcedPath)).toBe(false);
    expect(statSync(control.stoppedPath).mode & 0o077).toBe(0);
    expect(existsSync(sidecarLaunch.payloadPath)).toBe(false);
    expect(existsSync(sidecarLaunch.finalizerPayloadPath)).toBe(false);
  });

  it('does not force a naturally completed empty group when the graceful delay is zero', async () => {
    const target: TerminalTarget = { title: 'zero delay', cwd: temporaryDirectory(), command: 'exit 0' };
    const { child, control, stderr } = launchWrapper(target, 0);

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(0);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(existsSync(control.forcedPath)).toBe(false);
  });

  it('finalizes a nonzero runner status even when the invoking shell has errexit enabled', async () => {
    const target: TerminalTarget = { title: 'errexit', cwd: temporaryDirectory(), command: 'exit 23' };
    const { child, control, stderr } = launchWrapper(
      target,
      250,
      {},
      process.env.SHELL,
      undefined,
      true
    );

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(23);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(existsSync(control.readyPath)).toBe(true);
    expect(existsSync(`${control.stoppedPath}.runner-complete`)).toBe(false);
  });

  it('maps a signal-only child result to the conventional 128-plus-signal status', async () => {
    const target: TerminalTarget = {
      title: 'signal status',
      cwd: temporaryDirectory(),
      command: 'kill -TERM $$'
    };
    const { child, control, stderr } = launchWrapper(target);

    await waitFor(() => existsSync(control.stoppedPath));
    expect(await waitForExit(child)).toBe(143);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(existsSync(`${control.stoppedPath}.runner-complete`)).toBe(false);
  });

  it('gracefully stops a parent/child/grandchild group and leaves an unrelated process alive', async () => {
    const directory = temporaryDirectory();
    const tree = writeProcessTree(directory, 'exit');
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
      detached: true,
      stdio: 'ignore'
    });
    childProcesses.push(unrelated);
    const target: TerminalTarget = {
      title: 'same title',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(tree.rootScriptPath)}`,
      env: tree.environment
    };
    const { child, control, stderr } = launchWrapper(target, 1_000);
    await waitFor(() => existsSync(control.readyPath)
      && existsSync(tree.rootPidPath)
      && existsSync(tree.childPidPath)
      && existsSync(tree.grandchildPidPath));
    const ownedPids = [readPid(tree.rootPidPath), readPid(tree.childPidPath), readPid(tree.grandchildPidPath)];

    rmSync(control.targetTokenPath);
    await waitFor(() => existsSync(control.stoppedPath));
    await waitForExit(child);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(tree.termObservedPaths.every(path => existsSync(path))).toBe(true);
    expect(ownedPids.every(pid => !processExists(pid))).toBe(true);
    expect(existsSync(control.forcedPath)).toBe(false);
    expect(processExists(unrelated.pid!)).toBe(true);
  });

  it('withholds stopped acknowledgement while an observed descendant survives outside the owned group', async () => {
    const directory = temporaryDirectory();
    const scriptPath = join(directory, 'escape.mjs');
    const escapedPidPath = join(directory, 'escaped.pid');
    writeFileSync(scriptPath, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const escaped = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
      "writeFileSync(process.env.ESCAPED_PID_PATH, `${escaped.pid}\\n`);",
      'escaped.unref();',
      'setInterval(() => {}, 1_000);'
    ].join('\n'));
    const { child, control } = launchWrapper({
      title: 'escaped descendant',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(scriptPath)}`,
      env: { ESCAPED_PID_PATH: escapedPidPath }
    }, 250);
    await waitFor(() => existsSync(control.readyPath) && existsSync(escapedPidPath));
    const escapedPid = readPid(escapedPidPath);

    try {
      rmSync(control.targetTokenPath);
      const diagnosticPath = `${control.stoppedPath}.termination-blocked.json`;
      await waitFor(() => existsSync(diagnosticPath));
      expect(existsSync(control.stoppedPath)).toBe(false);
      expect(processExists(escapedPid)).toBe(true);
      expect(JSON.parse(readFileSync(diagnosticPath, 'utf8'))).toMatchObject({
        state: 'termination-blocked',
        inspectionFailed: false,
        processes: [expect.objectContaining({ pid: escapedPid })]
      });

      process.kill(escapedPid, 'SIGKILL');
      await waitFor(() => existsSync(control.stoppedPath));
      await waitForExit(child);
      expect(existsSync(diagnosticPath)).toBe(false);
    } finally {
      if (processExists(escapedPid)) {
        try { process.kill(escapedPid, 'SIGKILL'); } catch { /* The escaped child already exited. */ }
      }
    }
  });

  it('forces an uncooperative tree from inside the live group leader and never harms an unrelated process', async () => {
    const directory = temporaryDirectory();
    const tree = writeProcessTree(directory, 'ignore');
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
      detached: true,
      stdio: 'ignore'
    });
    childProcesses.push(unrelated);
    const target: TerminalTarget = {
      title: 'same title',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(tree.rootScriptPath)}`,
      env: tree.environment
    };
    const { child, control } = launchWrapper(target, 100);
    await waitFor(() => existsSync(control.readyPath)
      && existsSync(tree.rootPidPath)
      && existsSync(tree.childPidPath)
      && existsSync(tree.grandchildPidPath));
    const ownedPids = [readPid(tree.rootPidPath), readPid(tree.childPidPath), readPid(tree.grandchildPidPath)];

    rmSync(control.targetTokenPath);
    await waitFor(() => existsSync(control.stoppedPath));
    await waitForExit(child);
    expect(existsSync(control.forcedPath)).toBe(true);
    expect(existsSync(control.failedPath)).toBe(false);
    expect(ownedPids.every(pid => !processExists(pid))).toBe(true);
    expect(processExists(unrelated.pid!)).toBe(true);
  });

  it('waits indefinitely until a later finite request enables forced shutdown', async () => {
    const directory = temporaryDirectory();
    const tree = writeProcessTree(directory, 'ignore');
    const target: TerminalTarget = {
      title: 'infinite grace',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(tree.rootScriptPath)}`,
      env: tree.environment
    };
    const { child, control } = launchWrapper(target, null);
    await waitFor(() => existsSync(control.readyPath)
      && existsSync(tree.rootPidPath)
      && existsSync(tree.childPidPath)
      && existsSync(tree.grandchildPidPath));
    const ownedPids = [readPid(tree.rootPidPath), readPid(tree.childPidPath), readPid(tree.grandchildPidPath)];
    const controller = new MarkerTerminalProcessController(control);

    controller.requestClose(null);
    await waitFor(() => existsSync(control.stoppingPath));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(existsSync(control.forcedPath)).toBe(false);
    expect(existsSync(control.stoppedPath)).toBe(false);
    expect(ownedPids.every(processExists)).toBe(true);

    controller.requestClose(0);
    await waitFor(() => existsSync(control.stoppedPath));
    await waitForExit(child);
    expect(existsSync(control.forcedPath)).toBe(true);
    expect(ownedPids.every(pid => !processExists(pid))).toBe(true);
  });

  it('finalizes the owned tree when Terminal destroys the wrapper and sends SIGHUP to the foreground group', async () => {
    const directory = temporaryDirectory();
    const tree = writeProcessTree(directory, 'exit', true);
    const target: TerminalTarget = {
      title: 'terminal window closure',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(tree.rootScriptPath)}`,
      env: tree.environment
    };
    const { child, control, sidecarLaunch, stderr } = launchWrapper(target, 1_000);
    await waitFor(() => existsSync(control.readyPath)
      && existsSync(tree.rootPidPath)
      && existsSync(tree.childPidPath)
      && existsSync(tree.grandchildPidPath));
    const ownedPids = [readPid(tree.rootPidPath), readPid(tree.childPidPath), readPid(tree.grandchildPidPath)];
    const runnerProcessGroupId = processIdentity(ownedPids[0]!).processGroupId;
    runnerProcessGroups.push(runnerProcessGroupId);
    expect(existsSync(sidecarLaunch.payloadPath)).toBe(false);
    expect(existsSync(sidecarLaunch.finalizerPayloadPath)).toBe(true);
    expect(existsSync(sidecarLaunch.detachedFinalizerPayloadPath)).toBe(false);

    child.kill('SIGKILL');
    try {
      process.kill(-runnerProcessGroupId, 'SIGHUP');
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error;
    }

    await waitFor(() => existsSync(control.stoppingPath));
    await waitFor(() => existsSync(control.stoppedPath));
    await waitFor(() => ownedPids.every(pid => !processExists(pid)));
    await waitForExit(child);
    expect(stderr()).not.toContain('termhelm POSIX controller:');
    expect(existsSync(control.failedPath)).toBe(false);
    expect(existsSync(`${control.stoppedPath}.runner-complete`)).toBe(false);
    expect(existsSync(sidecarLaunch.payloadPath)).toBe(false);
    expect(existsSync(sidecarLaunch.finalizerPayloadPath)).toBe(true);
    expect(existsSync(sidecarLaunch.detachedFinalizerPayloadPath)).toBe(false);
  });

  it('cleans up the owned tree when the authenticated supervisor watch disconnects', async () => {
    const directory = temporaryDirectory();
    const tree = writeProcessTree(directory, 'exit');
    const control = createTerminalControlPaths({
      stateDirectory: temporaryDirectory(),
      gracefulShutdownMs: 1_000
    });
    // macOS limits Unix-domain socket paths to roughly one hundred bytes.
    const endpoint = join('/tmp', `.tw-${randomUUID()}.sock`);
    const authenticationToken = 'a'.repeat(43);
    const server = await openManagedControlServer({
      endpoint,
      authenticationToken,
      onStop: async reason => ({ reason, forcedTargetIds: [], uiCloseResults: [], warnings: [] }),
      sessionId: control.sessionId,
      controllerTargetIds: [control.id]
    });
    const target: TerminalTarget = {
      title: 'supervisor disconnect',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(tree.rootScriptPath)}`,
      env: tree.environment
    };
    const { child } = launchWrapper(target, 1_000, {
      controlEndpoint: endpoint,
      authenticationToken
    }, process.env.SHELL, control);
    let serverClosed = false;
    try {
      await waitFor(() => existsSync(control.readyPath)
        && existsSync(tree.rootPidPath)
        && existsSync(tree.childPidPath)
        && existsSync(tree.grandchildPidPath));
      const ownedPids = [readPid(tree.rootPidPath), readPid(tree.childPidPath), readPid(tree.grandchildPidPath)];

      await server.close();
      serverClosed = true;
      await waitFor(() => existsSync(control.stoppedPath));
      await waitForExit(child);
      expect(tree.termObservedPaths.every(path => existsSync(path))).toBe(true);
      expect(ownedPids.every(pid => !processExists(pid))).toBe(true);
      expect(existsSync(control.forcedPath)).toBe(false);
      expect(existsSync(control.failedPath)).toBe(false);
    } finally {
      if (!serverClosed) await server.close().catch(() => undefined);
    }
  });

  it('absorbs terminal SIGINT in the runner while delivering it to the foreground command', async () => {
    const directory = temporaryDirectory();
    const scriptPath = join(directory, 'interruptible.mjs');
    const pidPath = join(directory, 'interruptible.pid');
    const interruptPath = join(directory, 'interruptible.sigint');
    writeFileSync(scriptPath, [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(pidPath)}, \`${'${process.pid}'}\\n\`);`,
      `process.on('SIGINT', () => writeFileSync(${JSON.stringify(interruptPath)}, 'SIGINT\\n'));`,
      'setInterval(() => {}, 1_000);'
    ].join('\n'));
    const target: TerminalTarget = {
      title: 'interruptible',
      cwd: directory,
      command: `${posixShellQuote(process.execPath)} ${posixShellQuote(scriptPath)}`
    };
    const { child, control } = launchWrapper(target, 500);
    await waitFor(() => existsSync(control.readyPath) && existsSync(pidPath));
    const targetPid = readPid(pidPath);
    const { processGroupId } = processIdentity(targetPid);

    process.kill(-processGroupId, 'SIGINT');
    await waitFor(() => existsSync(interruptPath));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(processExists(targetPid)).toBe(true);
    expect(existsSync(control.stoppingPath)).toBe(false);
    expect(existsSync(control.stoppedPath)).toBe(false);
    expect(existsSync(control.failedPath)).toBe(false);

    rmSync(control.targetTokenPath);
    await waitFor(() => existsSync(control.stoppedPath));
    await waitForExit(child);
  });

  it('publishes no terminal marker when finalization cannot reconfirm the wrapper ESRCH observation', async () => {
    const directory = temporaryDirectory();
    const target: TerminalTarget = { title: 'identity', cwd: directory, command: 'exit 0' };
    const control = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    const launch = createPosixSidecarLaunch(target, control, { exitAfterCommand: true });
    const payload = payloadFromLaunch(launch);
    writeFileSync(control.readyPath, 'ready\n', { mode: 0o600 });
    const killSpy = vi.spyOn(process, 'kill');

    const currentProcessGroupId = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], {
      encoding: 'utf8'
    }).trim());
    expect(await finalizePosixRunner(payload, currentProcessGroupId, true)).toBe(false);
    expect(existsSync(control.failedPath)).toBe(false);
    expect(existsSync(control.stoppedPath)).toBe(false);
    expect(killSpy.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
  });

  it('publishes failed only after an absent group proves controller failure is terminal', async () => {
    const directory = temporaryDirectory();
    const target: TerminalTarget = { title: 'failed', cwd: directory, command: 'exit 0' };
    const control = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    const launch = createPosixSidecarLaunch(target, control, { exitAfterCommand: true });
    const payload = payloadFromLaunch(launch);
    writeFileSync(control.readyPath, 'ready\n', { mode: 0o600 });

    const witness = spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
    childProcesses.push(witness);
    const processGroupId = witness.pid;
    if (processGroupId === undefined) throw new Error('POSIX absence witness did not return a PID.');
    await waitForExit(witness);

    expect(await finalizePosixRunner(payload, processGroupId, true)).toBe(false);
    expect(existsSync(control.failedPath)).toBe(true);
    expect(existsSync(control.stoppedPath)).toBe(false);
  });

  it('publishes the stopped marker without waiting on an optional supervisor reconnection', async () => {
    const directory = temporaryDirectory();
    const target: TerminalTarget = { title: 'stalled supervisor', cwd: directory, command: 'exit 0' };
    const control = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    const endpoint = join('/tmp', `.tw-stall-${randomUUID()}.sock`);
    const sockets = new Set<Socket>();
    const server = createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, resolve);
    });

    try {
      const launch = createPosixSidecarLaunch(target, control, {
        exitAfterCommand: true,
        controlEndpoint: endpoint,
        authenticationToken: 'a'.repeat(43)
      });
      const payload = payloadFromLaunch(launch);
      writeFileSync(control.readyPath, 'ready\n', { mode: 0o600 });
      writeFileSync(
        `${control.stoppedPath}.runner-complete`,
        `${control.sessionId}:${control.id}\n`,
        { mode: 0o600 }
      );
      const witness = spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
      childProcesses.push(witness);
      const processGroupId = witness.pid;
      if (processGroupId === undefined) throw new Error('POSIX absence witness did not return a PID.');
      await waitForExit(witness);
      const startedAt = Date.now();

      expect(await finalizePosixRunner(payload, processGroupId, true)).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(existsSync(control.stoppedPath)).toBe(true);
      expect(existsSync(`${control.stoppedPath}.runner-complete`)).toBe(false);
      expect(sockets.size).toBe(0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(endpoint, { force: true });
    }
  });

  it('bounds forced confirmation by elapsed time and leaves a present group unacknowledged', async () => {
    const directory = temporaryDirectory();
    const target: TerminalTarget = { title: 'timeout', cwd: directory, command: 'exit 0' };
    const control = createTerminalControlPaths({ stateDirectory: temporaryDirectory() });
    const launch = createPosixSidecarLaunch(target, control, {
      exitAfterCommand: true,
      closeWaitTimeoutMs: 40
    });
    const payload = payloadFromLaunch(launch);
    const currentProcessGroupId = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], {
      encoding: 'utf8'
    }).trim());
    const startedAt = Date.now();

    expect(await waitAndFinalizePosixRunner(payload, currentProcessGroupId)).toBe(false);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(existsSync(control.failedPath)).toBe(false);
    expect(existsSync(control.stoppedPath)).toBe(false);
  });

  it.skipIf(!existsSync('/bin/bash'))('keeps a command-accepting fallback shell in the runner-owned group', async () => {
    const directory = temporaryDirectory();
    const fallbackPidPath = join(directory, 'fallback.pid');
    const fallbackCommandPath = join(directory, 'fallback-command-ran');
    const bashEnvironmentPath = join(directory, 'fallback-env.sh');
    writeFileSync(bashEnvironmentPath, [
      'if [ "${TERMHELM_INTERNAL_FALLBACK_SHELL:-}" = 1 ]; then',
      `  printf '%s\\n' "$$" > ${posixShellQuote(fallbackPidPath)}`,
      'fi'
    ].join('\n'));
    const target: TerminalTarget = {
      title: 'fallback',
      cwd: directory,
      command: 'exit 0',
      env: { BASH_ENV: bashEnvironmentPath }
    };
    const { child, control } = launchWrapper(target, 500, { exitAfterCommand: false }, '/bin/bash');
    await waitFor(() => existsSync(control.readyPath) && existsSync(fallbackPidPath));
    const fallbackPid = readPid(fallbackPidPath);
    const identity = processIdentity(fallbackPid);
    expect(identity.processGroupId).toBe(identity.parentPid);
    expect(processExists(fallbackPid)).toBe(true);
    child.stdin?.write(`: > ${posixShellQuote(fallbackCommandPath)}\n`);
    await waitFor(() => existsSync(fallbackCommandPath));
    expect(processExists(fallbackPid)).toBe(true);
    rmSync(control.targetTokenPath);
    await waitFor(() => existsSync(control.stoppedPath));
    await waitForExit(child);
    expect(existsSync(control.forcedPath)).toBe(false);
    expect(processExists(fallbackPid)).toBe(false);
  });
});
