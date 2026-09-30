import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TerminalUiCloseOutcome } from '../types.js';
import {
  ensurePrivateWindowsDirectory,
  ensurePrivateWindowsDirectoryTree,
  privateWindowsDirectoryIdentity,
  revalidatePrivateWindowsDirectory
} from './windows-security.js';

const DEFAULT_READY_TIMEOUT_MS = 6000;
const DEFAULT_STOP_TIMEOUT_MS = 6000;

export interface TerminalControlPaths {
  id: string;
  sessionId: string;
  directory: string;
  targetTokenPath: string;
  shutdownRequestPath: string;
  readyPath: string;
  stoppingPath: string;
  stoppedPath: string;
  failedPath: string;
  forcedPath: string;
  gracefulShutdownMs: number | null;
  ownsDirectory: boolean;
  windowsDirectoryIdentity?: string;
}

export interface TerminalControllerOptions {
  /** Manager-provided target UUID. A fresh UUID is generated when omitted. */
  id?: string;
  /** Manager-provided session UUID. A fresh UUID is generated when omitted. */
  sessionId?: string;
  /** Existing secure session/targets directory. It is never recursively removed by the controller. */
  controlDirectory?: string;
  stateDirectory?: string;
  targetTokenPath?: string;
  shutdownRequestPath?: string;
  readyPath?: string;
  stoppingPath?: string;
  stoppedPath?: string;
  failedPath?: string;
  forcedPath?: string;
  gracefulShutdownMs?: number | null;
}

export interface TerminalProcessController {
  readonly id: string;
  readonly readyPath: string;
  readonly stoppingPath: string;
  readonly stoppedPath: string;
  readonly failedPath: string;
  readonly forcedPath: string;
  requestClose(shutdownDelayMs?: number | null): void;
  waitUntilReady(timeoutMs?: number): boolean;
  waitUntilStopped(timeoutMs?: number): boolean;
  wasForced(): boolean;
  /** Non-authoritative platform launch diagnostic, when available. */
  launchDiagnostic?(): string | null;
  /** UI lifecycle is separate from process-tree termination evidence. */
  terminalUiOutcome?(autoClose: boolean): TerminalUiCloseOutcome;
  close(timeoutMs?: number): boolean;
  dispose(): void;
}

export class TerminalControllerLaunchError extends Error {
  constructor(
    message: string,
    readonly controller: TerminalProcessController,
    cause: unknown
  ) {
    super(message, { cause });
    this.name = 'TerminalControllerLaunchError';
  }
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export function waitForTerminalMarker(path: string, timeoutMs: number): boolean {
  if (existsSync(path)) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    sleepSync(Math.min(50, Math.max(1, deadline - Date.now())));
    if (existsSync(path)) return true;
  }
  return existsSync(path);
}

function waitForAnyTerminalMarker(paths: string[], timeoutMs: number): string | null {
  const existing = paths.find(path => existsSync(path));
  if (existing) return existing;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    sleepSync(Math.min(50, Math.max(1, deadline - Date.now())));
    const found = paths.find(path => existsSync(path));
    if (found) return found;
  }
  return paths.find(path => existsSync(path)) ?? null;
}

export function writeTerminalMarker(path: string, value = ''): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, value, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporaryPath, path);
}

export type TerminalMarkerState = 'ready' | 'stopping' | 'stopped' | 'failed';

export function terminalMarkerJson(paths: TerminalControlPaths, state: TerminalMarkerState): string {
  return `${JSON.stringify({
    version: 2,
    sessionId: paths.sessionId,
    targetId: paths.id,
    state,
    updatedAt: new Date().toISOString()
  })}\n`;
}

export function forcedTerminalMarkerJson(paths: TerminalControlPaths): string {
  return `${JSON.stringify({
    version: 2,
    sessionId: paths.sessionId,
    targetId: paths.id,
    state: 'forced',
    updatedAt: new Date().toISOString()
  })}\n`;
}

export function writeTerminalStateMarker(paths: TerminalControlPaths, state: TerminalMarkerState): void {
  const path = state === 'ready'
    ? paths.readyPath
    : state === 'stopped'
      ? paths.stoppedPath
      : state === 'failed'
        ? paths.failedPath
        : paths.stoppingPath;
  writeTerminalMarker(path, terminalMarkerJson(paths, state));
}

function validateControllerId(value: string, description: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error(`Invalid terminal controller ${description}: ${value}`);
  }
  return value.toLowerCase();
}

function defaultTerminalControlRoot(): string {
  if (process.platform !== 'win32') return tmpdir();
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    throw new Error('Cannot create private Windows terminal state because LOCALAPPDATA is unavailable.');
  }
  return join(localAppData, 'TermHelm', 'plain');
}

