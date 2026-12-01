import type { MiddlewareHandler } from 'hono';
import { authenticate } from '../auth/session.js';
import { env } from '../env.js';
import { HttpError } from '../lib/errors.js';
import type { AppEnv } from './types.js';

/** Exige sessão válida e injeta userId/sessionId no contexto. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { userId, sessionId } = await authenticate(c);
  c.set('userId', userId);
  c.set('sessionId', sessionId);
  await next();
};

/**
 * Proteção CSRF (defesa em profundidade, além do SameSite=Strict):
 * requisições que alteram dados precisam vir de uma origem conhecida E trazer
 * o header X-Requested-With, que formulários/links de outros sites não conseguem enviar.
 */
export const csrfGuard: MiddlewareHandler = async (c, next) => {
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || c.req.path.startsWith('/api/cron/')) {
    return next();
  }
  const allowed = env()
    .APP_ORIGINS.split(',')
    .map((o) => o.trim().replace(/\/$/, ''));
  const origin = c.req.header('origin');
  const fetchSite = c.req.header('sec-fetch-site');
  const originOk = origin ? allowed.includes(origin) : fetchSite === 'same-origin';
  if (!originOk || c.req.header('x-requested-with') !== 'FinanceFlow') {
    throw new HttpError(403, 'Origem da requisição não permitida.', 'CSRF');
  }
  return next();
};
