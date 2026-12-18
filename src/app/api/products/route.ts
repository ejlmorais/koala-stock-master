import { sql, isArea } from '@/lib/db';
import { withApi, readJson, requireString, ApiError } from '@/lib/api';
import { parseContainer, parseCountParts, partsHaveMultiplier } from '@/lib/containers';
import { parseExpiryDates } from '@/lib/expiry';
import { cleanSubcategory } from '@/lib/subcategory';

export const GET = withApi(async (req) => {
  const area = req.nextUrl.searchParams.get('area');
  const includeInactive = req.nextUrl.searchParams.get('all') === 'true';
  const rows = await sql()`
    SELECT p.*, COALESCE(SUM(l.qty), 0) AS total_qty
    FROM products p
    LEFT JOIN stock_levels l ON l.product_id = p.id
    WHERE (${includeInactive} OR p.active)
      AND (${area}::text IS NULL OR p.area = ${area})
    GROUP BY p.id
    ORDER BY p.area, p.name`;
  return { products: rows };
});

export const POST = withApi(async (req) => {
  const body = await readJson(req);
  const name = requireString(body.name, 'name');
  const area = body.area ?? 'bar';
  if (!isArea(area)) throw new ApiError(400, 'area must be "bar" or "kitchen"');
  const container = parseContainer(body.container_name, body.container_qty);
  const parts =
    body.count_parts === undefined || body.count_parts === null
      ? null
      : parseCountParts(body.count_parts);
  // Com recipiente, a capacidade já converte o que se escreve: um campo com
  // multiplicador aplicava-a duas vezes.
  if (container.qty !== null && partsHaveMultiplier(parts)) {
    throw new ApiError(
      400,
      'count_parts cannot carry a *N multiplier on a product with a counting container',
    );
  }
  const expiry =
    body.expiry_dates === undefined ? null : parseExpiryDates(body.expiry_dates);
  const rows = await sql()`
    INSERT INTO products (name, unit, area, zonesoft_name, units_per_sale, min_level,
                          category, supplier, price_net, iva, notes, count_parts, pack_size, packaging,
                          container_name, container_qty, expiry_dates, subcategory)
    VALUES (${name}, ${(body.unit as string) ?? 'un'}, ${area},
            ${(body.zonesoft_name as string) ?? null},
            ${(body.units_per_sale as number) ?? 1},
            ${(body.min_level as number) ?? null},
            ${(body.category as string) ?? null},
            ${(body.supplier as string) ?? null},
            ${(body.price_net as number) ?? null},
            ${(body.iva as number) ?? null},
            ${(body.notes as string) ?? null},
            ${parts}::text[],
            ${(body.pack_size as number) ?? 1},
            ${body.packaging ? JSON.stringify(body.packaging) : null}::jsonb,
            ${container.name}, ${container.qty}, ${expiry}::text[],
            ${cleanSubcategory(body.subcategory)})
    ON CONFLICT (name) DO NOTHING
    RETURNING *`;
  if (!rows[0]) throw new ApiError(422, `Já existe um produto chamado «${name}» (pode estar desativado).`);
  return { product: rows[0] };
});

export const OPTIONS = withApi(async () => ({}));
