import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

describe('managed-launch examples', () => {
  it('publishes detached fresh, foreground, kill, and non-GUI smoke scripts with all fixtures', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts).toMatchObject({
      'demo:managed:fresh': expect.stringContaining('examples/managed-launch/fresh.mjs'),
      'demo:managed:foreground': expect.stringContaining('examples/managed-launch/supervisor.mjs'),
      'demo:managed:kill': expect.stringContaining('examples/managed-launch/kill.mjs'),
      'demo:managed:check': expect.stringContaining('examples/managed-launch/monitor.mjs'),
      'demo:managed:watch': expect.stringContaining('examples/managed-launch/watch.mjs'),
      'demo:managed:smoke': expect.stringContaining('examples/managed-launch/smoke.mjs')
    });
    for (const path of [
      'examples/managed-launch/fresh.mjs',
      'examples/managed-launch/session.mjs',
      'examples/managed-launch/supervisor.mjs',
      'examples/managed-launch/monitor.mjs',
      'examples/managed-launch/health.mjs',
      'examples/managed-launch/watch.mjs',
      'examples/managed-launch/kill.mjs',
      'examples/managed-launch/daemons/api-server.mjs',
      'examples/managed-launch/daemons/web-server.mjs',
      'examples/managed-launch/daemons/event-server.mjs',
      'examples/managed-launch/daemons/worker.mjs',
      'examples/managed-launch/daemons/worker-child.mjs'
    ]) {
      expect(existsSync(path), path).toBe(true);
    }
    expect(readFileSync('examples/managed-launch/fresh.mjs', 'utf8')).toContain(
      'launchDetachedManagedTerminalWindows'
    );
    expect(readFileSync('examples/managed-launch/supervisor.mjs', 'utf8')).toContain(
      'launchManagedTerminalWindows'
    );
  });

  it('starts every mock daemon, checks health, and drains the worker tree', () => {
    const output = execFileSync(process.execPath, ['examples/managed-launch/smoke.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000
    });
    expect(output).toContain('[demo-smoke] all mock daemons and health checks passed');
    expect(output).toContain('[demo-health] managed services are ready');
  });

  it('returns from fresh after detached readiness and a health check without opening another window', async () => {
    const launch = vi.fn(async () => ({ label: 'demo', sessionId: 'session-1' }));
    const check = vi.fn(async () => ({}));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const environment = {
      TERMHELM_DEMO_API_PORT: '43801',
      TERMHELM_DEMO_WEB_PORT: '43802',
      TERMHELM_DEMO_EVENT_PORT: '43803'
    };
    vi.doMock('../dist/index.js', () => ({
      launchDetachedManagedTerminalWindows: launch,
      posixShellQuote: (value: string) => value,
      windowsCmdQuote: (value: string) => value
    }));
    vi.doMock('../examples/managed-launch/health.mjs', () => ({
      demoEnvironment: () => environment,
      checkDemoHealth: check
    }));
    try {
      await import('../examples/managed-launch/fresh.mjs');
      expect(launch).toHaveBeenCalledOnce();
      expect(check).toHaveBeenCalledWith(environment);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('health check passed'));
    } finally {
      vi.doUnmock('../dist/index.js');
      vi.doUnmock('../examples/managed-launch/health.mjs');
      vi.resetModules();
      log.mockRestore();
    }
  });
});
