import { z } from 'zod';

export const uuid = z.uuid('id inválido');
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data deve estar no formato AAAA-MM-DD');
export const name = (max: number) => z.string().trim().min(1, 'obrigatório').max(max);
export const amount = z
  .number()
  .finite()
  .positive('deve ser maior que zero')
  .max(999_999_999.99)
  .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, 'máximo de 2 casas decimais');
export const signedAmount = z.number().finite().min(-999_999_999.99).max(999_999_999.99);
export const day = z.number().int().min(1).max(31);
export const entryType = z.enum(['one_time', 'installment', 'fixed']);
export const frequency = z.enum(['monthly', 'bimonthly', 'quarterly', 'semiannually', 'annually']);
export const scope = z.enum(['current', 'current_and_next', 'current_and_previous', 'all']);
export const investmentType = z.enum([
  'fixed_income',
  'treasury',
  'stocks',
  'reits',
  'funds',
  'crypto',
  'pension',
  'savings',
  'other',
]);
export const investmentIndexer = z.enum(['cdi', 'selic', 'ipca', 'prefixed']);
export const investmentLiquidity = z.enum(['daily', 'd_plus', 'at_maturity']);
export const investmentRisk = z.enum(['low', 'medium', 'high']);
export const investmentMovementType = z.enum(['contribution', 'withdrawal', 'income']);
/** Quantidade de cotas/ações/moedas (até 8 casas decimais). */
export const quantity = z.number().finite().positive('deve ser maior que zero').max(1e15);
export const notes = z.string().trim().max(2000).nullable();
