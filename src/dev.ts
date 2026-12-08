/** Servidor local: npm run dev → http://localhost:3000/api */
import { serve } from '@hono/node-server';
import { app } from './app.js';
import { env } from './env.js';

env(); // falha cedo se o .env estiver incompleto
const port = Number(process.env['PORT'] ?? 3000);
serve({ fetch: app.fetch, port }, () => console.log(`API Finance Tracker em http://localhost:${port}/api`));
