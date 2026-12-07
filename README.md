# TermHelm

**TermHelm** opens commands in visible native terminal windows on macOS, Windows,
and Linux. Use the CLI or the Node.js library for development workflows that
need real desktop terminals rather than hidden child processes.

It is **not** a terminal emulator, shell, or headless server launcher. You need
Node.js 20.19 or newer and a supported terminal application with an active
desktop/display session.

## Quick start

Install TermHelm in your project:

```sh
npm install --save-dev @luxmargos/termhelm
```

Open an ordinary terminal window:

```sh
termhelm launch --title "API server" --command "npm run dev"
```

Give it a label to enable managed replacement. Running the same command again
stops the previous managed process tree **before** launching its replacement:

```sh
termhelm launch --detach --label local-api --title "API server" --command "npm run dev"
termhelm kill --label local-api
```

`--detach` returns after the new terminal targets acknowledge launch, while a
hidden supervisor keeps managing them. This acknowledgement is **not** an
application health check: for a web service, check its health endpoint
separately before depending on it.

## Installation

| Use case | npm | pnpm |
| --- | --- | --- |
| Development dependency (recommended) | `npm install --save-dev @luxmargos/termhelm` | `pnpm add --save-dev @luxmargos/termhelm` |
| Runtime dependency | `npm install @luxmargos/termhelm` | `pnpm add @luxmargos/termhelm` |
| Global CLI | `npm install --global @luxmargos/termhelm` | `pnpm add --global @luxmargos/termhelm` |

Yarn and Bun can also install the package in a project; Yarn Classic supports
`yarn global add @luxmargos/termhelm`. A regular dependency is appropriate
when your application imports TermHelm at runtime. Run `termhelm --help` for the complete command reference, or
`termhelm --version` to see the installed version.

## CLI

### Plain and managed launches

A launch without a label is **plain**: it opens the target terminal without
publishing a managed label. `--cwd` is optional and defaults to your current
directory.

```sh
termhelm launch --title "Worker" --cwd "/path/to/project" --command "npm run worker"
```

A managed launch has a stable label. Without `--detach`, the invoking command
stays alive to supervise its targets. With `--detach`, it exits after managed
readiness while a hidden supervisor retains ownership.

```sh
termhelm launch --detach --label local-api --title "API" --command "npm run dev"
# Repeat to replace the previous local-api session:
termhelm launch --detach --label local-api --title "API" --command "npm run dev"
termhelm kill --label local-api
```

Use `--auto-close` to request terminal UI closure **after** a process tree
stops. The default, `--no-auto-close`, preserves UI when the terminal host
allows it; individual hosts may still apply their own completed-command
policy. Window titles are display-only, never used to select a process to
stop.

### Run from a config file

Create `termhelm.json`:

```json
{
  "detached": true,
  "targets": [
    {
      "title": "API",
      "cwd": ".",
      "command": "npm run dev"
    }
  ],
  "options": {
    "label": "local-api",
    "autoClose": true
  }
}
```

```sh
termhelm launch --config termhelm.json
termhelm kill --config termhelm.json
```

Omit `options.label` for a plain launch; `detached: true` requires a managed
label. The top-level `detached` setting is for the CLI; library callers choose
between the foreground and detached functions. CLI `--detach`, `--auto-close`,
and `--no-auto-close` can override the corresponding config launch behavior.
Targets may also set `env` and `exitMessage`. `exitAfterCommand` defaults to
`true`; `autoClose` defaults to `false`.

Managed options include:

| Option | Meaning when omitted |
| --- | --- |
| `labelScope` | User-global label (`{ "type": "user" }`). |
| `replaceLabels` | No additional labels; the session's own label is always replaced. |
| `shutdownDelayMs` | 5,000 ms grace before automatic force. |
| `closeWaitTimeoutMs` | 6,000 ms for forced-stop confirmation. |
| `replaceTimeoutMs` | `shutdownDelayMs + closeWaitTimeoutMs + 10,000 ms` headroom: **21,000 ms** with the defaults. |

`replaceTimeoutMs` is one deadline for lock acquisition, predecessor shutdown,
new terminal launch, and target readiness—not a wait added after those steps.
A supplied number is the **exact total deadline**, not extra headroom. It does
not shorten `shutdownDelayMs` or force the old process when it expires. If the
old process stops quickly and every new target acknowledges readiness, the
operation returns early. An explicit `null` waits indefinitely; when omitted,
the deadline is also infinite if `shutdownDelayMs` is `null`. Set
`shutdownDelayMs: null` only when you intentionally want no automatic force.

A `kill --config` with an explicit `replaceTimeoutMs` uses that value as its
stop-operation deadline. Without one, kill uses a separate derived deadline:
5,000 + 6,000 + 3,000 = **14,000 ms** by default. If the running session
has a longer grace than the caller's deadline, increase the operation deadline
in the config or use the library's `killManagedTerminalWindows(..., { timeoutMs })`.

All finite timeout settings must be whole milliseconds from `0` through
`2147483647`. Project-scoped labels in config and library options need an
existing `root`: config roots resolve relative to the config file, while
library and inline CLI roots resolve relative to the caller's working
directory. Labels are case-sensitive and normalized to Unicode NFC.

