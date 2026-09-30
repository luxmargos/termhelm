import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateManagedTerminalLabel, validateManagedTerminalLaunchOptions } from './config.js';
import type { ManagedTerminalLabelScope, ManagedTerminalLaunchOptions, ResolvedTerminalTarget } from './types.js';

export type CliMode = 'launch' | 'kill' | 'reset';

export interface CliRequest {
  mode?: CliMode;
  help: boolean;
  version: boolean;
  configPath?: string;
  target?: ResolvedTerminalTarget;
  managedOptions?: ManagedTerminalLaunchOptions;
  detached?: boolean;
  autoClose?: boolean;
  force?: boolean;
}

export function helpText(): string {
  return `termhelm

Usage:
  termhelm launch [--detach] [--auto-close|--no-auto-close] --config <path>
  termhelm launch [--detach] [--auto-close|--no-auto-close] [--label <label>] [--shutdown-delay-ms <milliseconds|infinite>] --title <title> [--cwd <cwd>] --command <command>
  termhelm kill --config <path>
  termhelm kill --label <label> [--label-scope user|project] [--project-root <path>] [--shutdown-delay-ms <milliseconds|infinite>]
  termhelm reset --label <label> [--label-scope user|project] [--project-root <path>] [--force]

Options:
  --config <path>              Read targets and options from a JSON config file.
  --title <title>              Display title for a single inline target.
  --cwd <cwd>                  Working directory for a single inline target. Defaults to the current working directory.
  --command <command>          Command for a single inline target.
  --env KEY=VALUE              Environment variable for a single inline target. Repeatable.
  --exit-message <text>        Message printed after the command exits.
  --label <label>              Enable managed launch behavior, or select the session to kill/reset.
  --label-scope user|project   Scope the managed label. Defaults to user.
  --project-root <path>        Project root. Defaults to the resolved --cwd for launch, or current directory for kill/reset.
  --shutdown-delay-ms <value>  Grace before force. Launch defaults to 5000; kill inherits the session's grace when omitted.
  --detach                     Return after a managed session is ready and keep its supervisor hidden.
  --auto-close                 Close terminal UI after its owned process tree stops.
  --no-auto-close              Preserve terminal UI (the default). Overrides config options.autoClose.
  --force                      With reset, skip the fail-closed liveness check. Use only when nothing is alive.
  --version, -V                Print the termhelm version and exit.
  --help, -h                   Show this help text.

A launch with a label is managed; a launch without one is plain. --detach is
valid only for managed launch. Config files select managed behavior with
options.label and can set top-level detached. Kill reads the same label and
scope from the config used to launch the session.

Reset is a fail-closed crash-recovery escape hatch: it removes a stale managed
session record, its session directory, and lingering launch intents when the
supervisor is no longer reachable (e.g. its terminal was closed mid-run). It
refuses while the supervisor's control endpoint is still serving; use --force
only when you are certain the process tree is dead.
`;
}

let cachedVersion: string | undefined;

export function versionText(): string {
  if (cachedVersion === undefined) {
    const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
    const { version } = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
    if (typeof version !== 'string' || version.length === 0) {
      throw new Error('termhelm package.json is missing a readable version field.');
    }
    cachedVersion = `termhelm ${version}`;
  }
  return cachedVersion;
}

type CliValues = Record<string, string | string[] | boolean | undefined>;

function resolveInlineCwd(value: CliValues['cwd']): string {
  if (value !== undefined && (typeof value !== 'string' || value.trim().length === 0)) {
    throw new Error('--cwd must be a non-empty path when provided.');
  }
  if (typeof value === 'string' && value.includes('\0')) {
    throw new Error('--cwd must not contain NUL.');
  }

  const displayValue = value === undefined ? 'the current working directory' : value;
  try {
    const cwd = realpathSync(resolve(value ?? process.cwd()));
    if (!statSync(cwd).isDirectory()) throw new Error('not a directory');
    return cwd;
  } catch {
    throw new Error(`--cwd must resolve to an existing directory: ${displayValue}`);
  }
}

function inlineTarget(values: CliValues): ResolvedTerminalTarget | undefined {
  if (
    values.title === undefined
    && values.cwd === undefined
    && values.command === undefined
    && values.env === undefined
    && values['exit-message'] === undefined
  ) return undefined;
  if (typeof values.title !== 'string' || typeof values.command !== 'string') {
    throw new Error('Inline mode requires --title and --command.');
  }

  const envValues = Array.isArray(values.env) ? values.env : values.env ? [String(values.env)] : [];
  const env: Record<string, string> = {};
  for (const entry of envValues) {
    const separator = entry.indexOf('=');
    if (separator <= 0) throw new Error(`Invalid --env value: ${entry}. Expected KEY=VALUE.`);
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }

  return {
    title: values.title,
    cwd: resolveInlineCwd(values.cwd),
    command: values.command,
    env: Object.keys(env).length > 0 ? env : undefined,
    exitMessage: typeof values['exit-message'] === 'string' ? values['exit-message'] : undefined
  };
}

function hasManagedIdentityFlags(values: CliValues): boolean {
  return values.label !== undefined
    || values['label-scope'] !== undefined
    || values['project-root'] !== undefined
    || values['shutdown-delay-ms'] !== undefined;
}

function readShutdownDelay(value: CliValues['shutdown-delay-ms']): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === 'infinite') return null;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new Error('--shutdown-delay-ms must be an integer from 0 through 2147483647, or infinite.');
  }
  const milliseconds = Number(value);
  if (!Number.isSafeInteger(milliseconds) || milliseconds > 0x7fff_ffff) {
    throw new Error('--shutdown-delay-ms must be an integer from 0 through 2147483647, or infinite.');
  }
  return milliseconds;
}

