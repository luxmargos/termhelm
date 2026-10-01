# Developing TermHelm

This is the contributor and release guide. For installation, CLI/library usage,
and supported hosts, start with the [package README](../README.md). The
[managed-launch demo](https://github.com/luxmargos/termhelm/tree/main/examples/managed-launch)
in the repository has runnable examples; [recovery guidance](RECOVERY.md)
covers older POSIX state.

## Set up a checkout

Use Node.js **20.19 or newer** and the repository's declared
`pnpm@10.11.0` package manager. Native GUI tests need a desktop terminal (or a
Linux virtual display); the regular TypeScript and unit tests do not.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:types
pnpm test
```

The build compiles TypeScript to `dist/`. The package's public ESM entrypoint
is `dist/index.js`, and the CLI is `dist/cli.js`. Keep generated `dist/` and
local runtime state out of commits. `vitest.config.ts` restricts discovery to
`test/**/*.test.ts`.

## Where behavior lives

| Area | Responsibility |
| --- | --- |
| `src/cli-core.ts`, `src/cli-runner.ts`, `src/config.ts` | CLI parsing, config validation, and dispatch. |
| `src/managed.ts`, `src/control.ts`, `src/detached.ts` | Managed launch, authenticated stop, readiness, and detached-supervisor handoff. |
| `src/manager.ts` | Per-label registry, generation ordering, ownership records, and locks. |
| `src/platforms/` | Native terminal launchers and process-tree controllers. |
| `native/windows/termhelm-controller.ps1` | Windows Job Object and console controller. |
| `examples/managed-launch/`, `docker/linux/` | User-facing demo and Linux GUI acceptance fixture. |
| `scripts/verify-release.mjs` | Native release gate and package artifact validation. |

### Lifecycle rules to preserve

- A managed replacement takes label locks and authenticates the previous
  supervisor. It **never launches over an unconfirmed old process tree**.
  Ownership is bound to a label/generation and authenticated control endpoint,
  not a window title or a saved PID.
- An omitted stop override travels to the supervisor as **omitted** and
  inherits the predecessor's launch-time grace. An explicit `null` disables
  automatic force; an explicit number replaces the grace. A later finite stop
  request can shorten an active infinite wait. Supervisors built before this
  override was supported may ignore a newer client's request.
- The default managed grace is **5,000 ms**. Forced-stop confirmation is a
  separate **6,000 ms**. The derived replacement deadline adds **10,000 ms**
  for lock/launch/readiness headroom, totaling **21,000 ms** with defaults.
  The deadline begins after platform backend preflight. An explicit
  `replaceTimeoutMs` is the **entire** deadline, never extra headroom; `null`
  waits indefinitely. `shutdownDelayMs: null` also makes an omitted
  replacement deadline infinite.
- Kill and reset retain separate **3,000 ms** operation headroom (normally
  **14,000 ms** total). `kill --config` uses an explicitly configured
  `replaceTimeoutMs` as its stop deadline; an omitted kill override inherits
  the running session's grace, which may exceed the caller's deadline.
- New controllers start before readiness is awaited concurrently. A ready
  marker means the controller launched the target shell/command runner; it
  does **not** assert application health or that a port is open. The demo
  performs its health check separately. The managed launch path currently
  pauses up to 500 ms after the stop/lookup phase for OS resources to settle,
  even if no predecessor record was found; this is an actual pause, unlike
  the 10,000 ms deadline headroom.
- The detached launcher validates targets before spawning and again in the
  child. Targets and environment values travel over a short-lived versioned
  IPC channel, not command-line arguments. Private runtime files and
  authenticated control endpoints carry ownership state.
- If a multi-target launch fails, attempt rollback of already-started
  targets. A stale record is reclaimed automatically only when the control
  endpoint is gone **and** the recorded supervisor PID is dead. If ownership
  is uncertain, fail closed; `reset --force` is an operator-only recovery path.
- POSIX controllers observe process-group members and descendants that may
  have escaped the group. Escaped PID records are **diagnostic**, not authority
  to signal them. When an observed descendant remains alive, withhold the
  stopped marker. Descendants that reparent before observation remain outside
  the portable process-group guarantee.

### Completion and UI outcomes

Managed `closed` results include the close reason, `forcedTargetIds`,
`uiCloseResults`, and warnings; plain `closed` results include UI outcomes and
warnings. UI outcomes are `closed`, `preserved`, `host-managed`,
`refused-shared`, `cancelled`, or `unsupported`. `autoClose` never makes a
window title an ownership key. On macOS, a shared tab/window is refused; on
Linux, emulator-specific process handling can be host-managed. Plain macOS
retains a detached watcher so requested closure can continue after its
original caller exits.

On POSIX, a process terminated by a signal uses the conventional shell status
`128 + signal` (for example, `143` for `SIGTERM`). Package managers can format
their own lifecycle output differently: pnpm may print a generic
`ELIFECYCLE Command failed.` when pnpm itself receives a signal, or include
status 143 if it observes its child exit. TermHelm does not rewrite that
third-party output. A managed fallback shell remains within the owned process
tree but does not promise interactive line editing or job control.

## Tests and local verification

Run the portable checks before asking for native sign-off:

```sh
pnpm run build
pnpm run test:types
pnpm test
pnpm run verify:windows-helpers
pnpm run demo:managed:smoke
```

`pnpm test` runs the tracked Vitest tests; OS-specific GUI cases may skip when
not on their native host. `verify:windows-helpers` verifies packaged PowerShell
helpers, but it does **not** substitute for running the controller on Windows.
`demo:managed:smoke` checks the daemon contract without GUI terminals. The
full demo uses native windows:

```sh
pnpm run demo:managed:fresh
pnpm run demo:managed:fresh  # authenticated replacement
pnpm run demo:managed:kill
```

A Docker daemon is required for the Linux acceptance path:

```sh
pnpm run test:linux:container
```

It builds `docker/linux/Dockerfile`, starts Debian with Xvfb and xterm, runs
`fresh` twice, kills the managed label, checks ports, and executes native
Linux terminal integration tests. A container pass exercises xterm, **not**
GNOME/KDE/XFCE GUI behavior on a user's host.

### Manual platform checklist

The checklist describes what to run, **not** a claim that every platform has
passed on the current revision. Re-run affected platforms after controller,
terminal-adapter, or lifecycle changes.

| Host | Minimum checks |
| --- | --- |
| macOS | Terminal.app foreground and detached launch; second same-label replacement; kill; single-tab auto-close versus shared-tab refusal; `test/macos-terminal.manual.test.ts`. |
| Windows | `pwsh` 7 and Windows PowerShell 5.1 controller self-test; Windows Terminal and legacy Console Host; visible child console, interactive arrow keys, detached replacement/kill, Job Object drain. |
| Linux | xterm under Xvfb or desktop, then GNOME Wayland/Xorg, Konsole, and XFCE on native hosts; launch, replacement, kill, and host-specific UI outcomes. |

On Windows 11 ConPTY-backed terminals, the controller detaches from the
inherited pseudo-console, allocates a real console, creates the child with
`CREATE_NEW_CONSOLE`, then hides its own console. Plain-launched controllers
remain owned by the caller; a detached managed supervisor can outlive it.
Windows console close delivers `CTRL_CLOSE_EVENT`, which Node cannot catch as
a normal signal. Check fail-closed abandoned-supervisor recovery separately.

On macOS, UI closure uses an exact window ID and TTY, never a title. On Linux,
`x-terminal-emulator` must resolve to a verified adapter; the private wrapper
needs `bash` or `zsh`, while the target command uses the user's login shell.
Visible windows may follow a terminal host's own close/preserve policy even
when process shutdown is confirmed. Record per-target UI outcomes, any
surviving descendants, and stale authenticated state.

## Release gate

There is no hosted CI release gate. On **each target OS**, after native GUI
prerequisites are ready, run:

```sh
pnpm run verify:release
```

The script performs a frozen install, build, public type checks, the tracked
test inventory, platform helper checks, packaging and manifest validation,
installation of the tarball, and an import/CLI smoke check. On Linux, set
`TERMHELM_LINUX_GUI_TEST=1` and run with `DISPLAY` under a desktop or Xvfb.
On macOS, set `TERMHELM_MANUAL_MACOS=1`. On Windows, have both PowerShell 5.1
and PowerShell 7 available. Consult `scripts/verify-release.mjs` for the
current gate and environment requirements.

`pnpm run verify:release:headless` is useful for development but **is not
native GUI release evidence**. The Linux Docker check also does not replace
manual acceptance on GNOME, KDE, or XFCE. Before publishing, verify the
packed README's relative links resolve to the included `docs/` files, confirm
native UI/ownership outcomes, and document any platform not tested on the
current revision.
