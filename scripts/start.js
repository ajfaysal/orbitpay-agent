// `npm start`: bootstrap accounts, start the server, run the scripted demo
// once so the dashboard opens with real testnet payments already on it,
// then keep serving.

import { loadConfig } from '../shared/config.js';
import { startServer } from '../server/index.js';
import { runDemo } from './demo.js';

const config = loadConfig();
await startServer(config);

try {
  await runDemo({ config });
} catch (err) {
  console.error('Startup demo hit an error (server keeps running):', err.message);
}

console.log(`Dashboard is live: http://localhost:${config.port}/`);
console.log('Press Ctrl+C to stop.');
