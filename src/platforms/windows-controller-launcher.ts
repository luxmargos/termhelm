import { spawnSync } from 'node:child_process';

// The controller must outlive the managed supervisor if the supervisor crashes.
// This detached Node process keeps its non-detached PowerShell child alive until it exits.
const [executable, ...args] = process.argv.slice(2);
if (executable === undefined) throw new Error('The Windows controller launcher requires a PowerShell executable.');

const controller = spawnSync(executable, args, {
  stdio: ['ignore', 'ignore', 'inherit'],
  windowsHide: true
});
if (controller.error) throw controller.error;
process.exitCode = controller.status ?? 1;
