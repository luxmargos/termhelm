# Managed-launch examples

This demo models a local-development `fresh` workflow without containers or external services.

The default `fresh` flow uses `launchDetachedManagedTerminalWindows()`:

1. The npm launcher starts or replaces four managed terminal/process trees.
2. A hidden detached supervisor retains authenticated lifecycle ownership.
3. `fresh.mjs` waits for managed readiness, checks service health in the invoking terminal, and exits so a following npm script can run.

The managed targets are:

- HTTP API server
- Web server with an API dependency
- Server-sent-event heartbeat service
- Worker parent with a child worker process

All targets use a project-scoped label and `autoClose: true`. Re-running the fresh command authenticates the existing supervisor, shuts down every old process tree, closes completed tabs, and launches a replacement session without opening a separate supervisor terminal.
The four old daemon windows close on replacement; each `fresh` command returns
after its health check. The check does not create another terminal window.

```sh
pnpm run demo:managed:fresh
# Run it again to exercise detached same-label replacement.
pnpm run demo:managed:fresh
pnpm run demo:managed:kill
```

Check the running services once or watch their status in the current terminal:

```sh
pnpm run demo:managed:check
pnpm run demo:managed:watch
```

`watch` reports changes every five seconds. Press Ctrl+C to stop watching; the
managed daemons continue running. `kill` stops the managed session using the
same shutdown timing configured for `fresh`.

Because `demo:managed:fresh` exits after readiness and health checks, it can participate in an npm chain:

```sh
pnpm run demo:managed:fresh && node ./your-next-script.mjs
```

To compare the original long-running foreground behavior, run:

```sh
pnpm run demo:managed:foreground
# In another shell:
pnpm run demo:managed:kill
```

`demo:managed:foreground` calls `launchManagedTerminalWindows()` directly and intentionally remains alive until the managed session stops.

A non-GUI daemon contract check is also available:

```sh
pnpm run demo:managed:smoke
```

### Nx-style interactive test

Use the native-terminal interactive fixture to manually verify the Windows
arrow-key path:

```sh
pnpm run demo:nx-style
```

A visible terminal opens with a project/task selector. Press **Up** and
**Down** to move the `❯` cursor, **Enter** to select, or **Ctrl+C** to cancel.
This fixture intentionally uses Node's `readline` raw keypress API—the same
input path used by Nx-adjacent interactive tooling such as inquirer, jest
watch mode, and task runners. The dedicated `examples/nx-sandbox/` project
contains the Nx dependency for the continuous parallel demo below; replace the
command in `nx-style-demo.mjs` with your project's `pnpm exec nx ...` command
when testing a real workspace.

The automated Windows smoke is `test/windows-virtual-terminal.test.ts`; it
runs the same selector with an automatic selection so it does not require a
physical keyboard. The arrow-key behavior itself is best verified manually
with `pnpm run demo:nx-style`.

### Continuous Nx parallel run

To run a continuous parallel workflow in a plain native terminal without any
additional setup, use:

```sh
pnpm run demo:nx:parallel
```

The plain version owns the terminal only through the current launcher process.
For a detached managed version with authenticated replacement, use:

```sh
pnpm run demo:nx:parallel:managed
```

Re-running the managed version replaces the previous project-scoped session.
Stop it with the command printed by the demo, or with:

```sh
node dist/cli.js kill \
  --label termhelm-nx-parallel-continuous \
  --label-scope project \
  --project-root examples/nx-sandbox
```

By default both demos use the dedicated `examples/nx-sandbox/` project. That
project contains its own `package.json`, `pnpm-lock.yaml`, `nx.json`, three
project files, and continuous `dev` targets. Its local Nx dependency is
installed automatically when needed; Nx is not included in TermHelm's root
`package.json`.

The launched terminal runs the real Nx CLI with this command:

```text
nx run-many -t dev -p nx-project1 nx-project2 nx-project3 --parallel=3 --nxBail
```

The sandbox is separate from the TermHelm package and can be deleted and
reinstalled independently.

To run the real Nx package in another existing workspace instead, specify the
workspace and command. In PowerShell:

```powershell
$env:TERMHELM_NX_WORKSPACE = 'C:\work\my-nx-workspace'
$env:TERMHELM_NX_COMMAND = 'pnpm exec nx run-many --target=serve --parallel'
pnpm run demo:nx:parallel
```

In a POSIX shell:

```sh
TERMHELM_NX_WORKSPACE=/work/my-nx-workspace \
TERMHELM_NX_COMMAND='pnpm exec nx run-many --target=serve --parallel' \
pnpm run demo:nx:parallel
```

The plain launcher waits while the parallel target processes continue to
run. The managed launcher returns after readiness because its detached
supervisor owns the process tree. In both versions, press `Ctrl+C` inside the
launched terminal to stop the workflow. A small runner prints the exact
command and workspace, reports spawn/non-zero-exit failures, and waits for
Enter before closing so a bad workspace or missing Nx binary cannot disappear
immediately. The terminal is intentionally preserved afterward
(`exitAfterCommand: false`) so you can inspect the final Nx output.
The command can also be changed to your workspace's exact continuous target,
for example:

```sh
pnpm exec nx run-many --target=serve --projects=api,web --parallel=2
```

Default loopback ports are `43801`, `43802`, and `43803`. Override them with `TERMHELM_DEMO_API_PORT`, `TERMHELM_DEMO_WEB_PORT`, and `TERMHELM_DEMO_EVENT_PORT`.
