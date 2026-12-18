import { ApiError } from './api';

/**
 * Subcategoria de um produto (products.subcategory): texto livre, opcional,
 * que arruma os produtos dentro da categoria (Economato › Loiça, Limpeza,
 * WC…). É só arrumação — a categoria continua a ser a que conta para tudo o
 * resto (ordem das listas, regras de vendas, encomendas).
 */
export function cleanSubcategory(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new ApiError(400, '"subcategory" must be a string or null');
  const text = raw.trim().replace(/\s+/g, ' ');
  if (text.length > 40) throw new ApiError(400, '"subcategory" takes at most 40 characters');
  return text || null;
}
