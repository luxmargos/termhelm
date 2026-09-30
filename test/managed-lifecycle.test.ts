import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const fakePlatform = vi.hoisted(() => {
  interface FakeController {
    id: string;
    sessionId: string;
    active: boolean;
    closeCalls: number;
    disposeCalls: number;
    onRequestClose?: (shutdownDelayMs?: number | null) => void;
    corruptStoppedMarker(): void;
    finish(forced?: boolean): void;
  }
  const controllers: FakeController[] = [];
  let overlapDetected = false;
  let afterLaunch: ((model: FakeController, controller: Record<string, unknown>) => void) | undefined;

  function writeMarker(options: Record<string, unknown>, state: 'ready' | 'stopped' | 'forced'): void {
    const path = options[`${state}Path`] as string;
    const temporaryPath = `${path}.${process.pid}.test.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify({
      version: 2,
      sessionId: options.sessionId,
      targetId: options.id,
      state,
      updatedAt: new Date().toISOString()
    })}\n`, { mode: 0o600 });
    renameSync(temporaryPath, path);
  }

  const launch = vi.fn((_target: unknown, _launchOptions: unknown, options: Record<string, unknown>) => {
    const sessionId = options.sessionId as string;
    if (controllers.some(controller => controller.active && controller.sessionId !== sessionId)) {
      overlapDetected = true;
    }
    const model: FakeController = {
      id: options.id as string,
      sessionId,
      active: true,
      closeCalls: 0,
      disposeCalls: 0,
      corruptStoppedMarker() {
        writeFileSync(options.stoppedPath as string, '{malformed', { mode: 0o600 });
      },
      finish(forced = false) {
        if (!this.active) return;
        if (forced) writeMarker(options, 'forced');
        writeMarker(options, 'stopped');
        this.active = false;
      }
    };
    controllers.push(model);
    writeMarker(options, 'ready');
    const controller = {
      id: model.id,
      readyPath: options.readyPath,
      stoppingPath: options.stoppingPath,
      stoppedPath: options.stoppedPath,
      failedPath: options.failedPath,
      forcedPath: options.forcedPath,
      requestClose: vi.fn((shutdownDelayMs?: number | null) =>
        model.onRequestClose ? model.onRequestClose(shutdownDelayMs) : model.finish()
      ),
      waitUntilReady: vi.fn(() => true),
      waitUntilStopped: vi.fn(() => !model.active),
      wasForced: vi.fn(() => false),
      terminalUiOutcome: vi.fn((autoClose: boolean) => {
        if (autoClose) model.closeCalls += 1;
        return autoClose ? 'closed' : 'preserved';
      }),
      close: vi.fn(() => {
        model.closeCalls += 1;
        if (model.onRequestClose) model.onRequestClose();
        else model.finish();
        return !model.active;
      }),
      dispose: vi.fn(() => { model.disposeCalls += 1; })
    };
    afterLaunch?.(model, controller);
    return controller;
  });

  return {
    controllers,
    launch,
    reset() {
      controllers.splice(0);
      overlapDetected = false;
      afterLaunch = undefined;
      launch.mockClear();
    },
    setAfterLaunch(callback: ((model: FakeController, controller: Record<string, unknown>) => void) | undefined) {
      afterLaunch = callback;
    },
    overlapDetected: () => overlapDetected
  };
});

vi.mock('../src/platforms/macos.js', () => ({
  launchMacTerminalController: (
    target: unknown,
    launchOptions: unknown,
    controllerOptions: Record<string, unknown>
  ) => fakePlatform.launch(target, launchOptions, controllerOptions)
}));
vi.mock('../src/platforms/linux.js', () => ({
  launchLinuxTerminalController: (
    target: unknown,
    _launcher: unknown,
    launchOptions: unknown,
    controllerOptions: Record<string, unknown>
  ) => fakePlatform.launch(target, launchOptions, controllerOptions),
  resolveLinuxLauncher: () => () => ({ command: 'fake-terminal', args: [] })
}));
vi.mock('../src/platforms/windows.js', () => ({
  launchWindowsTerminalController: (
    target: unknown,
    launchOptions: unknown,
    controllerOptions: Record<string, unknown>,
    _backend: unknown
  ) => fakePlatform.launch(target, launchOptions, controllerOptions),
  resolveWindowsControllerBackend: () => ({
    executable: 'powershell.exe',
    scriptPath: 'C:\\fake\\termhelm-controller.ps1'
  })
}));

