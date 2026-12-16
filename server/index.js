// Server entry point: bootstrap accounts if needed, then listen.

import { loadConfig, ensureAccounts, ensureDataDir } from '../shared/config.js';
import { createApp } from './app.js';

export async function startServer(config, log = console.log) {
  ensureDataDir(config);
  await ensureAccounts(config, log);
  const app = createApp({ config });
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(config.port, () => resolve(instance));
    instance.on('error', reject);
  });
  log(`OrbitPay server listening on http://localhost:${config.port}`);
  log(`Dashboard: http://localhost:${config.port}/`);
  return server;
}

// Run directly: `node server/index.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  startServer(config).catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
