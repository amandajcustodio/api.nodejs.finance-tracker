/**
 * Categorias aprendidas: quando o usuário troca a categoria de um lançamento importado
 * (ex.: "CREDITO DE SALARIO CNPJ 0457..." → Salário), os próximos lançamentos com a mesma
 * descrição já entram nessa categoria, e os que ainda estão em "Importado" mudam na hora.
 * A "regra" é o próprio histórico: o lançamento importado mais recente com a mesma
 * descrição normalizada e categoria diferente de "Importado".
 */
import { and, desc, eq, isNotNull, ne } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/client.js';
import { expenses, incomes } from '../db/schema.js';

export type EntryKind = 'expense' | 'income';

/**
 * Descrição sem números, datas, CNPJ, parcelas e pontuação:
 * "CREDITO DE SALARIO   CNPJ 0457..." → "CREDITO DE SALARIO CNPJ";
 * "COMPRA CARTAO DEB MC 18/12 SUPERF" → "COMPRA CARTAO DEB MC SUPERF"; "LOJA X (10x)" → "LOJA X".
 */
export function descriptionKey(description: string | null | undefined): string | null {
  const key = (description ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\(\d+X\)/g, ' ')
    .replace(/\bPARC(ELA)?\.?\s*\d+\s*(\/|DE)\s*\d+\b/g, ' ')
    .replace(/[^A-Z]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return key.length >= 3 ? key : null;
}

const tableOf = (kind: EntryKind) => (kind === 'expense' ? expenses : incomes);

/** Mapa descrição normalizada → categoria escolhida pelo usuário (a escolha mais recente vale). */
export async function learnedCategories(tx: DbOrTx, userId: string, kind: EntryKind, importedCategoryId: string) {
  const t = tableOf(kind);
  const rows = await tx
    .select({ name: t.name, category_id: t.category_id })
    .from(t)
    .where(and(eq(t.user_id, userId), isNotNull(t.external_id), ne(t.category_id, importedCategoryId)))
    .orderBy(desc(t.updated_at));
  const map = new Map<string, string>();
  for (const r of rows) {
    const key = descriptionKey(r.name);
    if (key && r.category_id && !map.has(key)) map.set(key, r.category_id);
  }
  return map;
}

/**
 * O usuário trocou a categoria de um lançamento importado: os outros importados com a mesma
 * descrição que ainda estão em "Importado" passam para a mesma categoria. Devolve quantos mudaram.
 */
export async function applyLearnedCategory(
  tx: DbOrTx,
  userId: string,
  kind: EntryKind,
  name: string,
  categoryId: string,
  importedCategoryId: string,
): Promise<number> {
  const key = descriptionKey(name);
  if (!key || categoryId === importedCategoryId) return 0;
  const t = tableOf(kind);
  const pending = await tx
    .select({ id: t.id, name: t.name })
    .from(t)
    .where(and(eq(t.user_id, userId), isNotNull(t.external_id), eq(t.category_id, importedCategoryId)));
  let changed = 0;
  for (const row of pending) {
    if (descriptionKey(row.name) !== key) continue;
    await tx.update(t).set({ category_id: categoryId, updated_at: new Date() }).where(eq(t.id, row.id));
    changed++;
  }
  return changed;
}

/** Passa os importados que ainda estão em "Importado" para a categoria aprendida, se houver. */
export async function applyAllLearned(tx: DbOrTx, userId: string, kind: EntryKind, importedCategoryId: string) {
  const learned = await learnedCategories(tx, userId, kind, importedCategoryId);
  if (!learned.size) return 0;
  const t = tableOf(kind);
  const pending = await tx
    .select({ id: t.id, name: t.name })
    .from(t)
    .where(and(eq(t.user_id, userId), isNotNull(t.external_id), eq(t.category_id, importedCategoryId)));
  let changed = 0;
  for (const row of pending) {
    const category = learned.get(descriptionKey(row.name) ?? '');
    if (!category) continue;
    await tx.update(t).set({ category_id: category, updated_at: new Date() }).where(eq(t.id, row.id));
    changed++;
  }
  return changed;
}