import {
  killManagedTerminalWindows,
  launchManagedTerminalWindows,
  runManagedTerminalSupervisor,
  startManagedTerminalWindows
} from '../src/managed.js';
import { TerminalControllerLaunchError, type TerminalProcessController } from '../src/platforms/controller.js';
import {
  createManagedSessionRecord,
  readManagedLaunchIntents,
  readManagedSessionRecord,
  removeManagedSessionRecordIfOwned,
  resolveManagedLabelIdentity,
  managedTerminalRuntimeDirectory,
  withManagedLabelLocks,
  writeManagedSessionRecord
} from '../src/manager.js';

const target = (title: string) => ({ title, cwd: process.cwd(), command: 'fake command' });

describe('managed lifecycle state machine', () => {
  it('starts the replacement deadline only after platform backend preflight', () => {
    const source = readFileSync('src/managed.ts', 'utf8');
    const initializeStart = source.indexOf('private async initialize(): Promise<void>');
    const initializeSource = source.slice(initializeStart, source.indexOf('\n  private ', initializeStart + 1));
    const preflightIndex = initializeSource.indexOf('const platformBackend = preflightManagedBackend()');
    const deadlineIndex = initializeSource.indexOf('const deadline = Date.now() + this.replaceTimeoutMs');
    const locksIndex = initializeSource.indexOf('await withManagedLabelLocks(');

    expect(initializeStart).toBeGreaterThanOrEqual(0);
    expect(preflightIndex).toBeGreaterThanOrEqual(0);
    expect(deadlineIndex).toBeGreaterThan(preflightIndex);
    expect(locksIndex).toBeGreaterThan(deadlineIndex);
  });

  it('uses a five-second grace for managed launches without a shutdown override', async () => {
    fakePlatform.reset();
    const session = startManagedTerminalWindows([target('default grace')], {
      label: `default-grace-${randomUUID()}`
    });
    await session.ready;
    expect(fakePlatform.launch).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ gracefulShutdownMs: 5_000 })
    );
    await session.close();
  });

  it('gives default replacement extra launch time without extending an explicit deadline', async () => {
    fakePlatform.reset();
    const session = startManagedTerminalWindows([target('default replacement')], {
      label: `default-replacement-${randomUUID()}`
    });
    expect(session).toHaveProperty('replaceTimeoutMs', 21_000);
    await session.ready;
    await session.close();

    const explicit = startManagedTerminalWindows([target('explicit replacement')], {
      label: `explicit-replacement-${randomUUID()}`,
      replaceTimeoutMs: 1_000
    });
    expect(explicit).toHaveProperty('replaceTimeoutMs', 1_000);
    await explicit.ready;
    await explicit.close();
  });

  it('handles wrapper shutdown signals and restores signal listeners', async () => {
    fakePlatform.reset();
    const previousExitCode = process.exitCode;
    const listenerCounts = new Map(
      ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, process.listenerCount(signal)])
    );
    try {
      const operation = launchManagedTerminalWindows([target('signal')], {
        label: `signal-${randomUUID()}`,
        shutdownDelayMs: 0,
        closeWaitTimeoutMs: 500,
        replaceTimeoutMs: 3_000
      });
      while (!fakePlatform.controllers.some(controller => controller.active)) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      process.emit('SIGTERM', 'SIGTERM');
      await expect(operation).resolves.toBeUndefined();
      expect(fakePlatform.controllers.some(controller => controller.active)).toBe(false);
      expect(process.exitCode).toBe(143);
      for (const [signal, count] of listenerCounts) {
        expect(process.listenerCount(signal)).toBe(count);
      }
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('keeps supervising when a detached readiness observer disappears', async () => {
    fakePlatform.reset();
    const label = `observer-loss-${randomUUID()}`;
    let notificationCount = 0;
    const operation = runManagedTerminalSupervisor([target('observer-loss')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    }, {
      onReady: async () => {
        notificationCount += 1;
        setTimeout(() => {
          void killManagedTerminalWindows(label, { timeoutMs: 3_000 });
        }, 0);
        throw new Error('readiness observer disconnected');
      }
    });

    await expect(operation).resolves.toBeUndefined();
    expect(notificationCount).toBe(1);
    expect(fakePlatform.controllers.some(controller => controller.active)).toBe(false);
  });

  it('replaces by authenticated label acknowledgement without old/new overlap or title selection', async () => {
    fakePlatform.reset();
    const label = `lifecycle-${randomUUID()}`;
    const first = startManagedTerminalWindows([target('duplicate'), target('duplicate')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await first.ready;

    const latest = startManagedTerminalWindows([target('renamed display title')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await latest.ready;
    await expect(first.closed).resolves.toMatchObject({ reason: 'replaced' });
    expect(fakePlatform.overlapDetected()).toBe(false);
    expect(fakePlatform.launch).toHaveBeenCalledTimes(3);

    const result = await latest.close();
    await expect(latest.close()).resolves.toBe(result);
    expect(result.reason).toBe('closed');
    expect(readManagedLaunchIntents(resolveManagedLabelIdentity(label))).toEqual([
      expect.objectContaining({ sessionId: latest.id })
    ]);
  });

  it('kills an active managed session by label and reports missing labels', async () => {
    fakePlatform.reset();
    const label = `kill-${randomUUID()}`;
    const session = startManagedTerminalWindows([target('kill me')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await session.ready;

    await expect(killManagedTerminalWindows(label, { timeoutMs: 3_000 })).resolves.toEqual({
      status: 'killed',
      label,
      sessionId: session.id
    });
    await expect(session.closed).resolves.toMatchObject({ reason: 'closed' });
    expect(fakePlatform.controllers.find(controller => controller.sessionId === session.id)?.active).toBe(false);
    await expect(killManagedTerminalWindows(label, { timeoutMs: 3_000 })).resolves.toEqual({
      status: 'not-found',
      label
    });
  });

  it('inherits an infinite session grace when kill omits the shutdown override', async () => {
    fakePlatform.reset();
    const label = `inherit-kill-${randomUUID()}`;
    const session = startManagedTerminalWindows([target('infinite grace')], {
      label,
      shutdownDelayMs: null,
      replaceTimeoutMs: null
    });
    await session.ready;
    const model = fakePlatform.controllers.find(controller => controller.sessionId === session.id)!;
    const requestedDelays: Array<number | null | undefined> = [];
    model.onRequestClose = shutdownDelayMs => {
      requestedDelays.push(shutdownDelayMs);
      model.finish();
    };

    await expect(killManagedTerminalWindows(label)).resolves.toMatchObject({
      status: 'killed', label, sessionId: session.id
    });
    expect(requestedDelays[0]).toBeNull();
    await expect(session.closed).resolves.toMatchObject({ reason: 'closed' });
  });

  it('inherits the predecessor grace when replacement omits the shutdown override', async () => {
    fakePlatform.reset();
    const label = `inherit-replace-${randomUUID()}`;
    const predecessor = startManagedTerminalWindows([target('long grace')], {
      label,
      shutdownDelayMs: 20_000,
      replaceTimeoutMs: 25_000
    });
    await predecessor.ready;
    const model = fakePlatform.controllers.find(controller => controller.sessionId === predecessor.id)!;
    const requestedDelays: Array<number | null | undefined> = [];
    model.onRequestClose = shutdownDelayMs => {
      requestedDelays.push(shutdownDelayMs);
      model.finish();
    };

    const replacement = startManagedTerminalWindows([target('replacement')], {
      label,
      replaceTimeoutMs: 4_000
    });
    await replacement.ready;
    expect(requestedDelays[0]).toBe(20_000);
    await expect(predecessor.closed).resolves.toMatchObject({ reason: 'replaced' });
    await replacement.close();
  });

  it('lets a later finite kill supersede and shorten an infinite kill', async () => {
    fakePlatform.reset();
    const label = `shorten-infinite-${randomUUID()}`;
    const session = startManagedTerminalWindows([target('shorten infinite')], {
      label,
      shutdownDelayMs: null,
      replaceTimeoutMs: null
    });
    await session.ready;
    const model = fakePlatform.controllers.find(controller => controller.sessionId === session.id)!;
    const requestedDelays: Array<number | null | undefined> = [];
    model.onRequestClose = shutdownDelayMs => {
      requestedDelays.push(shutdownDelayMs);
      if (shutdownDelayMs === 0) model.finish(true);
    };

    const firstKillResult = killManagedTerminalWindows(label, {
      shutdownDelayMs: null,
      timeoutMs: null
    }).then(
      value => ({ value }),
      error => ({ error })
    );
    await vi.waitFor(() => expect(requestedDelays).toContain(null));

    await expect(killManagedTerminalWindows(label, {
      shutdownDelayMs: 0,
      timeoutMs: 4_000
    })).resolves.toMatchObject({ status: 'killed', label, sessionId: session.id });

    expect(await firstKillResult).toMatchObject({
      error: expect.objectContaining({ message: expect.stringContaining('superseded') })
    });
    expect(requestedDelays).toContain(0);
    await expect(session.closed).resolves.toMatchObject({ forcedTargetIds: [model.id] });
  });

  it('uses a kill request to supersede an older queued launch', async () => {
    fakePlatform.reset();
    const label = `kill-contender-${randomUUID()}`;
    const identity = resolveManagedLabelIdentity(label);
    let releaseLock!: () => void;
    let lockEntered!: () => void;
    const entered = new Promise<void>(resolve => { lockEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseLock = resolve; });
    const blocker = withManagedLabelLocks([identity], 5_000, async () => {
      lockEntered();
      await gate;
    });
    await entered;

    const launch = startManagedTerminalWindows([target('never launched')], {
      label,
      replaceTimeoutMs: 4_000
    });
    const kill = killManagedTerminalWindows(label, { timeoutMs: 4_000 });
    releaseLock();
    await blocker;

    await expect(launch.ready).rejects.toThrow('superseded');
    await expect(kill).resolves.toEqual({ status: 'not-found', label });
    expect(fakePlatform.launch).not.toHaveBeenCalled();
  });

  it('observes natural completion only after every target UUID is stopped', async () => {
    fakePlatform.reset();
    const session = startManagedTerminalWindows([target('same'), target('same')], {
      label: `natural-${randomUUID()}`,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await session.ready;
    const owned = fakePlatform.controllers.filter(controller => controller.sessionId === session.id);
    expect(owned).toHaveLength(2);
    owned[0]!.finish();
    let closed = false;
    void session.closed.then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(closed).toBe(false);
    owned[1]!.finish();
    await expect(session.closed).resolves.toMatchObject({ reason: 'target-exited' });
  });

  it('auto-closes an individually completed target while sibling targets remain active', async () => {
    fakePlatform.reset();
    const session = startManagedTerminalWindows([target('short'), target('long')], {
      label: `per-target-auto-close-${randomUUID()}`,
      autoClose: true,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await session.ready;
    const owned = fakePlatform.controllers.filter(controller => controller.sessionId === session.id);
    owned[0]!.finish();
    const deadline = Date.now() + 1_000;
    while (owned[0]!.closeCalls === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(owned[0]!.closeCalls).toBe(1);
    expect(owned[1]!.active).toBe(true);
    owned[1]!.finish();
    await expect(session.closed).resolves.toMatchObject({ reason: 'target-exited' });
  });

  it('preserves completed terminal UI by default and closes it only when autoClose is enabled', async () => {
    for (const autoClose of [false, true]) {
      fakePlatform.reset();
      const session = startManagedTerminalWindows([target(`auto-close-${String(autoClose)}`)], {
        label: `auto-close-${String(autoClose)}-${randomUUID()}`,
        autoClose,
        shutdownDelayMs: 0,
        closeWaitTimeoutMs: 500,
        replaceTimeoutMs: 3_000
      });
      await session.ready;
      const owned = fakePlatform.controllers.find(controller => controller.sessionId === session.id)!;
      owned.finish();
      const result = await session.closed;
      expect(result).toMatchObject({ reason: 'target-exited' });
      expect(result.uiCloseResults).toEqual([{
        targetId: owned.id,
        outcome: autoClose ? 'closed' : 'preserved'
      }]);
      expect(owned.closeCalls).toBe(autoClose ? 1 : 0);
      expect(owned.disposeCalls).toBe(1);
    }
  });

  it('allows same-label replacement after the predecessor publishes authoritative stopped evidence', async () => {
    fakePlatform.reset();
    const label = `natural-handoff-${randomUUID()}`;
    const first = startManagedTerminalWindows([target('duplicate')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await first.ready;
    fakePlatform.controllers.find(controller => controller.sessionId === first.id)!.finish();

    const replacement = startManagedTerminalWindows([target('duplicate')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await replacement.ready;
    await expect(first.closed).resolves.toMatchObject({ reason: expect.stringMatching(/target-exited|replaced/) });
    expect(fakePlatform.overlapDetected()).toBe(false);
    expect(fakePlatform.controllers.filter(controller => controller.active)).toHaveLength(1);
    expect(fakePlatform.controllers.find(controller => controller.active)?.sessionId).toBe(replacement.id);
    await replacement.close();
  });

  it('makes the newest of three queued same-label contenders the only launcher', async () => {
    fakePlatform.reset();
    const label = `contenders-${randomUUID()}`;
    const identity = resolveManagedLabelIdentity(label);
    let releaseLock!: () => void;
    let lockEntered!: () => void;
    const entered = new Promise<void>(resolve => { lockEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseLock = resolve; });
    const blocker = withManagedLabelLocks([identity], 5_000, async () => {
      lockEntered();
      await gate;
    });
    await entered;

    const older = startManagedTerminalWindows([target('same')], { label, replaceTimeoutMs: 4_000 });
    const middle = startManagedTerminalWindows([target('same')], { label, replaceTimeoutMs: 4_000 });
    const latest = startManagedTerminalWindows([target('same')], { label, replaceTimeoutMs: 4_000 });
    releaseLock();
    await blocker;

    await expect(older.ready).rejects.toThrow('superseded');
    await expect(middle.ready).rejects.toThrow('superseded');
    await latest.ready;
    expect(fakePlatform.controllers.filter(controller => controller.active)).toHaveLength(1);
    expect(fakePlatform.controllers[0]?.sessionId).toBe(latest.id);
    expect(fakePlatform.overlapDetected()).toBe(false);
    await latest.close();
  });

  it('rolls back a contender superseded while target readiness is awaited', async () => {
    fakePlatform.reset();
    const label = `readiness-contender-${randomUUID()}`;
    let latest: ReturnType<typeof startManagedTerminalWindows> | undefined;
    fakePlatform.setAfterLaunch(() => {
      fakePlatform.setAfterLaunch(undefined);
      latest = startManagedTerminalWindows([target('same')], {
        label,
        shutdownDelayMs: 0,
        closeWaitTimeoutMs: 500,
        replaceTimeoutMs: 3_000
      });
    });

    const older = startManagedTerminalWindows([target('same')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });

    await expect(older.ready).rejects.toThrow('superseded');
    expect(latest).toBeDefined();
    await latest!.ready;
    await expect(older.closed).resolves.toMatchObject({ reason: 'launch-failed' });
    expect(fakePlatform.controllers.filter(controller => controller.active)).toHaveLength(1);
    expect(fakePlatform.controllers.find(controller => controller.active)?.sessionId).toBe(latest!.id);
    expect(fakePlatform.overlapDetected()).toBe(false);
    await latest!.close();
  });

  it('rolls back every earlier target when a later target launch fails', async () => {
    fakePlatform.reset();
    let launchCount = 0;
    fakePlatform.setAfterLaunch((_model, controller) => {
      launchCount += 1;
      if (launchCount === 2) {
        throw new TerminalControllerLaunchError(
          'Second target launch failed after controller creation.',
          controller as unknown as TerminalProcessController,
          new Error('mock second-target failure')
        );
      }
    });

    const session = startManagedTerminalWindows([target('first'), target('second')], {
      label: `partial-rollback-${randomUUID()}`,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 500,
      replaceTimeoutMs: 3_000
    });
    await expect(session.ready).rejects.toThrow('Second target launch failed');
    await expect(session.closed).resolves.toMatchObject({ reason: 'launch-failed' });
    expect(fakePlatform.controllers).toHaveLength(2);
    expect(fakePlatform.controllers.some(controller => controller.active)).toBe(false);
    fakePlatform.setAfterLaunch(undefined);
  });

  it('rolls back live targets when lock release fails after publication', async () => {
    fakePlatform.reset();
    const label = `release-failure-${randomUUID()}`;
    const identity = resolveManagedLabelIdentity(label);
    const lockPath = join(managedTerminalRuntimeDirectory(), 'locks', `${identity.key}.lock`);
    fakePlatform.setAfterLaunch(() => {
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
        version: 2,
        lockId: randomUUID(),
        pid: process.pid,
        createdAt: new Date().toISOString()
      }), { mode: 0o600 });
    });

    const session = startManagedTerminalWindows([target('rollback')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 200,
      replaceTimeoutMs: 500
    });
    await expect(session.ready).rejects.toThrow('release managed terminal label locks');
    await expect(session.closed).resolves.toMatchObject({ reason: 'launch-failed' });
    expect(fakePlatform.controllers).toHaveLength(1);
    expect(fakePlatform.controllers[0]!.active).toBe(false);
    fakePlatform.setAfterLaunch(undefined);
    rmSync(lockPath, { recursive: true, force: true });
  });

  it('settles ready rejection even when rollback marker inspection fails', async () => {
    fakePlatform.reset();
    const label = `marker-failure-${randomUUID()}`;
    const identity = resolveManagedLabelIdentity(label);
    const lockPath = join(managedTerminalRuntimeDirectory(), 'locks', `${identity.key}.lock`);
    fakePlatform.setAfterLaunch(() => {
      const controller = fakePlatform.controllers.at(-1)!;
      controller.onRequestClose = () => controller.corruptStoppedMarker();
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
        version: 2,
        lockId: randomUUID(),
        pid: process.pid,
        createdAt: new Date().toISOString()
      }), { mode: 0o600 });
    });

    const session = startManagedTerminalWindows([target('rollback')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 75,
      replaceTimeoutMs: 500
    });
    await expect(session.ready).rejects.toThrow(/release|rollback/i);

    const controller = fakePlatform.controllers.at(-1)!;
    controller.onRequestClose = undefined;
    controller.finish();
    fakePlatform.setAfterLaunch(undefined);
    rmSync(lockPath, { recursive: true, force: true });
    await expect(session.close()).resolves.toMatchObject({ reason: 'closed' });
  });

  it('requests shutdown from every target even when one request throws', async () => {
    fakePlatform.reset();
    const session = startManagedTerminalWindows([target('one'), target('two')], {
      label: `close-errors-${randomUUID()}`,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 75,
      replaceTimeoutMs: 1_000
    });
    await session.ready;
    const owned = fakePlatform.controllers.filter(controller => controller.sessionId === session.id);
    owned[0]!.onRequestClose = () => {
      throw new Error('first close failed');
    };

    await expect(session.close()).rejects.toThrow('could not confirm every owned process tree stopped');
    expect(owned[0]!.active).toBe(true);
    expect(owned[1]!.active).toBe(false);
    owned[0]!.onRequestClose = undefined;
    owned[0]!.finish();
    await expect(session.close()).resolves.toMatchObject({ reason: 'closed' });
  });

  it('fails closed when a captured predecessor record disappears without termination evidence', async () => {
    fakePlatform.reset();
    const label = `ambiguous-${randomUUID()}`;
    const first = startManagedTerminalWindows([target('unchanged')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 75,
      replaceTimeoutMs: 300
    });
    await first.ready;
    const predecessor = fakePlatform.controllers.find(controller => controller.sessionId === first.id)!;
    predecessor.onRequestClose = () => {
      removeManagedSessionRecordIfOwned(resolveManagedLabelIdentity(label), first.id);
    };

    const replacement = startManagedTerminalWindows([target('same or different title is irrelevant')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 75,
      replaceTimeoutMs: 300
    });
    await expect(replacement.ready).rejects.toThrow(/Refusing|confirm|acknowledge/i);
    await expect(replacement.closed).resolves.toMatchObject({ reason: 'launch-failed' });
    expect(predecessor.active).toBe(true);
    expect(fakePlatform.launch).toHaveBeenCalledTimes(1);

    predecessor.onRequestClose = undefined;
    await first.close();
  });

  it('auto-recovers a stale predecessor whose supervisor is provably dead instead of refusing', async () => {
    fakePlatform.reset();
    const label = `abandoned-${randomUUID()}`;
    const identity = resolveManagedLabelIdentity(label);

    // Simulate a supervisor that died abruptly (e.g. its Windows console was
    // closed or the process tree was force-killed) and left a registry record
    // with no termination markers: a dead diagnostic PID and a control
    // endpoint nothing is listening on.
    const deadSupervisor = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise<void>(resolve => deadSupervisor.once('exit', () => resolve()));
    expect(deadSupervisor.pid).toBeTypeOf('number');
    const stale = createManagedSessionRecord({
      identity,
      targetIds: [randomUUID()],
      diagnosticPid: deadSupervisor.pid
    });
    writeManagedSessionRecord(identity, stale);
    expect(readManagedSessionRecord(identity)?.sessionId).toBe(stale.sessionId);

    const replacement = startManagedTerminalWindows([target('recovered')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 75,
      replaceTimeoutMs: 400
    });
    await replacement.ready;

    // The stale record was reclaimed and the replacement owns the label now.
    expect(readManagedSessionRecord(identity)?.sessionId).toBe(replacement.id);
    expect(fakePlatform.launch).toHaveBeenCalledTimes(1);
    expect(fakePlatform.controllers.filter(controller => controller.active)).toHaveLength(1);
    expect(fakePlatform.controllers.find(controller => controller.active)?.sessionId).toBe(replacement.id);

    await replacement.close();
  });

  it('still refuses a predecessor whose supervisor PID is alive but its endpoint is gone', async () => {
    fakePlatform.reset();
    const label = `live-supervisor-${randomUUID()}`;
    const identity = resolveManagedLabelIdentity(label);

    // A record whose control endpoint is gone but whose supervisor PID (this
    // process) is still alive. This is the suspicious case the fail-closed
    // guarantee protects: the supervisor might be shutting down or temporarily
    // unreachable rather than dead, so auto-recovery must NOT reclaim it.
    const stale = createManagedSessionRecord({
      identity,
      targetIds: [randomUUID()],
      diagnosticPid: process.pid
    });
    writeManagedSessionRecord(identity, stale);

    const replacement = startManagedTerminalWindows([target('refused')], {
      label,
      shutdownDelayMs: 0,
      closeWaitTimeoutMs: 75,
      replaceTimeoutMs: 400
    });
    await expect(replacement.ready).rejects.toThrow(/Could not authenticate|Refusing/i);
    await expect(replacement.closed).resolves.toMatchObject({ reason: 'launch-failed' });

    // The stale record is retained and nothing was launched over a maybe-live supervisor.
    expect(readManagedSessionRecord(identity)?.sessionId).toBe(stale.sessionId);
    expect(fakePlatform.launch).not.toHaveBeenCalled();

    removeManagedSessionRecordIfOwned(identity, stale.sessionId);
  });
});
