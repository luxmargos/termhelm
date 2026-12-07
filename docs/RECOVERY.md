# Recovering managed-session state

Start with the normal [kill and reset commands](../README.md#stopping-and-recovering-sessions).
A stale endpoint, window title, or saved PID alone does **not** prove that a
managed process tree is dead. Never remove state while any related managed
session, supervisor, sidecar, or workload is still running.

## Normal recovery

1. Try `termhelm kill --label "<SESSION_LABEL>"` with the same `--label-scope`
   and `--project-root` used at launch. A kill without a shutdown-grace
   override inherits the running session's setting. A supervisor from an
   older TermHelm version may ignore an override supplied by a newer client.
2. If the supervisor is gone, a later same-label launch or kill normally
   reclaims its abandoned state **only after** the control endpoint is gone
   and its recorded supervisor PID is dead.
3. If the record remains, use `termhelm reset --label "<SESSION_LABEL>"`
   with the correct scope. The command refuses a reachable supervisor. Use
   `--force` only if you have independently confirmed that the supervisor
   **and the entire managed workload** have stopped; this bypasses a PID
   liveness check, not the live control-endpoint check.

If a stop needs more time than the caller allows, use a larger
`killManagedTerminalWindows(..., { timeoutMs })` from Node.js or an explicit
`replaceTimeoutMs` in the config supplied to `termhelm kill --config`. That
operation deadline is separate from the grace before force. A replacement
never launches over an old process tree whose shutdown is unconfirmed.

## State from affected POSIX 0.2.4 builds

The 0.2.4 POSIX wrapper could lose its sanitized finalizer payload when a
Terminal window closed with `SIGHUP`. Its owned process group might already
be gone without an authoritative `stopped` or `failed` marker. A later
same-label launch correctly fails closed. Updated builds hand sanitized
finalizer state to a detached watcher before target readiness, allowing it to
confirm process-group absence and reclaim the session record, socket, and
directory.

State **already left** by an affected build cannot be reclaimed from a stale
socket, saved PID, or `runner-complete` file alone. First stop **all**
TermHelm managed sessions for the current user and verify no managed
supervisor, POSIX sidecar, or owned workload remains. Only after that check,
on macOS or Linux, may an operator remove the affected version-2 user runtime
directory:

```sh
runtime_directory="/tmp/termhelm-$(id -u)-v2"
# Inspect this exact path and confirm no TermHelm workload is alive before proceeding.
rm -rf -- "$runtime_directory"
```

**Do not run the removal command while any managed label for that user is
active.** Prefer authenticated `kill` or safe `reset` whenever possible; this
manual procedure is a last resort for already-unconfirmable state. It does
not apply to Windows runtime directories.
