import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Windows tests run synchronous PowerShell ACL probes as well as native controllers.
    ...(process.platform === 'win32' ? { fileParallelism: false, testTimeout: 20_000 } : {})
  }
});