function inlineManagedOptions(
  values: CliValues,
  label: string,
  cwd?: string,
  autoClose?: boolean
): ManagedTerminalLaunchOptions {
  const scopeValue = values['label-scope'];
  const projectRoot = values['project-root'];
  if (scopeValue !== undefined && scopeValue !== 'user' && scopeValue !== 'project') {
    throw new Error('--label-scope must be user or project.');
  }

  let labelScope: ManagedTerminalLabelScope | undefined;
  if (scopeValue === 'project') {
    if (projectRoot !== undefined && (typeof projectRoot !== 'string' || projectRoot.trim().length === 0)) {
      throw new Error('--project-root must be a non-empty path when provided.');
    }
    labelScope = {
      type: 'project',
      root: typeof projectRoot === 'string' ? projectRoot : (cwd ?? resolveInlineCwd(undefined))
    };
  } else {
    if (projectRoot !== undefined) throw new Error('--project-root is only valid when --label-scope is project.');
    if (scopeValue === 'user') labelScope = { type: 'user' };
  }

  return validateManagedTerminalLaunchOptions({
    label,
    labelScope,
    autoClose,
    shutdownDelayMs: readShutdownDelay(values['shutdown-delay-ms'])
  });
}

function readAutoCloseOverride(values: CliValues): boolean | undefined {
  const autoClose = values['auto-close'] === true;
  const noAutoClose = values['no-auto-close'] === true;
  if (autoClose && noAutoClose) {
    throw new Error('Use either --auto-close or --no-auto-close, not both.');
  }
  if (autoClose) return true;
  if (noAutoClose) return false;
  return undefined;
}

export function parseTerminalWindowsCliArgs(args: string[]): CliRequest {
  const [mode] = args;
  if (!mode || mode === '--help' || mode === '-h') return { help: true, version: false };
  if (mode === '--version' || mode === '-V') return { help: false, version: true };
  if (mode !== 'launch' && mode !== 'kill' && mode !== 'reset') throw new Error(`Unknown command: ${mode}`);

  const parsed = parseArgs({
    args: args.slice(1),
    options: {
      config: { type: 'string' },
      title: { type: 'string' },
      cwd: { type: 'string' },
      command: { type: 'string' },
      env: { type: 'string', multiple: true },
      'exit-message': { type: 'string' },
      label: { type: 'string' },
      'label-scope': { type: 'string' },
      'project-root': { type: 'string' },
      'shutdown-delay-ms': { type: 'string' },
      detach: { type: 'boolean' },
      'auto-close': { type: 'boolean' },
      'no-auto-close': { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'V' }
    },
    allowPositionals: false
  });

  if (parsed.values.help) return { mode, help: true, version: false };
  if (parsed.values.version) return { mode, help: false, version: true };

  const values = parsed.values as CliValues;
  const configPath = values.config;
  const detached = values.detach === true;
  const autoClose = readAutoCloseOverride(values);
  const hasInlineTargetFlags = values.title !== undefined
    || values.cwd !== undefined
    || values.command !== undefined
    || values.env !== undefined
    || values['exit-message'] !== undefined;
  const hasIdentityFlags = hasManagedIdentityFlags(values);

  if (mode === 'kill' && detached) throw new Error('--detach is valid only for managed launch.');
  if (mode !== 'launch' && autoClose !== undefined) {
    throw new Error('--auto-close and --no-auto-close are valid only for launch.');
  }
  if (values.force === true && mode !== 'reset') {
    throw new Error('--force is valid only for reset.');
  }
  if (values['shutdown-delay-ms'] !== undefined && mode === 'reset') {
    throw new Error('--shutdown-delay-ms is valid only for managed launch or kill.');
  }
  if (typeof configPath === 'string' && (hasIdentityFlags || hasInlineTargetFlags)) {
    throw new Error('Use either --config or inline flags, not both; define labels and targets in the config file.');
  }
  if (typeof configPath === 'string') {
    return {
      mode,
      help: false,
      version: false,
      configPath,
      ...(detached ? { detached: true } : {}),
      ...(autoClose === undefined ? {} : { autoClose })
    };
  }

  if (mode === 'kill') {
    if (hasInlineTargetFlags) throw new Error('Kill accepts only managed label identity flags or --config.');
    const label = validateManagedTerminalLabel(values.label);
    const managedOptions = inlineManagedOptions(values, label);
    return { mode, help: false, version: false, managedOptions };
  }

  if (mode === 'reset') {
    if (detached) throw new Error('--detach is valid only for managed launch.');
    if (hasInlineTargetFlags) throw new Error('Reset accepts only managed label identity flags or --config.');
    const label = validateManagedTerminalLabel(values.label);
    const managedOptions = inlineManagedOptions(values, label);
    return { mode, help: false, version: false, managedOptions, force: values.force === true };
  }

  if (hasInlineTargetFlags) {
    // A label changes launch semantics, so validate it before target filesystem
    // access and never fall back to a plain launch when it is invalid.
    const label = hasIdentityFlags ? validateManagedTerminalLabel(values.label) : undefined;
    const target = inlineTarget(values)!;
    const managedOptions = label === undefined
      ? undefined
      : inlineManagedOptions(values, label, target.cwd, autoClose);
    if (detached && !managedOptions) throw new Error('--detach requires a managed --label.');
    return {
      mode,
      help: false,
      version: false,
      target,
      ...(managedOptions ? { managedOptions } : {}),
      ...(detached ? { detached: true } : {}),
      ...(autoClose === undefined ? {} : { autoClose })
    };
  }

  if (hasIdentityFlags) validateManagedTerminalLabel(values.label);
  if (detached) throw new Error('--detach requires a managed launch target or config.');
  throw new Error('Missing --config or inline target flags.');
}
