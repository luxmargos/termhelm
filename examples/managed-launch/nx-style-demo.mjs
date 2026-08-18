#!/usr/bin/env node
// Realistic `nx`-style demo: launches the interactive task selector
// through termhelm so the user can verify that arrow keys actually
// navigate the menu inside a real native terminal window.
//
// This is the manual counterpart to the automated console-mode check
// in test/windows-virtual-terminal.test.ts. Run it once after building
// (`pnpm run build`) and confirm that pressing Up/Down moves the
// `❯` cursor and pressing Enter selects the highlighted task.
//
// If arrow keys silently do nothing in the launched terminal window,
// ENABLE_VIRTUAL_TERMINAL_INPUT is not set on that console and the
// PowerShell controller's EnableChildVirtualTerminal path did not run.

import { fileURLToPath } from 'node:url';
import {
  launchTerminalWindows,
  posixShellQuote,
  windowsCmdQuote
} from '../../dist/index.js';

const quote = process.platform === 'win32' ? windowsCmdQuote : posixShellQuote;
const script = fileURLToPath(new URL('./interactive-selector.mjs', import.meta.url));
const command = `${quote(process.execPath)} ${quote(script)}`;

console.log('[demo-nx] launching the nx-style interactive task selector');
console.log('[demo-nx] use Up/Down to move the cursor, Enter to select, Ctrl+C to cancel');

const session = launchTerminalWindows(
  [{
    title: 'termhelm-demo-nx-style',
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    command,
    exitMessage: '[demo-nx] selector closed'
  }],
  { autoClose: true, exitAfterCommand: false }
);

const result = await session.closed;
console.log('[demo-nx] selector session ended');
for (const outcome of result.uiCloseResults) {
  console.log(`[demo-nx] ui outcome: ${outcome.targetId} ${outcome.outcome}`);
}
for (const warning of result.warnings) {
  console.log(`[demo-nx] warning: ${warning}`);
}