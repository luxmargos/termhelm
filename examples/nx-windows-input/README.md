# Windows Nx input reproduction

Use Windows Terminal to compare the same four Nx `dev` tasks with direct and termhelm-managed launch. Each task prints its own log stream and exits after five minutes by default. The fixture uses the `pnpm run` → `node --env-file-if-exists=.env --run` → `nx run-many` path.

## Run the comparison

Build termhelm from the repository root with `pnpm run build` using the root project's pinned pnpm. Put Node `24.14.1` and pnpm `11.15.1` on `PATH` for the fixture. It reuses Nx `23.1.1` from `examples/nx-sandbox/node_modules` by default. To choose another installed version, pass its `node_modules/.bin` directory via `--nx-bin-dir`. Nx caches and managed terminal state for the run live inside this fixture.

Run the following commands from the repository root in separate Windows Terminal sessions.

```powershell
node examples/nx-windows-input/launch.mjs --backend=direct
node examples/nx-windows-input/launch.mjs --backend=foreground
```

Repeat with `--nx-bin-dir='<installed Nx 23.1.0 workspace>/node_modules/.bin'` on both commands. Record whether the Nx TUI appears, then try `?`, the arrow keys, `Space`, and `1` or `2` while task logs advance. Try `Ctrl+C` after checking the other keys. Use `--tui` as a diagnostic when the default TUI is suppressed. `--stream` is available for a startup check in a terminal without a TTY.

## Change one condition

- `--readers=1` and `--readers=2` enable Vite-style `readline` listeners in one or two task descendants, four seconds after startup. `--reader-delay-ms=12000` allows more time to test the keys before the listeners attach.
- `--readers=2 --isolate-child-stdin` redirects only the selected task descendants' stdin. Their logs and the outer Nx stdin follow the same paths as before.
- `--backend=detached` tests detached supervision. `--second-target` opens a second termhelm-managed window running a synthetic log producer.

Every managed run gets a short state directory under `.state`, a project-scoped label, and a generated config. In a separate shell, `node examples/nx-windows-input/launch.mjs --stop=<run ID>` verifies the run's state directory and uses that private state to stop its managed session. The launcher prints the exact command. For a direct run, use `Ctrl+C` in its own terminal or press `q` after the tasks stop at `--duration-ms`.

## Evidence

The launcher prints the run path under `.runs`. `run.json` records the selected command conditions and pnpm version. `nx-process.json` records the actual Nx process ID, Node and Nx versions, terminal size and TTY state without reading stdin. Project JSONL files record startup, the reader state and any bytes consumed by the optional listeners. They store byte counts without recording the entered text.

## Reproduced input contention

In the following pair, open `?` before the two simulated Vite readers start, then try to dismiss Help with `Esc` and move with `↓`. In the first run, watch for a task's `stdin reader enabled` log and the corresponding `reader-started` and `input-consumed` events. In the second run, the two readers' stdin handles are isolated and Help, navigation, and log selection continue to respond.

```powershell
node examples/nx-windows-input/launch.mjs --backend=foreground --readers=2 --reader-delay-ms=15000 --tui
node examples/nx-windows-input/launch.mjs --backend=foreground --readers=2 --reader-delay-ms=15000 --tui --isolate-child-stdin
```

With Node `24.14.1` and pnpm `11.15.1`, the fixture reproduced lost input with both Nx `23.1.0` and `23.1.1`. This occurred in a direct Windows pseudoconsole and in a foreground managed Windows console. In the managed `23.1.0` run, the Help screen opened before the readers started. It stayed open after they started, even as the task durations advanced. Task telemetry recorded bytes consumed by the readers. When the child stdin handles were isolated, the managed TUI responded to `?`, `Esc`, `↓`, `Space`, `1`, and `2` while logs continued. The comparison used the Windows console input and screen buffers. A manual Windows Terminal check of the isolated `23.1.0` run also confirmed the shortcuts and `Ctrl+C` shutdown.

On Windows Nx can pass its console stdin to `nx:run-commands` descendants. A Vite server launched with a TTY on stdin binds its own shortcut reader, which can take input from the same console that Nx uses for its TUI. For the x-free-docs launch, scope the workaround to the Windows `node --run dev` subprocesses of `xfe-client` and `testbed-client` in `tools/scripts/run-host-application.mjs`. Give only those subprocesses `stdio: ['ignore', 'inherit', 'inherit']`. Nx keeps its input and both Vite log streams stay visible. Vite's local keyboard shortcuts are unavailable in those subprocesses.
