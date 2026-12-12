import { ApiError } from './api';

/**
 * Recipiente de contagem de um produto (products.container_name +
 * container_qty): o que a equipa conta e vê (Garrafa, Lata, Balde…), com a
 * capacidade NA UNIDADE DE STOCK. Os dois campos andam sempre juntos.
 */
export interface ContainerPair {
  name: string | null;
  qty: number | null;
}

/** Valida e normaliza o par vindo de um pedido (ambos ou nenhum; capacidade > 0). */
export function parseContainer(nameRaw: unknown, qtyRaw: unknown): ContainerPair {
  const name =
    typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim().slice(0, 40) : null;
  let qty: number | null = null;
  if (qtyRaw !== null && qtyRaw !== undefined && qtyRaw !== '') {
    const n = typeof qtyRaw === 'string' ? Number(qtyRaw.replace(',', '.')) : qtyRaw;
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new ApiError(400, '"container_qty" must be a number');
    }
    qty = Math.round(n * 1000) / 1000;
    if (!(qty > 0)) throw new ApiError(400, '"container_qty" must be > 0');
  }
  if ((name === null) !== (qty === null)) {
    throw new ApiError(400, 'container_name and container_qty must be set together');
  }
  return { name, qty };
}

/**
 * Campos de contagem com multiplicador («Embalagens*50»: cada unidade escrita
 * vale 50 unidades de stock). Não podem coexistir com um recipiente: num
 * produto com recipiente o que se escreve já são recipientes, e o
 * multiplicador seria aplicado por cima da capacidade (2 × 50 × 50). A mesma
 * regra está na base de dados (CHECK products_container_no_multiplier).
 */
export function partsHaveMultiplier(parts: unknown): boolean {
  return (
    Array.isArray(parts) &&
    parts.some((p) => typeof p === 'string' && /\*\d+(?:[.,]\d+)?$/.test(p.trim()))
  );
}

/** Valida `count_parts` vindo de um pedido: lista de textos, ou null. */
export function parseCountParts(raw: unknown): string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.some((p) => typeof p !== 'string')) {
    throw new ApiError(400, '"count_parts" must be an array of strings or null');
  }
  const parts = (raw as string[]).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

/** Arredonda um mínimo para cima até um número inteiro de recipientes. */
export function ceilToContainers(raw: number, containerQty: number | null): number {
  if (!containerQty || !(containerQty > 0)) return Math.ceil(raw);
  const n = Math.ceil(raw / containerQty - 1e-9);
  return Math.round(Math.max(n, 1) * containerQty * 1000) / 1000;
}