export function createTerminalControlPaths(options: TerminalControllerOptions = {}): TerminalControlPaths {
  const id = validateControllerId(options.id ?? randomUUID(), 'target ID');
  const sessionId = validateControllerId(options.sessionId ?? randomUUID(), 'session ID');
  const root = options.stateDirectory ?? defaultTerminalControlRoot();
  const ownsDirectory = options.controlDirectory === undefined;
  const directory = options.controlDirectory ?? join(root, `termhelm-target-${id}`);
  if (process.platform === 'win32') {
    if (ownsDirectory) {
      // Plain launch: create and ACL-validate the protected root and the
      // per-target control directory in a single PowerShell process. The
      // previous per-directory spawn path cost up to ~4s of synchronous
      // PowerShell startup before the controller could even be spawned.
      ensurePrivateWindowsDirectoryTree(
        [{ path: root, mode: 'protected' }, { path: directory, mode: 'protected' }],
        { protectedRoot: true, description: 'the plain terminal control directory' }
      );
    } else {
      // Managed launch: the manager already created and ACL-validated this
      // inherited control directory (ensureManagedSessionDirectory) moments
      // ago with no async gap. Re-running a cold powershell.exe spawn per
      // target here serialized multi-target launches past the replacement
      // deadline. Trust the manager's validation and capture the filesystem
      // identity (which also verifies it is a real directory, not a symlink)
      // with a cheap node-only check instead.
      privateWindowsDirectoryIdentity(directory);
    }
  } else {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(directory, { recursive: !ownsDirectory, mode: 0o700 });
  }
  const markerName = (state: string) => ownsDirectory ? state : `${id}.${state}.json`;
  const windowsDirectoryIdentity = process.platform === 'win32'
    ? privateWindowsDirectoryIdentity(directory)
    : undefined;
  const paths: TerminalControlPaths = {
    id,
    sessionId,
    directory,
    targetTokenPath: options.targetTokenPath ?? join(directory, ownsDirectory ? 'alive' : `${id}.alive`),
    shutdownRequestPath: options.shutdownRequestPath ?? join(directory, ownsDirectory ? 'shutdown-delay' : `${id}.shutdown-delay`),
    readyPath: options.readyPath ?? join(directory, markerName('ready')),
    stoppingPath: options.stoppingPath ?? join(directory, markerName('stopping')),
    stoppedPath: options.stoppedPath ?? join(directory, markerName('stopped')),
    failedPath: options.failedPath ?? join(directory, markerName('failed')),
    forcedPath: options.forcedPath ?? join(directory, markerName('forced')),
    gracefulShutdownMs: options.gracefulShutdownMs === null
      ? null
      : Math.max(0, options.gracefulShutdownMs ?? 2000),
    ownsDirectory,
    windowsDirectoryIdentity
  };
  writeTerminalMarker(paths.targetTokenPath, `${process.pid}\n`);
  if (windowsDirectoryIdentity !== undefined) {
    // Cheap node-only identity recheck after the token write (no PowerShell
    // spawn). The ACL was validated by ensurePrivateWindowsDirectoryTree
    // (plain) or by the manager (managed) immediately above with no async
    // gap; this only needs to catch a path replacement between then and now.
    if (privateWindowsDirectoryIdentity(directory) !== windowsDirectoryIdentity) {
      throw new Error(`Private Windows directory identity changed: ${directory}`);
    }
  }
  return paths;
}

export function abandonTerminalControl(paths: TerminalControlPaths): void {
  if (paths.ownsDirectory) rmSync(paths.directory, { recursive: true, force: true });
  else rmSync(paths.targetTokenPath, { force: true });
}

export class MarkerTerminalProcessController implements TerminalProcessController {
  readonly id: string;
  readonly readyPath: string;
  readonly stoppingPath: string;
  readonly stoppedPath: string;
  readonly failedPath: string;
  readonly forcedPath: string;
  protected readonly control: TerminalControlPaths;

  constructor(control: TerminalControlPaths) {
    this.control = control;
    this.id = control.id;
    this.readyPath = control.readyPath;
    this.stoppingPath = control.stoppingPath;
    this.stoppedPath = control.stoppedPath;
    this.failedPath = control.failedPath;
    this.forcedPath = control.forcedPath;
  }

  requestClose(shutdownDelayMs: number | null = this.control.gracefulShutdownMs): void {
    const requestedForceAt = shutdownDelayMs === null ? null : Date.now() + shutdownDelayMs;
    let forceAt = requestedForceAt;
    try {
      const existing = JSON.parse(readFileSync(this.control.shutdownRequestPath, 'utf8')) as { forceAt?: unknown };
      if (existing.forceAt === null) {
        forceAt = requestedForceAt;
      } else if (typeof existing.forceAt === 'number' && Number.isSafeInteger(existing.forceAt)) {
        forceAt = requestedForceAt === null ? existing.forceAt : Math.min(existing.forceAt, requestedForceAt);
      }
    } catch {
      // A missing request is expected on the first close. Invalid content is
      // replaced inside the private controller directory.
    }
    writeTerminalMarker(
      this.control.shutdownRequestPath,
      `${JSON.stringify({ version: 1, forceAt })}\n`
    );
    rmSync(this.control.targetTokenPath, { force: true });
  }

  waitUntilReady(timeoutMs = DEFAULT_READY_TIMEOUT_MS): boolean {
    return waitForAnyTerminalMarker([this.readyPath, this.failedPath], timeoutMs) === this.readyPath;
  }

  waitUntilStopped(timeoutMs = DEFAULT_STOP_TIMEOUT_MS): boolean {
    return waitForAnyTerminalMarker([this.stoppedPath, this.failedPath], timeoutMs) !== null;
  }

  wasForced(): boolean {
    return existsSync(this.forcedPath);
  }

  terminalUiOutcome(autoClose: boolean): TerminalUiCloseOutcome {
    return autoClose ? 'unsupported' : 'preserved';
  }

  close(timeoutMs = DEFAULT_STOP_TIMEOUT_MS): boolean {
    this.requestClose();
    return this.waitUntilStopped(timeoutMs);
  }

  dispose(): void {
    if (!existsSync(this.stoppedPath) && !existsSync(this.failedPath)) {
      throw new Error(`Cannot dispose terminal controller ${this.id} before it has stopped.`);
    }
    if (this.control.ownsDirectory) abandonTerminalControl(this.control);
    else rmSync(this.control.targetTokenPath, { force: true });
  }
}
