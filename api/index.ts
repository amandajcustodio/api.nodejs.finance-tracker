/** Entrada da função serverless na Vercel. Todas as rotas /api/* chegam aqui (ver vercel.json). */
import { handle } from 'hono/vercel';
import { app } from '../src/app.js';

const handler = handle(app);

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
