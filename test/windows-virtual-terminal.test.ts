// Realistic Windows integration test for the nx-style interactive example.
// The selector uses Node readline raw keypress mode, the same interaction
// path used by nx/inquirer/jest-watch-style CLIs. The companion manual demo
// (`pnpm run demo:nx-style`) is the definitive arrow-key check because an
// automated test cannot reliably synthesize a physical keypress in a native
// console window without GUI automation.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launchWindowsTerminalController } from '../src/platforms/windows.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'termhelm-vt-test-'));
  temporaryDirectories.push(path);
  return path;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50
    });
  }
});

describe.skipIf(process.platform !== 'win32')(
  'Windows interactive task-selector end-to-end through termhelm',
  () => {
    it('launches the nx-style selector and lets readline complete without forcing it', () => {
      const directory = temporaryDirectory();
      const logPath = join(directory, 'keylog.jsonl');
      const selectorPath = join(
        process.cwd(),
        'examples',
        'managed-launch',
        'interactive-selector.mjs'
      );
      const command = [process.execPath, selectorPath]
        .map(segment => `"${String(segment).replace(/"/g, '""')}"`)
        .join(' ');

      const controller = launchWindowsTerminalController(
        {
          title: 'termhelm nx-style selector smoke',
          cwd: directory,
          command,
          env: {
            TERMHELM_INTERACTIVE_LOG: logPath,
            // Select the first task automatically so CI does not need a
            // physical keyboard. Manual arrow-key behavior is covered by
            // `pnpm run demo:nx-style`.
            TERMHELM_INTERACTIVE_AUTO_SELECT_MS: '750'
          }
        },
        { exitAfterCommand: true, closeWaitTimeoutMs: 6_000 },
        { gracefulShutdownMs: 1_500, stateDirectory: join(directory, 'state') }
      );

      expect(controller.waitUntilReady(15_000)).toBe(true);
      expect(controller.waitUntilStopped(25_000)).toBe(true);
      expect(controller.wasForced()).toBe(false);
      expect(existsSync(logPath)).toBe(true);
      expect(readFileSync(logPath, 'utf8')).toBe('');

      controller.dispose();
    }, 40_000);
  }
);