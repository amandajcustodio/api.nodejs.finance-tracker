/**
 * Sessões:
 *  - Access token: JWT HS256 de 15 min, em cookie httpOnly + Secure + SameSite=Strict.
 *  - Refresh token: valor aleatório de 256 bits, em cookie httpOnly restrito a /api/auth,
 *    guardado no banco apenas como SHA-256. É rotacionado a cada uso; reutilizar um
 *    token já rotacionado revoga TODAS as sessões do usuário (detecção de roubo).
 *  - A cada requisição a sessão é conferida no banco, então logout/exclusão de conta
 *    têm efeito imediato.
 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { jwtVerify, SignJWT } from 'jose';
import { db } from '../db/client.js';
import { sessions, users } from '../db/schema.js';
import { env, isProd } from '../env.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { unauthorized } from '../lib/errors.js';

const ACCESS_TTL_S = 15 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;

const names = () =>
  isProd()
    ? { access: '__Host-ff_at', refresh: '__Secure-ff_rt' }
    : { access: 'ff_at', refresh: 'ff_rt' };

const secret = () => Buffer.from(env().JWT_SECRET, 'base64');

async function signAccess(userId: string, sessionId: string): Promise<string> {
  return new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setIssuer('financeflow')
    .setAudience('financeflow-api')
    .setExpirationTime(`${ACCESS_TTL_S}s`)
    .sign(secret());
}

function writeCookies(c: Context, access: string, refresh: string): void {
  const secure = isProd();
  setCookie(c, names().access, access, {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: '/',
    maxAge: ACCESS_TTL_S,
  });
  setCookie(c, names().refresh, refresh, {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: '/api/auth',
    maxAge: REFRESH_TTL_S,
  });
}

export function clearCookies(c: Context): void {
  deleteCookie(c, names().access, { path: '/', secure: isProd() });
  deleteCookie(c, names().refresh, { path: '/api/auth', secure: isProd() });
}

export async function startSession(c: Context, userId: string): Promise<void> {
  const refresh = randomToken();
  const [row] = await db()
    .insert(sessions)
    .values({
      user_id: userId,
      token_hash: sha256(refresh),
      expires_at: new Date(Date.now() + REFRESH_TTL_S * 1000),
      user_agent: c.req.header('user-agent')?.slice(0, 300) ?? null,
    })
    .returning({ id: sessions.id });
  writeCookies(c, await signAccess(userId, row.id), refresh);
}

export async function rotateSession(c: Context): Promise<string> {
  const presented = getCookie(c, names().refresh);
  if (!presented) throw unauthorized();
  const hash = sha256(presented);

  const result = await db().transaction(async (tx): Promise<{ reused: string } | { userId: string }> => {
    const [current] = await tx.select().from(sessions).where(eq(sessions.token_hash, hash)).for('update');
    if (!current) throw unauthorized();

    // Token já usado: possível roubo. A revogação geral acontece FORA desta transação,
    // senão o erro lançado aqui desfaria a própria revogação.
    if (current.revoked_at) return { reused: current.user_id };
    if (current.expires_at < new Date()) throw unauthorized('Sessão expirada.');

    const [user] = await tx.select().from(users).where(eq(users.id, current.user_id));
    if (!user || !user.active || user.deleted_at) throw unauthorized();

    await tx.update(sessions).set({ revoked_at: new Date() }).where(eq(sessions.id, current.id));
    const refresh = randomToken();
    const [next] = await tx
      .insert(sessions)
      .values({
        user_id: user.id,
        token_hash: sha256(refresh),
        expires_at: current.expires_at, // não estende a vida máxima da sessão
        user_agent: current.user_agent,
      })
      .returning({ id: sessions.id });
    writeCookies(c, await signAccess(user.id, next.id), refresh);
    return { userId: user.id };
  });

  if ('reused' in result) {
    await db()
      .update(sessions)
      .set({ revoked_at: new Date() })
      .where(and(eq(sessions.user_id, result.reused), isNull(sessions.revoked_at)));
    clearCookies(c);
    throw unauthorized('Sessão inválida. Entre novamente.');
  }
  return result.userId;
}

export async function endSession(c: Context): Promise<void> {
  const presented = getCookie(c, names().refresh);
  if (presented) {
    await db().update(sessions).set({ revoked_at: new Date() }).where(eq(sessions.token_hash, sha256(presented)));
  }
  clearCookies(c);
}

export async function revokeAllSessions(userId: string, exceptSessionId?: string): Promise<void> {
  const rows = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.user_id, userId), isNull(sessions.revoked_at)));
  for (const row of rows) {
    if (row.id !== exceptSessionId) {
      await db().update(sessions).set({ revoked_at: new Date() }).where(eq(sessions.id, row.id));
    }
  }
}

/** Valida o access token e confirma no banco que a sessão e o usuário seguem ativos. */
export async function authenticate(c: Context): Promise<{ userId: string; sessionId: string }> {
  const token = getCookie(c, names().access);
  if (!token) throw unauthorized();
  let userId: string;
  let sessionId: string;
  try {
    const { payload } = await jwtVerify(token, secret(), {
      issuer: 'financeflow',
      audience: 'financeflow-api',
      algorithms: ['HS256'],
    });
    userId = String(payload.sub);
    sessionId = String(payload['sid']);
  } catch {
    throw unauthorized('Sessão expirada.');
  }
  const [row] = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.user_id))
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.user_id, userId),
        isNull(sessions.revoked_at),
        gt(sessions.expires_at, new Date()),
        eq(users.active, true),
        isNull(users.deleted_at),
      ),
    );
  if (!row) throw unauthorized('Sessão encerrada.');
  return { userId, sessionId };
}
