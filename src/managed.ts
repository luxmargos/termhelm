import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  validateManagedTerminalLabel,
  validateManagedTerminalLaunchOptions,
  validateTerminalTarget
} from './config.js';
import {
  openManagedControlServer,
  probeManagedControlEndpoint,
  requestManagedSessionStop,
  type ManagedControlServer
} from './control.js';
import {
  assertManagedLaunchIntentIsLatest,
  createManagedLaunchGeneration,
  createManagedSessionRecord,
  ensureManagedSessionDirectory,
  ensureManagedTerminalRuntimeDirectory,
  inspectLegacySupervisorRecord,
  managedTargetMarkerPath,
  readManagedLaunchIntents,
  readManagedSessionRecord,
  readManagedTargetMarker,
  reclaimManagedLabelLockIfDead,
  removeInactiveLegacySupervisorRecord,
  removeManagedLaunchIntent,
  removeManagedSessionDirectory,
  removeManagedSessionRecordIfOwned,
  removeSupersededManagedLaunchIntents,
  registerManagedLaunchIntent,
  resolveManagedLabelIdentity,
  withManagedLabelLocks,
  writeManagedSessionRecord,
  writeManagedTargetMarker,
  type ManagedLabelIdentity,
  type ManagedLaunchIntentV2,
  type ManagedSessionRecordV2,
  type ManagedTargetState
} from './manager.js';
import {
  launchLinuxTerminalController,
  LINUX_TERMINAL_REQUIREMENT,
  resolveLinuxLauncher
} from './platforms/linux.js';
import { launchMacTerminalController } from './platforms/macos.js';
import {
  launchWindowsTerminalController,
  resolveWindowsControllerBackend,
  type WindowsControllerBackend
} from './platforms/windows.js';
import type {
  TerminalControllerOptions,
  TerminalProcessController
} from './platforms/controller.js';
import { TerminalControllerLaunchError } from './platforms/controller.js';
import type {
  InternalTerminalLaunchOptions,
  LinuxLauncher,
  ManagedTerminalCloseReason,
  ManagedTerminalCloseResult,
  ManagedTerminalKillOptions,
  ManagedTerminalKillResult,
  ManagedTerminalLaunchOptions,
  ManagedTerminalResetOptions,
  ManagedTerminalResetResult,
  ManagedTerminalSession,
  ResolvedTerminalTarget,
  TerminalTarget,
  TerminalUiCloseOutcome,
  TerminalUiCloseResult
} from './types.js';

export const DEFAULT_MANAGED_SHUTDOWN_DELAY_MS = 5_000;
export const DEFAULT_MANAGED_CLOSE_WAIT_TIMEOUT_MS = 6_000;
export const DEFAULT_MANAGED_STOP_EXTRA_TIMEOUT_MS = 3_000;
export const DEFAULT_MANAGED_REPLACEMENT_HEADROOM_MS = 10_000;

const MARKER_POLL_INTERVAL_MS = 50;

function timeoutToMilliseconds(value: number | null): number {
  return value === null ? Number.POSITIVE_INFINITY : value;
}

function derivedOperationTimeout(
  shutdownDelayMs: number | null,
  closeWaitTimeoutMs: number,
  headroomMs = DEFAULT_MANAGED_STOP_EXTRA_TIMEOUT_MS
): number {
  return shutdownDelayMs === null
    ? Number.POSITIVE_INFINITY
    : shutdownDelayMs + closeWaitTimeoutMs + headroomMs;
}

function shorterShutdownDelay(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}

type ManagedSessionState = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface TargetOwnership {
  readonly id: string;
  readonly target: ResolvedTerminalTarget;
  readonly controllerOptions: TerminalControllerOptions;
  controller?: TerminalProcessController;
  neverLaunched: boolean;
  uiOutcome?: TerminalUiCloseOutcome;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, milliseconds)));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function remainingTime(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function targetTokenPath(sessionDirectory: string, targetId: string): string {
  return join(sessionDirectory, 'targets', `${targetId}.alive`);
}

function supervisorTokenPath(sessionDirectory: string): string {
  return join(sessionDirectory, 'supervisor.alive');
}

function migrationError(identity: ManagedLabelIdentity, reason: 'active' | 'ambiguous'): Error {
  return new Error(
    `Legacy termhelm 0.1.x state for label ${JSON.stringify(identity.label)} is ${reason}. ` +
    'Stop the 0.1.x supervisor manually and remove its legacy record before retrying. ' +
    'termhelm 0.2.0 will not signal or kill a process through a legacy PID.'
  );
}

interface ManagedPlatformBackend {
  linuxLauncher: LinuxLauncher | null;
  windowsController: WindowsControllerBackend | null;
}

function preflightManagedBackend(): ManagedPlatformBackend {
  if (process.platform === 'win32') {
    const windowsController = resolveWindowsControllerBackend();
    if (!windowsController) {
      throw new Error(
        'The bundled Windows PowerShell controller did not pass its ownership self-test with an available host. ' +
        'Refusing to launch without safe process-tree ownership.'
      );
    }
    return { linuxLauncher: null, windowsController };
  }
  if (process.platform === 'linux') {
    const launcher = resolveLinuxLauncher();
    if (!launcher) throw new Error(LINUX_TERMINAL_REQUIREMENT);
    return { linuxLauncher: launcher, windowsController: null };
  }
  if (process.platform !== 'darwin') {
    throw new Error(`Unsupported platform: ${process.platform}`);
  }
  return { linuxLauncher: null, windowsController: null };
}

function launchController(
  target: ResolvedTerminalTarget,
  launchOptions: InternalTerminalLaunchOptions,
  controllerOptions: TerminalControllerOptions,
  backend: ManagedPlatformBackend
): TerminalProcessController {
  if (process.platform === 'darwin') {
    return launchMacTerminalController(target, launchOptions, controllerOptions);
  }
  if (process.platform === 'win32') {
    return launchWindowsTerminalController(target, launchOptions, controllerOptions, backend.windowsController);
  }
  if (process.platform === 'linux' && backend.linuxLauncher) {
    return launchLinuxTerminalController(target, backend.linuxLauncher, launchOptions, controllerOptions);
  }
  throw new Error(`Unsupported platform: ${process.platform}`);
}

function markerExists(
  record: ManagedSessionRecordV2,
  targetId: string,
  state: ManagedTargetState
): boolean {
  return readManagedTargetMarker(record.sessionId, targetId, state) !== null;
}

function targetTerminationConfirmed(record: ManagedSessionRecordV2, targetId: string): boolean {
  return markerExists(record, targetId, 'stopped') || markerExists(record, targetId, 'failed');
}

function sessionTerminationConfirmed(record: ManagedSessionRecordV2): boolean {
  return record.targets.every(target => targetTerminationConfirmed(record, target.id));
}

function terminationBlockerDetails(record: ManagedSessionRecordV2): string {
  const details: string[] = [];
  for (const target of record.targets) {
    const path = `${managedTargetMarkerPath(record.sessionId, target.id, 'stopped')}.termination-blocked.json`;
    if (!existsSync(path)) continue;
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as {
        inspectionFailed?: unknown;
        processes?: unknown;
      };
      if (typeof value.inspectionFailed !== 'boolean' || !Array.isArray(value.processes)) {
        throw new Error('invalid process list');
      }
      const processes = value.processes.slice(0, 20).map(process => {
        if (
          typeof process !== 'object' || process === null ||
          !Number.isSafeInteger((process as { pid?: unknown }).pid) ||
          !Number.isSafeInteger((process as { processGroupId?: unknown }).processGroupId) ||
          typeof (process as { command?: unknown }).command !== 'string'
        ) throw new Error('invalid process entry');
        const entry = process as { pid: number; processGroupId: number; command: string };
        return `pid ${entry.pid} (pgid ${entry.processGroupId}, ${entry.command})`;
      });
      details.push(
        value.inspectionFailed === true
          ? `target ${target.id} could not verify escaped descendants`
          : `target ${target.id} still has ${processes.join(', ')}`
      );
    } catch {
      details.push(`target ${target.id} has an unreadable termination-blocked diagnostic`);
    }
  }
  return details.length === 0 ? '' : ` Termination blockers: ${details.join('; ')}.`;
}

