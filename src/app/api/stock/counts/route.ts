import { withApi } from '@/lib/api';
import { countHistory } from '@/lib/stock';

/**
 * GET /api/stock/counts?product_id=&limit=&since= — counting history, newest
 * first. `since` (ISO date/time) keeps only counts from then on; with it the
 * limit can go up to 3000 (a full count is ~250 rows).
 */
export const GET = withApi(async (req) => {
  const q = req.nextUrl.searchParams;
  const productId = q.get('product_id') ? Number(q.get('product_id')) : undefined;
  const sinceRaw = q.get('since');
  const since = sinceRaw && Number.isFinite(Date.parse(sinceRaw)) ? sinceRaw : undefined;
  const limit = Math.min(Number(q.get('limit') ?? 100) || 100, since ? 3000 : 500);
  return { counts: await countHistory({ productId, limit, since }) };
});

export const OPTIONS = withApi(async () => ({}));
