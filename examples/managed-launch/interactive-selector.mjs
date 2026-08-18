#!/usr/bin/env node
// Realistic `nx`-style interactive task selector.
//
// This mimics what `nx`'s interactive run mode does: display a list of
// "tasks" and let the user navigate with the arrow keys, pressing
// Enter to select one. It uses Node's readline in raw keypress mode,
// which is the same code path that `@inquirer/prompts`, `inquirer`,
// `jest --watch`, `nodemon`, `npm`, etc. use to receive arrow keys.
//
// On Windows, this only works when the console's input mode includes
// ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200). Without that bit, the console
// delivers arrow keys as Windows extended scan codes (`\xE0\x48` for
// Up, `\xE0\x50` for Down) instead of ANSI escape sequences (`\x1b[A`
// for Up, `\x1b[B` for Down), and `keypress` silently drops them.
//
// If TERMHELM_INTERACTIVE_LOG is set, the script appends a one-line
// record of every key event it observes so an automated test can
// verify it actually saw VT sequences and not scan codes.

import { createInterface, emitKeypressEvents } from 'node:readline';
import { appendFileSync } from 'node:fs';

const tasks = [
  { id: 'api', label: 'Build API (Fastify)' },
  { id: 'web', label: 'Build Web (Webpack)' },
  { id: 'events', label: 'Build Events (WebSocket)' },
  { id: 'worker', label: 'Build Worker (BullMQ)' },
  { id: 'mobile', label: 'Build Mobile (Expo)' }
];

const logPath = process.env.TERMHELM_INTERACTIVE_LOG ?? '';
const autoSelectAfterMs = Number(process.env.TERMHELM_INTERACTIVE_AUTO_SELECT_MS ?? 0);
if (logPath) {
  try { appendFileSync(logPath, ''); } catch { /* logging remains best-effort */ }
}

function logKey(event, kind) {
  if (!logPath) return;
  try {
    appendFileSync(
      logPath,
      JSON.stringify({
        kind,
        name: event.name ?? null,
        sequence: event.sequence ?? null,
        ctrl: Boolean(event.ctrl),
        shift: Boolean(event.shift),
        meta: Boolean(event.meta),
        at: new Date().toISOString()
      }) + '\n'
    );
  } catch { /* the log file is best-effort observability */ }
}

let selectedIndex = 0;

function render() {
  // VT output: clear the screen, move the cursor home, and redraw.
  process.stdout.write('\x1b[2J\x1b[H');
  process.stdout.write('\x1b[1mSelect a project to run\x1b[0m (arrow keys + Enter):\r\n\r\n');
  for (let index = 0; index < tasks.length; index += 1) {
    const cursor = index === selectedIndex ? '\x1b[36m❯\x1b[0m ' : '  ';
    process.stdout.write(`${cursor}${tasks[index].label}\r\n`);
  }
  process.stdout.write('\r\n\x1b[2m(Enter to run, Ctrl+C to cancel)\x1b[0m');
}

function selectAndExit() {
  process.stdout.write(`\r\n\x1b[32m✓ selected ${tasks[selectedIndex].id}\x1b[0m\r\n`);
  process.exit(0);
}

if (!process.stdin.isTTY) {
  // Refuse to silently no-op: the user's issue was that arrow keys
  // "weren't respondable", which only matters when the input is a real
  // console. Surface a loud error so a non-interactive smoke run
  // doesn't pass by accident.
  console.error('[interactive-selector] stdin is not a TTY; refusing to run.');
  process.exit(2);
}

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
emitKeypressEvents(process.stdin, rl);
process.stdin.setRawMode(true);
process.stdin.resume();

render();

process.stdin.on('keypress', (sequence, key) => {
  if (!key) return;
  logKey({ sequence, ctrl: key.ctrl, shift: key.shift, meta: key.meta, name: key.name }, 'key');
  if (key.ctrl && key.name === 'c') {
    logKey({ ctrl: true, name: 'c' }, 'sigint');
    process.stdout.write('\r\n\x1b[31mcancelled\x1b[0m\r\n');
    process.exit(130);
  }
  if (key.name === 'up') {
    selectedIndex = (selectedIndex - 1 + tasks.length) % tasks.length;
    render();
    return;
  }
  if (key.name === 'down') {
    selectedIndex = (selectedIndex + 1) % tasks.length;
    render();
    return;
  }
  if (key.name === 'return') {
    selectAndExit();
    return;
  }
  if (key.name === 'escape' || (key.ctrl && key.name === 'd')) {
    process.stdout.write('\r\n\x1b[31mcancelled\x1b[0m\r\n');
    process.exit(130);
  }
});

if (autoSelectAfterMs > 0) {
  setTimeout(selectAndExit, autoSelectAfterMs).unref();
}