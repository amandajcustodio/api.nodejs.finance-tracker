import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../env.js';
import * as schema from './schema.js';

export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

let instance: Db | undefined;

/**
 * Conexão reaproveitada entre invocações "quentes" da função serverless.
 * Use a connection string *pooled* do Neon (host com "-pooler"); por isso
 * `prepare: false` e poucas conexões por instância.
 */
/** Usado apenas pelos testes (banco em memória). */
export function setDbForTests(instanceForTests: unknown): void {
  instance = instanceForTests as Db;
}

export function db(): Db {
  if (!instance) {
    const client = postgres(env().DATABASE_URL, {
      ssl: 'require',
      max: 3,
      idle_timeout: 20,
      connect_timeout: 10,
      prepare: false,
    });
    instance = drizzle(client, { schema });
  }
  return instance;
}