function recordsMatch(left: ManagedSessionRecordV2, right: ManagedSessionRecordV2): boolean {
  return left.version === right.version
    && left.registryKey === right.registryKey
    && left.sessionId === right.sessionId
    && left.label === right.label
    && JSON.stringify(left.scope) === JSON.stringify(right.scope)
    && left.controlEndpoint === right.controlEndpoint
    && left.authenticationToken === right.authenticationToken
    && left.generation === right.generation
    && left.createdAt === right.createdAt
    && left.diagnosticPid === right.diagnosticPid
    && left.targets.length === right.targets.length
    && left.targets.every((target, index) => {
      const other = right.targets[index];
      return other !== undefined
        && target.version === other.version
        && target.id === other.id
        && target.createdAt === other.createdAt;
    });
}

async function waitForSessionTermination(
  identity: ManagedLabelIdentity,
  record: ManagedSessionRecordV2,
  deadline: number,
  contenderGeneration: string
): Promise<boolean> {
  while (true) {
    if (sessionTerminationConfirmed(record)) return true;
    if (readManagedLaunchIntents(identity).some(
      intent => BigInt(intent.generation) > BigInt(contenderGeneration)
    )) {
      throw new Error(
        `Managed terminal operation for label ${JSON.stringify(identity.label)} was superseded by a newer request.`
      );
    }
    const currentRecord = readManagedSessionRecord(identity);
    if (currentRecord !== null && !recordsMatch(currentRecord, record)) {
      throw new Error(
        `Managed terminal registry ownership changed unexpectedly for label ${JSON.stringify(identity.label)}.`
      );
    }
    const remaining = remainingTime(deadline);
    if (remaining === 0) return false;
    await delay(Math.min(MARKER_POLL_INTERVAL_MS, remaining));
  }
}

const ABANDONED_PREDECESSOR_PROBE_TIMEOUT_MS = 1_000;

/**
 * Determines whether a predecessor managed session is provably abandoned: its
 * control endpoint no longer accepts connections (no supervisor is serving it)
 * and its recorded diagnostic supervisor PID is dead. This is the same
 * fail-closed precondition `termhelm reset` uses, applied to the replacement
 * path so a launch or kill can recover a session whose supervisor died without
 * leaving termination markers.
 *
 * On macOS, closing the terminal window delivers SIGHUP and the supervisor
 * shuts down gracefully, so a record rarely survives. On Windows, closing the
 * console window raises CTRL_CLOSE_EVENT, which Node.js does not deliver as a
 * catchable signal, and a force-kill (TerminateProcess) fires no handlers at
 * all on any platform. In both abrupt-death cases the registry record can be
 * left behind with no `stopped`/`failed` markers. Rather than refuse every
 * future launch for that label, the replacement confirms the predecessor is
 * provably gone before reclaiming its state.
 *
 * Returns `false` while the supervisor might still be alive (endpoint alive, or
 * PID alive) so the caller keeps the fail-closed refusal for live-but-
 * unreachable supervisors. PID liveness is a recovery heuristic, not an
 * ownership authority; PID reuse is the same accepted risk as `reset`.
 */
async function predecessorSessionIsAbandoned(record: ManagedSessionRecordV2): Promise<boolean> {
  if (terminationBlockerDetails(record) !== '') return false;
  // A live supervisor serving its control endpoint is not abandoned.
  if (await probeManagedControlEndpoint(record.controlEndpoint, ABANDONED_PREDECESSOR_PROBE_TIMEOUT_MS)) {
    return false;
  }
  // An unreachable endpoint with a live supervisor PID is suspicious (the
  // supervisor may be shutting down or the endpoint may be temporarily gone);
  // stay fail-closed and let the caller refuse.
  if (typeof record.diagnosticPid === 'number' && record.diagnosticPid > 0) {
    try {
      process.kill(record.diagnosticPid, 0);
      return false;
    } catch {
      // Supervisor PID is dead: provably abandoned.
    }
  }
  return true;
}

/**
 * Removes a provably-abandoned session's registry record and session
 * directory. The caller must already hold the label lock (it is invoked from
 * inside the replacement/kill `withManagedLabelLocks` callback), so this mirrors
 * only the post-lock cleanup that `termhelm reset` performs. Launch intents are
 * intentionally left untouched: the replacement path has already registered its
 * own intent and removed superseded predecessor intents via
 * `removeSupersededManagedLaunchIntents`, so removing intents here would drop
 * the replacement's own authoritative intent. Re-reads the record under that
 * lock and refuses if ownership changed, so a concurrent reset/launch cannot
 * collide.
 */