### Stopping and recovering sessions

Stop a managed session using the same label and scope used to launch it:

```sh
termhelm kill --label local-api
```

An omitted stop override inherits **the running session's** grace. For an
inline managed launch or kill, `--shutdown-delay-ms 10000` sets a 10-second
grace and `--shutdown-delay-ms infinite` disables automatic force. A supervisor
launched by an older TermHelm version may ignore a newer client's stop
override and continue using its original grace period. `kill` affects only its
specified label, not the `replaceLabels` from an earlier launch.

Labels are user-global by default. To reuse the same name independently across
projects, use project scope for both launch and kill:

```sh
termhelm launch --detach --label dev --label-scope project \
  --project-root "/path/to/project" --title "API" --command "npm run dev"
termhelm kill --label dev --label-scope project --project-root "/path/to/project"
```

If a supervisor is **provably dead** and left stale state, TermHelm normally
reclaims it on the next same-label operation. If recovery is still needed, try
`termhelm reset --label dev` with the correct scope. Use `--force` only after
confirming the supervisor **and all of its workloads are dead**; it bypasses a
liveness safeguard. Never delete managed state for an active session. See
[recovery guidance](docs/RECOVERY.md) for older POSIX state.

## Node.js library

Use an in-process managed session when the caller should retain a handle:

```ts
import { startManagedTerminalWindows } from '@luxmargos/termhelm';

const targets = [{ title: 'API', command: 'npm run dev' }];
const session = startManagedTerminalWindows(targets, { label: 'local-api' });
await session.ready;
// Check application health here if needed. When you are done:
await session.close();
```

Use a detached session when the caller should exit after launch:

```ts
import { launchDetachedManagedTerminalWindows } from '@luxmargos/termhelm';

const result = await launchDetachedManagedTerminalWindows(
  [{ title: 'API', command: 'npm run dev' }],
  { label: 'local-api', autoClose: true }
);
console.log(result.label, result.sessionId);
// This process can exit; the hidden supervisor retains ownership.
```

Later, from another process, stop it with:

```ts
import { killManagedTerminalWindows } from '@luxmargos/termhelm';
await killManagedTerminalWindows('local-api');
```

For a plain launch, use `launchTerminalWindows(targets)` and its session's
`close()`/`closed` APIs instead of a managed label.

Target `cwd` is optional and defaults to the canonical current working
directory. `startManagedTerminalWindows()` returns an in-process session with
`ready`, `closed`, and idempotent `close()`. `launchDetachedManagedTerminalWindows()`
resolves only after predecessor shutdown and **all** new target controllers
acknowledge readiness; it returns `{ label, sessionId }`, not a live session
handle. `launchManagedTerminalWindows()` is the long-running foreground
convenience wrapper. A plain session is not addressable by a managed label.

`killManagedTerminalWindows(label, options)` accepts a separate `timeoutMs` for
its overall operation. It defaults to **14,000 ms** without a shutdown-grace
override; `shutdownDelayMs` omitted inherits the running session's grace,
`null` disables automatic force, and a number overrides it. `timeoutMs: null`
waits indefinitely. Managed `closed` results include `forcedTargetIds`,
per-target `uiCloseResults`, and `warnings`; a host may preserve a window even
after process shutdown is confirmed. A successful managed `ready` result does
not guarantee that the application has bound its ports or passed a health
check.

## Supported platforms and safety

| Platform | Native terminal / requirement |
| --- | --- |
| macOS | Terminal.app; exact window/TTY identity for supported single-tab auto-close. |
| Windows | Visible `cmd.exe` console under a PowerShell Job Object controller; `pwsh` or Windows PowerShell 5.1 must pass the bundled controller self-test. |
| Linux | GNOME Terminal, Konsole, XFCE Terminal, or xterm with an active display; `bash` or `zsh` must be on `PATH` for the controller wrapper. |

On Linux, `x-terminal-emulator` works only when it resolves to a verified
adapter; an unknown `$TERMINAL` fails rather than receiving guessed flags.
MATE Terminal and LXTerminal are provisional; KGX is experimental.

Managed replacement waits for **confirmed** old process-tree termination and
refuses to launch over an unconfirmed predecessor. Forced shutdown and terminal
UI closure are separate: UI closure is host-dependent even when process
termination is confirmed. If a POSIX descendant escapes its owned process
group and is observed, TermHelm withholds shutdown confirmation instead of
signalling that unrelated process. A daemon that fully reparents before it can
be observed is outside the portable ownership guarantee.

## Examples and contributing

The [managed-launch examples](https://github.com/luxmargos/termhelm/tree/main/examples/managed-launch)
(in the repository, not the npm tarball) demonstrate four development services,
detached same-label replacement, a caller-side
service health check, and separate `check`, `watch`, and `kill` commands:

```sh
pnpm run demo:managed:fresh
pnpm run demo:managed:check
pnpm run demo:managed:kill
```

For repository structure, local testing, platform verification, and release
procedures, see the [developer guide](docs/DEVELOPMENT.md). For safely handling
state from affected older POSIX builds, see [recovery guidance](docs/RECOVERY.md).

## License

MIT
