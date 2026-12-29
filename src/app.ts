import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { ZodError } from 'zod';
import { csrfGuard, requireAuth } from './http/middleware.js';
import type { AppEnv } from './http/types.js';
import { HttpError } from './lib/errors.js';
import { authRoutes } from './routes/auth.js';
import { cronRoutes } from './routes/cron.js';
import { expenseRoutes, incomeRoutes } from './routes/entries.js';
import { integrationRoutes } from './routes/integrations.js';
import { investmentGoalRoutes, investmentRoutes, investmentTargetRoutes } from './routes/investments.js';
import { eventRoutes, holderRoutes } from './routes/planning.js';
import { pushRoutes } from './routes/push.js';
import { bankRoutes, categoryRoutes, creditCardRoutes } from './routes/registry.js';
import { bootstrapRoute, transactionRoutes } from './routes/transactions.js';
import { userRoutes } from './routes/users.js';

export const app = new Hono<AppEnv>().basePath('/api');

app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
    xFrameOptions: 'DENY',
    referrerPolicy: 'no-referrer',
    crossOriginResourcePolicy: 'same-origin',
  }),
);
app.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store'); // dados financeiros nunca ficam em cache
});
app.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ message: 'Requisição muito grande.' }, 413) }));
app.use('*', csrfGuard);

app.get('/health', (c) => c.json({ ok: true }));

// Públicas
app.route('/auth', authRoutes);
app.route('/cron', cronRoutes);

// Autenticadas
const priv = new Hono<AppEnv>();
priv.use('*', requireAuth);
priv.route('/bootstrap', bootstrapRoute);
priv.route('/users', userRoutes);
priv.route('/banks', bankRoutes);
priv.route('/categories', categoryRoutes);
priv.route('/credit-cards', creditCardRoutes);
priv.route('/expenses', expenseRoutes);
priv.route('/incomes', incomeRoutes);
priv.route('/transactions', transactionRoutes);
priv.route('/investments', investmentRoutes);
priv.route('/investment-goals', investmentGoalRoutes);
priv.route('/investment-targets', investmentTargetRoutes);
priv.route('/holders', holderRoutes);
priv.route('/events', eventRoutes);
priv.route('/integrations', integrationRoutes);
priv.route('/push', pushRoutes);
app.route('/', priv);

app.notFound((c) => c.json({ message: 'Rota não encontrada.' }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ message: err.message, code: err.code }, err.status);
  }
  if (err instanceof ZodError) {
    return c.json({ message: err.issues[0]?.message ?? 'Dados inválidos.', code: 'BAD_REQUEST' }, 400);
  }
  const pg = (err as { cause?: { code?: string } }).cause ?? (err as { code?: string });
  if (pg?.code === '23505') return c.json({ message: 'Registro duplicado.', code: 'CONFLICT' }, 409);
  if (pg?.code === '23503') {
    return c.json({ message: 'Registro em uso por outros dados.', code: 'CONFLICT' }, 409);
  }
  if (pg?.code === '23514') return c.json({ message: 'Dados inválidos.', code: 'BAD_REQUEST' }, 400);
  // Não expõe detalhes internos ao cliente; registra só o necessário.
  console.error('[api] erro inesperado', c.req.method, c.req.path, (err as Error).name, (err as Error).message);
  return c.json({ message: 'Erro interno. Tente novamente.' }, 500);
});
