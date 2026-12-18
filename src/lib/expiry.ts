import { ApiError } from './api';

/**
 * Datas de validade de um produto (products.expiry_dates): opcionais, só para
 * acompanhar o que está a chegar ao fim — não mexem no stock. Guardam-se como
 * texto «AAAA-MM-DD», por ordem, sem repetidas, no máximo três (lotes
 * diferentes na prateleira). A mesma regra está na base de dados (CHECK
 * products_expiry_dates).
 */
export const MAX_EXPIRY_DATES = 3;

function isRealDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000 || y > 2100) return false;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Valida `expiry_dates` vindo de um pedido. null ou lista vazia = sem datas. */
export function parseExpiryDates(raw: unknown): string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.some((d) => typeof d !== 'string')) {
    throw new ApiError(400, '"expiry_dates" must be an array of "YYYY-MM-DD" strings or null');
  }
  const dates = [...new Set((raw as string[]).map((d) => d.trim()).filter(Boolean))].sort();
  const bad = dates.find((d) => !isRealDate(d));
  if (bad !== undefined) throw new ApiError(400, `"expiry_dates": «${bad}» is not a valid date (YYYY-MM-DD)`);
  if (dates.length > MAX_EXPIRY_DATES) {
    throw new ApiError(400, `"expiry_dates" takes at most ${MAX_EXPIRY_DATES} dates`);
  }
  return dates.length > 0 ? dates : null;
}
