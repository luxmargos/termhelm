export function demoEnvironment() {
  return {
    TERMHELM_DEMO_API_PORT: process.env.TERMHELM_DEMO_API_PORT ?? '43801',
    TERMHELM_DEMO_WEB_PORT: process.env.TERMHELM_DEMO_WEB_PORT ?? '43802',
    TERMHELM_DEMO_EVENT_PORT: process.env.TERMHELM_DEMO_EVENT_PORT ?? '43803'
  };
}

async function waitForHealthy(name, url, deadline, log) {
  let lastError = 'not started';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(Math.min(2_000, Math.max(1, deadline - Date.now())))
      });
      const body = await response.json();
      if (response.ok && body.status === 'ok') {
        log(`[demo-health] ${name} healthy: ${JSON.stringify(body)}`);
        return;
      }
      lastError = `${response.status} ${JSON.stringify(body)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
  }
  throw new Error(`${name} did not become healthy: ${lastError}`);
}

export async function checkDemoHealth(
  environment = demoEnvironment(),
  { timeoutMs = 30_000, log = console.log } = {}
) {
  const endpoints = [
    ['api', `http://127.0.0.1:${environment.TERMHELM_DEMO_API_PORT}/health`],
    ['web', `http://127.0.0.1:${environment.TERMHELM_DEMO_WEB_PORT}/health`],
    ['events', `http://127.0.0.1:${environment.TERMHELM_DEMO_EVENT_PORT}/health`]
  ];
  const deadline = Date.now() + timeoutMs;
  await Promise.all(endpoints.map(([name, url]) => waitForHealthy(name, url, deadline, log)));

  const timeResponse = await fetch(
    `http://127.0.0.1:${environment.TERMHELM_DEMO_API_PORT}/api/time`,
    { signal: AbortSignal.timeout(Math.min(2_000, Math.max(1, deadline - Date.now()))) }
  );
  if (!timeResponse.ok) throw new Error(`Demo API time endpoint returned ${timeResponse.status}.`);
  const time = await timeResponse.json();
  log(`[demo-health] managed services are ready: ${JSON.stringify(time)}`);
  return time;
}