function reclaimAbandonedSessionState(identity: ManagedLabelIdentity, record: ManagedSessionRecordV2): void {
  const currentRecord = readManagedSessionRecord(identity);
  if (currentRecord === null) return;
  if (!recordsMatch(currentRecord, record)) {
    throw new Error(
      `Managed terminal registry ownership changed unexpectedly for label ${JSON.stringify(identity.label)}.`
    );
  }
  removeManagedSessionDirectory(record.sessionId);
  if (!removeManagedSessionRecordIfOwned(identity, record.sessionId)) {
    throw new Error(
      `Could not remove the abandoned managed terminal record for label ${JSON.stringify(identity.label)} safely.`
    );
  }
}

async function stopExistingSession(
  identity: ManagedLabelIdentity,
  deadline: number,
  contenderGeneration: string,
  reason: ManagedTerminalCloseReason,
  action: string,
  shutdownDelayMs: number | null | undefined
): Promise<ManagedSessionRecordV2 | null> {
  const legacy = inspectLegacySupervisorRecord(identity.label);
  if (legacy.status === 'migration-required') throw migrationError(identity, legacy.reason);
  if (legacy.status === 'inactive' && !removeInactiveLegacySupervisorRecord(identity.label)) {
    throw new Error(
      `Legacy termhelm 0.1.x state for label ${JSON.stringify(identity.label)} changed while being inspected. ` +
      `Refusing to ${action} because ownership is uncertain.`
    );
  }

  const record = readManagedSessionRecord(identity);
  if (record === null) return null;
  const generationDifference = BigInt(record.generation) - BigInt(contenderGeneration);
  if (generationDifference > 0n) {
    throw new Error(
      `Managed terminal operation for label ${JSON.stringify(identity.label)} was superseded by a newer recorded generation.`
    );
  }
  if (generationDifference === 0n) {
    throw new Error(
      `Managed terminal generation ownership is ambiguous for label ${JSON.stringify(identity.label)}.`
    );
  }

  const remaining = remainingTime(deadline);
  if (remaining === 0) {
    throw new Error(
      `Timed out before the managed process tree for label ${JSON.stringify(identity.label)} could be stopped.`
    );
  }
  try {
    // Even when recovery markers already prove termination, give a live owner
    // a short authenticated handoff opportunity so it can settle `closed`.
    await requestManagedSessionStop({
      endpoint: record.controlEndpoint,
      authenticationToken: record.authenticationToken,
      requestId: randomUUID(),
      reason,
      ...(shutdownDelayMs === undefined ? {} : { shutdownDelayMs }),
      // Bound the acknowledgement wait so an infinite shutdown can release
      // the label lock when a newer request arrives with a finite deadline.
      // The authenticated server continues the stop after this client closes.
      timeoutMs: Math.min(1_000, remaining)
    });
  } catch (error) {
    // If the predecessor's control endpoint is unreachable, decide quickly
    // whether the session is provably abandoned. A dead supervisor (endpoint
    // gone + diagnostic PID dead) left the record behind without termination
    // markers when it died abruptly — e.g. its Windows console was closed
    // (CTRL_CLOSE_EVENT is not a catchable Node signal), the process tree was
    // force-killed, or the host rebooted. Reclaim immediately so the
    // replacement keeps its full deadline for launching, instead of waiting
    // the whole deadline for markers a dead supervisor can never publish. This
    // is the same fail-closed precondition `termhelm reset` uses; PID liveness
    // is a recovery heuristic with the same accepted PID-reuse risk as reset.
    if (await predecessorSessionIsAbandoned(record)) {
      reclaimAbandonedSessionState(identity, record);
      return record;
    }
    // The supervisor may still be alive (endpoint alive, or PID alive but the
    // endpoint is temporarily gone). Wait for authoritative termination
    // markers from its controllers, and keep the fail-closed refusal if they
    // never arrive — never launch over a predecessor that might still run.
    const confirmed = await waitForSessionTermination(identity, record, deadline, contenderGeneration);
    if (!confirmed) {
      throw new Error(
        `Could not authenticate and confirm shutdown of the managed process tree for label ` +
        `${JSON.stringify(identity.label)}. Refusing to ${action}. ${errorMessage(error)}` +
        terminationBlockerDetails(record) +
        ` The predecessor supervisor may still be running; use 'termhelm kill --label ${identity.label}'` +
        ` to stop it, or 'termhelm reset --label ${identity.label} --force' only if you are certain it is dead.`,
        { cause: error }
      );
    }
  }

  const currentRecord = readManagedSessionRecord(identity);
  if (currentRecord === null) return record;
  if (!recordsMatch(currentRecord, record)) {
    throw new Error(
      `Managed terminal registry ownership changed unexpectedly for label ${JSON.stringify(identity.label)}.`
    );
  }
  if (!sessionTerminationConfirmed(record)) {
    const confirmed = await waitForSessionTermination(identity, record, deadline, contenderGeneration);
    if (!confirmed) {
      throw new Error(
        `The managed process tree for label ${JSON.stringify(identity.label)} did not acknowledge termination. ` +
        `Refusing to ${action}.` + terminationBlockerDetails(record)
      );
    }
  }
  if (!removeManagedSessionRecordIfOwned(identity, record.sessionId)) {
    throw new Error(
      `Could not remove the stopped managed terminal record for label ${JSON.stringify(identity.label)} safely.`
    );
  }
  return record;
}

/**
 * Stops the currently owned managed session for a label without launching a
 * replacement. The operation participates in generation ordering so it also
 * supersedes older queued launches for the same label.
 */
