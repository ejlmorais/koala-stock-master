import { withApi, readJson, ApiError } from '@/lib/api';
import { submitCounts, latestCounts, type CountInput } from '@/lib/stock';

/**
 * POST /api/stock/count — batch counting session.
 * { counted_by?, counts: [{ product_id, qty, parts?, note?, container_qty?, confirmed? }] }
 *
 * `qty` is ALWAYS in the product's stock unit. `container_qty` is the capacity
 * of the counting container the caller used to convert what was typed
 * (bottles → cl); null or absent when it counted directly in the stock unit.
 * It must match the product as it is now: if the product gained, lost or
 * changed its container in the meantime, the numbers were typed against
 * another scale, the whole batch is refused with 409 and nothing is written.
 *
 * `confirmed: true` = «Quantidade certa»: `qty` is ignored and the count
 * stores the stock level as it is at that moment (no movement, delta 0).
 *
 * The batch is one transaction: every entry stores a stock_counts history row
 * and adjusts the level, or none does. `counted` lists the rows written.
 */
export const POST = withApi(async (req) => {
  const body = await readJson(req);
  if (!Array.isArray(body.counts) || body.counts.length === 0) {
    throw new ApiError(400, '"counts" must be a non-empty array');
  }
  const counts: CountInput[] = (body.counts as Record<string, unknown>[]).map((c, i) => {
    const productId = Number(c?.product_id);
    const confirmed = c?.confirmed === true;
    const qty = confirmed ? 0 : Number(c?.qty);
    if (!Number.isInteger(productId) || !Number.isFinite(qty) || qty < 0) {
      throw new ApiError(400, `counts[${i}] needs product_id and a qty >= 0`);
    }
    let containerQty: number | null = null;
    if (c.container_qty !== undefined && c.container_qty !== null) {
      containerQty = Number(c.container_qty);
      if (!Number.isFinite(containerQty) || containerQty <= 0) {
        throw new ApiError(400, `counts[${i}].container_qty must be a number > 0 or null`);
      }
    }
    return {
      productId,
      qty,
      parts: (c.parts as Record<string, number>) ?? null,
      note: (c.note as string) ?? null,
      containerQty,
      confirmed,
    };
  });
  const results = await submitCounts(counts, (body.counted_by as string) ?? null);
  return { counted: results };
});

/** GET /api/stock/count — latest count per product (for "anterior: X"). */
export const GET = withApi(async () => {
  return { latest: await latestCounts() };
});

export const OPTIONS = withApi(async () => ({}));