export async function killManagedTerminalWindows(
  label: string,
  options: ManagedTerminalKillOptions = {}
): Promise<ManagedTerminalKillResult> {
  const normalizedLabel = validateManagedTerminalLabel(label);
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('Managed terminal kill options must be an object.');
  }
  const shutdownDelayMs = options.shutdownDelayMs;
  if (shutdownDelayMs !== undefined && shutdownDelayMs !== null && (
    !Number.isSafeInteger(shutdownDelayMs) || shutdownDelayMs < 0 || shutdownDelayMs > 0x7fff_ffff
  )) {
    throw new Error('Managed terminal kill options.shutdownDelayMs must be an integer from 0 through 2147483647, or null for infinite waiting.');
  }
  const requestedTimeoutMs = options.timeoutMs === undefined
    ? derivedOperationTimeout(
      shutdownDelayMs === undefined ? DEFAULT_MANAGED_SHUTDOWN_DELAY_MS : shutdownDelayMs,
      DEFAULT_MANAGED_CLOSE_WAIT_TIMEOUT_MS
    )
    : timeoutToMilliseconds(options.timeoutMs);
  if (
    requestedTimeoutMs !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(requestedTimeoutMs) || requestedTimeoutMs < 0 || requestedTimeoutMs > 0x7fff_ffff)
  ) {
    throw new Error('Managed terminal kill options.timeoutMs must be an integer from 0 through 2147483647, or null for infinite waiting.');
  }

  const validatedOptions = validateManagedTerminalLaunchOptions({
    label: normalizedLabel,
    labelScope: options.labelScope
  });
  const identity = resolveManagedLabelIdentity(validatedOptions.label, validatedOptions.labelScope);
  const operationId = randomUUID();
  const generation = createManagedLaunchGeneration();
  const intent = registerManagedLaunchIntent(identity, operationId, generation);
  const deadline = Date.now() + requestedTimeoutMs;

  return await withManagedLabelLocks([identity], requestedTimeoutMs, async () => {
    assertManagedLaunchIntentIsLatest(identity, intent);
    removeSupersededManagedLaunchIntents(identity, intent);
    const record = await stopExistingSession(
      identity,
      deadline,
      intent.generation,
      'closed',
      'complete the kill request',
      shutdownDelayMs
    );
    return record === null
      ? { status: 'not-found', label: identity.label }
      : { status: 'killed', label: identity.label, sessionId: record.sessionId };
  });
}

/**
 * Fail-closed crash-recovery escape hatch. Removes a stale managed session
 * record, its session directory, and any lingering launch intents for a label
 * when the supervisor is no longer reachable. Unlike `kill`, this never
 * attempts an authenticated stop over the control pipe: it is meant for the
 * case where the supervisor already died (e.g. its terminal window was closed
 * mid-run) and left a record with no termination markers, which would
 * otherwise block every future launch for that label.
 *
 * Safety: refuses to proceed while the supervisor's control endpoint accepts
 * connections (a live supervisor should be stopped with `kill` instead). When
 * the control endpoint is gone but the recorded diagnostic PID is still alive,
 * it also refuses unless `force` is set — that combination is suspicious and
 * the operator must explicitly assert nothing is alive.
 */
export async function resetManagedTerminalWindows(
  label: string,
  options: ManagedTerminalResetOptions = {}
): Promise<ManagedTerminalResetResult> {
  const normalizedLabel = validateManagedTerminalLabel(label);
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('Managed terminal reset options must be an object.');
  }
  const timeoutMs = options.timeoutMs
    ?? DEFAULT_MANAGED_SHUTDOWN_DELAY_MS
      + DEFAULT_MANAGED_CLOSE_WAIT_TIMEOUT_MS
      + DEFAULT_MANAGED_STOP_EXTRA_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fff_ffff) {
    throw new Error('Managed terminal reset options.timeoutMs must be an integer from 0 through 2147483647.');
  }
  const force = options.force === true;

  const validatedOptions = validateManagedTerminalLaunchOptions({
    label: normalizedLabel,
    labelScope: options.labelScope
  });
  const identity = resolveManagedLabelIdentity(validatedOptions.label, validatedOptions.labelScope);

  // Read the record before taking the lock, just to short-circuit not-found.
  const existing = readManagedSessionRecord(identity);
  if (existing === null) return { status: 'not-found', label: identity.label };

  // Fail-closed liveness check: if the supervisor is still serving its control
  // endpoint, the operator should use `kill`, not `reset`.
  const probeTimeoutMs = Math.min(1_000, Math.max(100, Math.floor(timeoutMs / 4)));
  const endpointAlive = await probeManagedControlEndpoint(existing.controlEndpoint, probeTimeoutMs);
  if (endpointAlive) {
    return { status: 'busy', label: identity.label, sessionId: existing.sessionId };
  }
  if (!force && typeof existing.diagnosticPid === 'number' && existing.diagnosticPid > 0) {
    let supervisorAlive = false;
    try { process.kill(existing.diagnosticPid, 0); supervisorAlive = true; } catch { supervisorAlive = false; }
    if (supervisorAlive) {
      throw new Error(
        `Managed terminal supervisor for label ${JSON.stringify(identity.label)} is still alive but its control endpoint is gone. ` +
        'Use `termhelm kill` to stop it, or rerun `termhelm reset --force` only if you are certain the process tree is dead.'
      );
    }
  }

  // Reclaim a stale lock from a dead owner so the label lock can be acquired.
  // withManagedLabelLocks itself never reclaims (by design); reset is the one
  // authorized escape hatch that does, and only when the owner PID is dead.
  reclaimManagedLabelLockIfDead(identity);

  return await withManagedLabelLocks([identity], timeoutMs, async () => {
    // Re-read under the lock; another reset/launch may have changed it.
    const record = readManagedSessionRecord(identity);
    if (record === null) return { status: 'not-found', label: identity.label };

    // Remove every lingering launch intent for this label (crashed launches can
    // leave contenders behind).
    for (const intent of readManagedLaunchIntents(identity)) {
      removeManagedLaunchIntent(identity, intent);
    }
    removeManagedSessionDirectory(record.sessionId);
    removeManagedSessionRecordIfOwned(identity, record.sessionId);
    return { status: 'reset', label: identity.label, sessionId: record.sessionId };
  });
}

class ManagedTerminalSessionImpl implements ManagedTerminalSession {
  readonly id: string;
  readonly label: string;
  readonly ready: Promise<void>;
  readonly closed: Promise<ManagedTerminalCloseResult>;

  private readonly options: ManagedTerminalLaunchOptions;
  private readonly targets: readonly ResolvedTerminalTarget[];
  private readonly currentIdentity: ManagedLabelIdentity;
  private readonly replacementIdentities: readonly ManagedLabelIdentity[];
  private readonly launchIntents: ReadonlyMap<string, ManagedLaunchIntentV2>;
  private readonly readyDeferred = deferred<void>();
  private readonly closedDeferred = deferred<ManagedTerminalCloseResult>();
  private readonly ownership: TargetOwnership[];
  private readonly sessionDirectory: string;
  private readonly supervisorToken: string;
  private readonly shutdownDelayMs: number | null;
  private readonly closeWaitTimeoutMs: number;
  private readonly replaceTimeoutMs: number;
  private readonly initialization: Promise<void>;
  private state: ManagedSessionState = 'starting';
  private record: ManagedSessionRecordV2;
  private controlServer: ManagedControlServer | null = null;
  private recordPublished = false;
  private readySettled = false;
  private closedResult: ManagedTerminalCloseResult | null = null;
  private stopOperation: Promise<ManagedTerminalCloseResult> | null = null;
  private monitorOperation: Promise<void> | null = null;
  private infrastructureCleanup: Promise<void> | null = null;
  private initializationError: unknown;
  private requestedStopReason: ManagedTerminalCloseReason | null = null;
  private requestedShutdownDelayMs: number | null;
  private readonly lifecycleWarnings: string[] = [];
  private readonly controllerStates = new Map<string, 'ready' | 'stopping' | 'stopped'>();
  private readonly processExitHandler: () => void;

  constructor(targets: readonly ResolvedTerminalTarget[], options: ManagedTerminalLaunchOptions) {
    this.options = options;
    this.targets = targets;
    this.id = randomUUID();
    this.shutdownDelayMs = options.shutdownDelayMs === undefined
      ? DEFAULT_MANAGED_SHUTDOWN_DELAY_MS
      : options.shutdownDelayMs;
    this.closeWaitTimeoutMs = options.closeWaitTimeoutMs ?? DEFAULT_MANAGED_CLOSE_WAIT_TIMEOUT_MS;
    this.replaceTimeoutMs = options.replaceTimeoutMs === null
      ? Number.POSITIVE_INFINITY
      : options.replaceTimeoutMs
        ?? derivedOperationTimeout(
          this.shutdownDelayMs,
          this.closeWaitTimeoutMs,
          DEFAULT_MANAGED_REPLACEMENT_HEADROOM_MS
        );
    this.requestedShutdownDelayMs = this.shutdownDelayMs;
    this.currentIdentity = resolveManagedLabelIdentity(options.label, options.labelScope);
    this.label = this.currentIdentity.label;
    const identities = [
      this.currentIdentity,
      ...(options.replaceLabels ?? []).map(label =>
        resolveManagedLabelIdentity(label, this.currentIdentity.scope)
      )
    ];
    this.replacementIdentities = [...new Map(identities.map(identity => [identity.key, identity])).values()];
    // Establish and ACL-validate the managed runtime tree before any leaf
    // helper (createManagedLaunchGeneration -> ticketsDirectory) materializes
    // a child. Otherwise the child's recursive mkdir would create the
    // protected root with an inherited (non-protected) ACL and fail its own
    // validation below.
    ensureManagedTerminalRuntimeDirectory();
    const generation = createManagedLaunchGeneration();
    this.record = createManagedSessionRecord({
      identity: this.currentIdentity,
      sessionId: this.id,
      generation,
      targetIds: targets.map(() => randomUUID()),
      diagnosticPid: process.pid
    });
    this.sessionDirectory = ensureManagedSessionDirectory(this.id);
    const launchIntents = new Map<string, ManagedLaunchIntentV2>();
    try {
      for (const identity of this.replacementIdentities) {
        launchIntents.set(identity.key, registerManagedLaunchIntent(identity, this.id, generation));
      }
    } catch (error) {
      for (const identity of this.replacementIdentities) {
        const intent = launchIntents.get(identity.key);
        if (!intent) continue;
        try {
          removeManagedLaunchIntent(identity, intent);
        } catch {
          // Preserve the registration failure; the UUID-scoped intent remains
          // fail-closed if it could not be inspected safely.
        }
      }
      removeManagedSessionDirectory(this.id);
      throw error;
    }
    this.launchIntents = launchIntents;
    this.supervisorToken = supervisorTokenPath(this.sessionDirectory);
    this.ownership = this.record.targets.map((targetRecord, index) => ({
      id: targetRecord.id,
      target: targets[index]!,
      controllerOptions: {
        id: targetRecord.id,
        sessionId: this.id,
        controlDirectory: join(this.sessionDirectory, 'targets'),
        targetTokenPath: targetTokenPath(this.sessionDirectory, targetRecord.id),
        readyPath: managedTargetMarkerPath(this.id, targetRecord.id, 'ready'),
        stoppingPath: managedTargetMarkerPath(this.id, targetRecord.id, 'stopping'),
        stoppedPath: managedTargetMarkerPath(this.id, targetRecord.id, 'stopped'),
        failedPath: managedTargetMarkerPath(this.id, targetRecord.id, 'failed'),
        forcedPath: managedTargetMarkerPath(this.id, targetRecord.id, 'forced'),
        gracefulShutdownMs: this.shutdownDelayMs
      },
      neverLaunched: true,
      uiOutcome: undefined
    }));
    this.ready = this.readyDeferred.promise;
    this.closed = this.closedDeferred.promise;
    // Preserve the public rejection while preventing a caller that attaches on
    // the next turn from causing an unhandled-rejection process warning.
    void this.ready.catch(() => {});
    void this.closed.catch(() => {});
    this.processExitHandler = () => this.disconnectControllersSynchronously();
    process.once('exit', this.processExitHandler);
    this.initialization = this.initialize();
  }

  close(): Promise<ManagedTerminalCloseResult> {
    return this.stop('closed');
  }

  stop(
    reason: ManagedTerminalCloseReason,
    shutdownDelayMs: number | null = this.shutdownDelayMs
  ): Promise<ManagedTerminalCloseResult> {
    if (this.closedResult) return Promise.resolve(this.closedResult);
    this.requestedStopReason ??= reason;
    this.requestedShutdownDelayMs = shorterShutdownDelay(this.requestedShutdownDelayMs, shutdownDelayMs);
    if (this.stopOperation) {
      this.requestOwnedTargetShutdowns(this.requestedShutdownDelayMs);
      return this.stopOperation;
    }
    const operation = this.stopAfterInitialization(reason).catch(error => {
      this.stopOperation = null;
      throw error;
    });
    this.stopOperation = operation;
    return operation;
  }

  private async initialize(): Promise<void> {
    try {
      // Probe PowerShell hosts before starting the replacement deadline or
      // taking label locks. A blocked host can consume its probe timeout, but
      // it must not steal time reserved for stopping the predecessor once a
      // controller host has been selected.
      const platformBackend = preflightManagedBackend();
      const deadline = Date.now() + this.replaceTimeoutMs;
      await withManagedLabelLocks(this.replacementIdentities, this.replaceTimeoutMs, async () => {
        try {
          if (this.requestedStopReason) {
            throw new Error('Managed terminal session was closed before launch started.');
          }
          for (const identity of this.replacementIdentities) {
            const intent = this.launchIntents.get(identity.key)!;
            assertManagedLaunchIntentIsLatest(identity, intent);
            removeSupersededManagedLaunchIntents(identity, intent);
          }
          for (const identity of this.replacementIdentities) {
            await stopExistingSession(
              identity,
              deadline,
              this.launchIntents.get(identity.key)!.generation,
              'replaced',
              'launch a replacement',
              this.options.shutdownDelayMs
            );
            this.assertLatestLaunchIntents();
            if (this.requestedStopReason) {
              throw new Error('Managed terminal session was closed during replacement.');
            }
          }
          if (remainingTime(deadline) === 0) {
            throw new Error('Managed terminal replacement deadline expired before launch.');
          }
          // Give the OS a brief moment to release TCP ports and other
          // resources held by the predecessor's process tree before launching
          // replacements. Without this, new daemons can fail to bind to ports
          // that the old daemons just released, causing them to crash
          // immediately and the terminal windows to close.
          if (this.replacementIdentities.length > 0) {
            await delay(Math.min(500, remainingTime(deadline)));
          }
          this.assertLatestLaunchIntents();

          writeFileSync(this.supervisorToken, `${this.id}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          this.controlServer = await openManagedControlServer({
            endpoint: this.record.controlEndpoint,
            authenticationToken: this.record.authenticationToken,
            onStop: async (reason, shutdownDelayMs) => await this.stop(reason, shutdownDelayMs),
            sessionId: this.id,
            controllerTargetIds: this.record.targets.map(target => target.id),
            onControllerState: (targetId, state) => {
              const previous = this.controllerStates.get(targetId);
              const valid = previous === undefined
                || previous === state
                || (previous === 'ready' && (state === 'stopping' || state === 'stopped'))
                || (previous === 'stopping' && state === 'stopped');
              if (!valid) {
                throw new Error(`Managed terminal controller ${targetId} reported an invalid ${previous} -> ${state} transition.`);
              }
              writeManagedTargetMarker(this.id, targetId, state);
              this.controllerStates.set(targetId, state);
            }
          });
          this.assertLatestLaunchIntents();
          writeManagedSessionRecord(this.currentIdentity, this.record);
          this.recordPublished = true;

          const launchOptions: InternalTerminalLaunchOptions = {
            autoClose: this.options.autoClose ?? false,
            exitAfterCommand: this.options.exitAfterCommand ?? true,
            supervisorPid: process.pid,
            shutdownTokenPath: this.supervisorToken,
            shutdownStateDirectory: this.sessionDirectory,
            closeWaitTimeoutMs: this.closeWaitTimeoutMs,
            controlEndpoint: this.record.controlEndpoint,
            authenticationToken: this.record.authenticationToken
          };
          // Spawn every target controller up front (each launch is synchronous:
          // it spawns the controller process and returns immediately). Serial
          // launch-then-await-readiness serialized per-target Add-Type compiles
          // and pipe handshakes, which on Windows consumed the whole replacement
          // deadline for multi-target sessions. Launching all controllers first
          // lets their independent compiles and Ctrl-watch handshakes overlap,
          // then awaits every readiness concurrently.
          for (const ownedTarget of this.ownership) {
            this.assertLatestLaunchIntents();
            if (this.requestedStopReason) {
              throw new Error('Managed terminal session was closed before all targets became ready.');
            }
            try {
              ownedTarget.controller = launchController(
                ownedTarget.target,
                launchOptions,
                ownedTarget.controllerOptions,
                platformBackend
              );
              ownedTarget.neverLaunched = false;
            } catch (error) {
              if (error instanceof TerminalControllerLaunchError) {
                ownedTarget.controller = error.controller;
                ownedTarget.neverLaunched = false;
              }
              throw error;
            }
          }
          await Promise.all(this.ownership.map(async ownedTarget => {
            await this.waitForTargetReadiness(ownedTarget.id, deadline);
            this.assertLatestLaunchIntents();
          }));
          this.assertLatestLaunchIntents();
        } catch (error) {
          await this.rollbackLaunch(error);
          throw error;
        }
      });

      this.assertLatestLaunchIntents();
      this.state = 'ready';
      this.readySettled = true;
      this.readyDeferred.resolve();
      this.monitorOperation = this.monitorNaturalTermination();
      void this.monitorOperation.catch(error => {
        if (!this.closedResult) void this.stop('launch-failed').catch(() => {});
        this.initializationError ??= error;
      });
    } catch (error) {
      let initializationError = error;
      // Do not inspect marker state in the catch condition: corrupted recovery
      // metadata can itself throw. Rollback is idempotent and performs its own
      // guarded confirmation, ensuring the public promises are always settled.
      if (this.ownership.some(ownedTarget => !ownedTarget.neverLaunched)) {
        try {
          await this.rollbackLaunch(error);
        } catch (rollbackError) {
          initializationError = rollbackError;
        }
      }
      this.initializationError = initializationError;
      this.state = 'failed';
      if (!this.readySettled) {
        this.readySettled = true;
        this.readyDeferred.reject(initializationError);
      }
      // Cleanup must remain best-effort here: a tampered marker or other
      // recovery-state error must not make initialize() reject independently
      // of the public ready/closed promises.
      try {
        this.requestOwnedTargetShutdowns();
        if (this.allTargetsConfirmedTerminated()) {
          await this.finishConfirmedStop(this.requestedStopReason ?? 'launch-failed');
        }
      } catch (cleanupError) {
        this.lifecycleWarnings.push(`Initialization cleanup warning: ${errorMessage(cleanupError)}`);
      }
    }
  }

  private assertLatestLaunchIntents(): void {
    for (const identity of this.replacementIdentities) {
      assertManagedLaunchIntentIsLatest(identity, this.launchIntents.get(identity.key)!);
    }
  }

  private async rollbackLaunch(launchError: unknown): Promise<void> {
    const requestErrors = this.requestOwnedTargetShutdowns(this.requestedShutdownDelayMs);
    const deadline = Date.now() + timeoutToMilliseconds(this.requestedShutdownDelayMs) + this.closeWaitTimeoutMs;
    let confirmed = false;
    try {
      confirmed = await this.waitForOwnedTargets(deadline);
    } catch (error) {
      requestErrors.push(error);
    }
    if (!confirmed) {
      throw new AggregateError(
        [launchError, ...requestErrors],
        `Managed terminal launch failed and rollback could not confirm every owned process tree stopped: ` +
        errorMessage(launchError)
      );
    }
  }

  private async stopAfterInitialization(reason: ManagedTerminalCloseReason): Promise<ManagedTerminalCloseResult> {
    await this.initialization;
    if (this.closedResult) return this.closedResult;
    this.state = 'stopping';

    const requestErrors = this.requestOwnedTargetShutdowns(this.requestedShutdownDelayMs);

    const deadline = Date.now() + timeoutToMilliseconds(this.requestedShutdownDelayMs) + this.closeWaitTimeoutMs;
    let confirmed = false;
    try {
      confirmed = await this.waitForOwnedTargets(deadline);
    } catch (error) {
      requestErrors.push(error);
    }
    if (!confirmed) {
      const original = this.initializationError ? ` Initial launch error: ${errorMessage(this.initializationError)}` : '';
      throw new AggregateError(
        requestErrors,
        `Managed terminal session ${this.id} could not confirm every owned process tree stopped. ` +
        `Its registry record was retained and no replacement is safe.${original}` +
        terminationBlockerDetails(this.record)
      );
    }
    return await this.finishConfirmedStop(reason);
  }

  private requestOwnedTargetShutdowns(shutdownDelayMs: number | null = this.requestedShutdownDelayMs): unknown[] {
    const errors: unknown[] = [];
    for (const ownedTarget of this.ownership) {
      let terminated = false;
      try {
        terminated = this.targetConfirmedTerminated(ownedTarget.id);
      } catch (error) {
        errors.push(error);
      }
      if (terminated) continue;

      if (ownedTarget.neverLaunched) {
        try {
          writeManagedTargetMarker(this.id, ownedTarget.id, 'failed');
        } catch (error) {
          errors.push(error);
        }
        continue;
      }

      try {
        writeManagedTargetMarker(this.id, ownedTarget.id, 'stopping');
      } catch (error) {
        errors.push(error);
      }
      try {
        ownedTarget.controller?.requestClose(shutdownDelayMs);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const error of errors) {
      this.lifecycleWarnings.push(`Shutdown request warning: ${errorMessage(error)}`);
    }
    return errors;
  }

  private targetConfirmedTerminated(targetId: string): boolean {
    return targetTerminationConfirmed(this.record, targetId);
  }

  private allTargetsConfirmedTerminated(): boolean {
    return sessionTerminationConfirmed(this.record);
  }

  private async waitForOwnedTargets(deadline: number): Promise<boolean> {
    while (!this.allTargetsConfirmedTerminated()) {
      const remaining = remainingTime(deadline);
      if (remaining === 0) return false;
      await delay(Math.min(MARKER_POLL_INTERVAL_MS, remaining));
    }
    return true;
  }

  private async waitForTargetReadiness(targetId: string, deadline: number): Promise<void> {
    const launchDiagnostic = (): string => {
      const controller = this.ownership.find(target => target.id === targetId)?.controller;
      const diagnostic = controller?.launchDiagnostic?.();
      return diagnostic ? ` Launcher diagnostic: ${diagnostic}` : '';
    };
    while (true) {
      if (this.requestedStopReason) {
        throw new Error(`Managed terminal target ${targetId} was closed before readiness.`);
      }
      if (readManagedTargetMarker(this.id, targetId, 'failed') !== null) {
        throw new Error(`Managed terminal target ${targetId} failed before readiness.${launchDiagnostic()}`);
      }
      if (readManagedTargetMarker(this.id, targetId, 'ready') !== null) return;
      const remaining = remainingTime(deadline);
      if (remaining === 0) {
        throw new Error(`Managed terminal target ${targetId} did not acknowledge readiness.${launchDiagnostic()}`);
      }
      await delay(Math.min(MARKER_POLL_INTERVAL_MS, remaining));
    }
  }

  private async finishConfirmedStop(reason: ManagedTerminalCloseReason): Promise<ManagedTerminalCloseResult> {
    if (this.closedResult) return this.closedResult;
    if (!this.allTargetsConfirmedTerminated()) {
      throw new Error(`Refusing to finish managed terminal session ${this.id} before all targets terminate.`);
    }

    this.recordConfirmedTargetUiOutcomes();
    const warnings: string[] = [...this.lifecycleWarnings];
    const forcedTargetIds: string[] = [];
    for (const ownedTarget of this.ownership) {
      const controller = ownedTarget.controller;
      if (!controller) continue;
      if (readManagedTargetMarker(this.id, ownedTarget.id, 'forced') !== null) {
        forcedTargetIds.push(ownedTarget.id);
      }
      try {
        controller.dispose();
      } catch (error) {
        warnings.push(`Target ${ownedTarget.id} cleanup warning: ${errorMessage(error)}`);
      }
    }

    this.state = reason === 'launch-failed' ? 'failed' : 'stopped';
    const uiCloseResults: TerminalUiCloseResult[] = this.ownership.map(target => ({
      targetId: target.id,
      outcome: target.uiOutcome ?? 'unsupported'
    }));
    const result: ManagedTerminalCloseResult = {
      reason,
      forcedTargetIds,
      uiCloseResults,
      warnings
    };
    this.closedResult = result;
    // No controller remains live once every target has acknowledged
    // termination, so synchronous disconnect cleanup is no longer needed.
    process.removeListener('exit', this.processExitHandler);
    this.closedDeferred.resolve(result);
    this.scheduleInfrastructureCleanup();
    return result;
  }

  private recordConfirmedTargetUiOutcomes(): void {
    for (const ownedTarget of this.ownership) {
      if (ownedTarget.uiOutcome !== undefined || !ownedTarget.controller) continue;
      let terminated = false;
      try {
        terminated = this.targetConfirmedTerminated(ownedTarget.id);
      } catch (error) {
        this.lifecycleWarnings.push(`Target ${ownedTarget.id} UI-close inspection warning: ${errorMessage(error)}`);
      }
      if (!terminated) continue;
      try {
        ownedTarget.uiOutcome = ownedTarget.controller.terminalUiOutcome?.(this.options.autoClose ?? false)
          ?? (this.options.autoClose ? 'unsupported' : 'preserved');
      } catch (error) {
        ownedTarget.uiOutcome = 'unsupported';
        this.lifecycleWarnings.push(`Target ${ownedTarget.id} UI-close warning: ${errorMessage(error)}`);
      }
    }
  }

  private scheduleInfrastructureCleanup(): void {
    if (this.infrastructureCleanup) return;
    this.infrastructureCleanup = new Promise(resolve => {
      setTimeout(() => {
        void (async () => {
          let sessionDirectoryCanBeRemoved = !this.recordPublished;
          try {
            if (this.recordPublished) {
              await withManagedLabelLocks([this.currentIdentity], this.replaceTimeoutMs, async () => {
                const currentRecord = readManagedSessionRecord(this.currentIdentity);
                if (currentRecord?.sessionId === this.id) {
                  if (!removeManagedSessionRecordIfOwned(this.currentIdentity, this.id)) {
                    throw new Error(`Could not safely remove the registry record for managed terminal session ${this.id}.`);
                  }
                }
                this.recordPublished = false;
                sessionDirectoryCanBeRemoved = true;
              });
            }
          } catch {
            // A lock or registry ambiguity leaves the stopped record and its
            // recovery markers intact for a future fail-closed inspection.
          }
          try {
            await this.controlServer?.closeGracefully();
          } catch {
            // Targets and the registry are already confirmed clean. A control
            // endpoint cleanup error must not become an unhandled rejection.
          } finally {
            this.controlServer = null;
            try {
              rmSync(this.supervisorToken, { force: true });
            } catch {
              // All owned targets are stopped; retaining a token is harmless
              // recovery debris and must not reject an unobserved task.
            }
            // Retain this generation's winning intents as durable per-label
            // high-water fences. The next higher generation prunes them while
            // holding the same sorted label locks. Removing the winner here
            // could let a delayed, lower-ticket contender resurrect.
            if (sessionDirectoryCanBeRemoved) {
              try {
                removeManagedSessionDirectory(this.id);
              } catch {
                // Conservative recovery debris is preferable to an unhandled
                // cleanup rejection after process termination was confirmed.
              }
            }
            resolve();
          }
        })();
      }, 0);
    });
  }

  private disconnectControllersSynchronously(): void {
    try {
      rmSync(this.supervisorToken, { force: true });
    } catch {
      // Continue removing every per-target token; authenticated transport
      // disconnect remains the independent controller shutdown trigger.
    }
    for (const ownedTarget of this.ownership) {
      try {
        rmSync(ownedTarget.controllerOptions.targetTokenPath!, { force: true });
      } catch {
        // Best effort during the synchronous process exit event.
      }
    }
  }

  private async monitorNaturalTermination(): Promise<void> {
    while (this.state === 'ready') {
      this.recordConfirmedTargetUiOutcomes();
      if (this.allTargetsConfirmedTerminated()) {
        await this.stop('target-exited');
        return;
      }
      await delay(MARKER_POLL_INTERVAL_MS);
    }
  }
}

/**
 * Starts an authenticated managed terminal session and returns lifecycle
 * promises immediately. Required label validation is synchronous and happens
 * before any registry, filesystem, replacement, or process operation.
 */
export function startManagedTerminalWindows(
  targets: TerminalTarget[],
  options: ManagedTerminalLaunchOptions
): ManagedTerminalSession {
  const validatedOptions = validateManagedTerminalLaunchOptions(options);
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('Managed terminal targets must be a non-empty array.');
  }
  const validatedTargets = targets.map((target, index) =>
    validateTerminalTarget(target, `targets[${index}]`)
  );
  return new ManagedTerminalSessionImpl(validatedTargets, validatedOptions);
}

export interface ManagedTerminalSupervisorReadyResult {
  readonly sessionId: string;
  readonly label: string;
}

export interface ManagedTerminalSupervisorRunnerOptions {
  /** Best-effort notification. Failure must never stop an already-ready session. */
  readonly onReady?: (result: ManagedTerminalSupervisorReadyResult) => void | Promise<void>;
}

/** @internal Shared foreground/detached supervisor lifecycle runner. */
export async function runManagedTerminalSupervisor(
  targets: TerminalTarget[],
  options: ManagedTerminalLaunchOptions,
  runnerOptions: ManagedTerminalSupervisorRunnerOptions = {}
): Promise<void> {
  const session = startManagedTerminalWindows(targets, options) as ManagedTerminalSessionImpl;
  let signalExitCode: number | undefined;
  const onSignal = (exitCode: number) => (): void => {
    signalExitCode ??= exitCode;
    void session.stop('signal').catch(() => {});
  };
  const signalHandlers = {
    SIGINT: onSignal(130),
    SIGTERM: onSignal(143),
    SIGHUP: onSignal(129)
  } as const;
  for (const [signal, handler] of Object.entries(signalHandlers)) process.once(signal, handler);
  try {
    await session.ready;
    if (runnerOptions.onReady) {
      try {
        await runnerOptions.onReady({ sessionId: session.id, label: session.label });
      } catch {
        // Detached launch acceptance transfers lifecycle ownership to this
        // supervisor. Losing the readiness observer must not stop the session.
      }
    }
    await session.closed;
  } catch (error) {
    try {
      const closeResult = await session.stop('launch-failed');
      if (closeResult.reason === 'signal') return;
    } catch (shutdownError) {
      throw new AggregateError([error, shutdownError], 'Managed terminal launch and confirmed rollback both failed.');
    }
    throw error;
  } finally {
    for (const [signal, handler] of Object.entries(signalHandlers)) process.removeListener(signal, handler);
    if (signalExitCode !== undefined) process.exitCode = signalExitCode;
  }
}

/** Long-running wrapper used by the CLI and callers that do not need a handle. */
export async function launchManagedTerminalWindows(
  targets: TerminalTarget[],
  options: ManagedTerminalLaunchOptions
): Promise<void> {
  await runManagedTerminalSupervisor(targets, options);
}
