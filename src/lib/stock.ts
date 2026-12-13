import { sql, type Area, type MovementReason } from './db';
import { ApiError } from './api';
import { ceilToContainers } from './containers';

export interface MovementInput {
  productId: number;
  area: Area;
  delta: number;
  reason: MovementReason;
  refType?: string | null;
  refId?: string | null;
  note?: string | null;
  createdBy?: string | null;
}

/** Applies a stock movement: upserts the level and writes the ledger row. */
export async function applyMovement(m: MovementInput): Promise<void> {
  await sql()`
    INSERT INTO stock_levels (product_id, area, qty, updated_at)
    VALUES (${m.productId}, ${m.area}, ${m.delta}, now())
    ON CONFLICT (product_id, area)
    DO UPDATE SET qty = stock_levels.qty + ${m.delta}, updated_at = now()`;
  await sql()`
    INSERT INTO stock_movements (product_id, area, delta, reason, ref_type, ref_id, note, created_by)
    VALUES (${m.productId}, ${m.area}, ${m.delta}, ${m.reason},
            ${m.refType ?? null}, ${m.refId ?? null}, ${m.note ?? null}, ${m.createdBy ?? null})`;
}

export async function stockLevels(area?: Area) {
  if (area) {
    return sql()`
      SELECT p.id AS product_id, p.name, p.unit, p.min_level, l.area, l.qty, l.updated_at
      FROM stock_levels l
      JOIN products p ON p.id = l.product_id
      WHERE p.active AND l.area = ${area}
      ORDER BY p.name`;
  }
  return sql()`
    SELECT p.id AS product_id, p.name, p.unit, p.min_level, l.area, l.qty, l.updated_at
    FROM stock_levels l
    JOIN products p ON p.id = l.product_id
    WHERE p.active
    ORDER BY l.area, p.name`;
}

/** Products whose total stock (across areas) is at or below their min_level. */
export async function lowStockAlerts() {
  return sql()`
    SELECT p.id AS product_id, p.name, p.unit, p.area, p.category, p.min_level,
           p.container_name, p.container_qty,
           COALESCE(SUM(l.qty), 0) AS qty
    FROM products p
    LEFT JOIN stock_levels l ON l.product_id = p.id
    WHERE p.active AND p.min_level IS NOT NULL
    GROUP BY p.id
    HAVING COALESCE(SUM(l.qty), 0) <= p.min_level
    ORDER BY COALESCE(SUM(l.qty), 0) / NULLIF(p.min_level, 0)`;
}

export interface CountInput {
  productId: number;
  qty: number; // counted total IN THE STOCK UNIT (parts summed, '!' parts excluded)
  parts?: Record<string, number> | null;
  note?: string | null;
  /**
   * Capacity of the counting container the caller converted with (bottles →
   * cl); null/absent = counted directly in the stock unit.
   */
  containerQty?: number | null;
  /**
   * «Quantidade certa»: whoever counted confirms that the stock the system
   * shows is what is really there. `qty` is ignored — the count stores the
   * level read INSIDE the transaction (after the lock), so a sale synced
   * between the page loading and the save is never undone. A negative level
   * cannot be confirmed: that product is skipped (not in the result).
   */
  confirmed?: boolean;
}

/** Note stored on confirmed counts — the discrepancy report reads it back. */
export const CONFIRMED_NOTE = 'Quantidade certa';

function sameCapacity(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) < 0.0005;
}

// Serve os dois clientes: uma página antiga tem mesmo de ser atualizada; a
// página nova atualiza-se sozinha e só falta confirmar e voltar a guardar.
const REGIME_CHANGED =
  'Nada foi guardado — atualize a página, confirme esses produtos e guarde de novo.';

/**
 * Records a batch of stock counts: stores each typed value (with per-part
 * breakdown) in stock_counts, and applies the difference to stock_levels via
 * an 'adjustment' movement. Skips the movement when nothing changed but still
 * keeps the count in the history. The product's counting-container capacity
 * at this moment is stored with the count, so the history can always be read
 * back in containers (bottles, cans…) even if the capacity is fixed later.
 *
 * Two guarantees:
 *  - Regime: `qty` only means something against the scale the caller used.
 *    Each entry says which capacity it converted with; if that is not the
 *    product's capacity now (it gained, lost or changed its container, or the
 *    caller is an old client that does not know about containers), the whole
 *    batch is refused (409) before anything is written.
 *  - Atomicity: the batch is ONE transaction. Each product row is locked
 *    first (in id order, so two phones saving at once cannot deadlock), then
 *    count, movement and level are written by a single statement that reads
 *    the level after the lock — two simultaneous counts of the same product
 *    end at the value of the last one, never at a mix of both.
 *
 * Entries with `confirmed` store the level as it is (see CountInput).
 *
 * Unknown or inactive products are skipped; the result lists what was written.
 */
export async function submitCounts(counts: CountInput[], countedBy: string | null) {
  const s = sql();
  const ids = [...new Set(counts.map((c) => c.productId))];
  const rows = (await s`
    SELECT id, name, area, container_qty FROM products
    WHERE id = ANY(${ids}::int[]) AND active`) as {
    id: number;
    name: string;
    area: Area;
    container_qty: string | null;
  }[];
  const byId = new Map(rows.map((r) => [Number(r.id), r]));

  const mismatched: string[] = [];
  const entries: { c: CountInput; area: Area; stored: number | null; qty: number }[] = [];
  for (const c of counts) {
    const product = byId.get(c.productId);
    if (!product) continue;
    const stored = product.container_qty == null ? null : Number(product.container_qty);
    if (!sameCapacity(stored, c.containerQty ?? null)) {
      mismatched.push(product.name);
      continue;
    }
    // Levels are numeric(12,3): round first so float noise (0.1 × 3) never
    // produces a phantom movement that stores as 0.000.
    entries.push({ c, area: product.area, stored, qty: Math.round(c.qty * 1000) / 1000 });
  }
  if (mismatched.length > 0) {
    throw new ApiError(
      409,
      `A forma de contar mudou em: ${[...new Set(mismatched)].join(', ')}. ${REGIME_CHANGED}`,
    );
  }
  if (entries.length === 0) return [];
  entries.sort((a, b) => a.c.productId - b.c.productId);

  // Lock + re-check of the capacity: divides by zero (aborting everything)
  // if a capacity was changed between the check above and this transaction.
  const locks = entries.map(
    (e) => s`
      SELECT 1 / (CASE WHEN container_qty IS NOT DISTINCT FROM ${e.stored}::numeric
                       THEN 1 ELSE 0 END) AS ok
      FROM products WHERE id = ${e.c.productId}::int FOR NO KEY UPDATE`,
  );
  const writes = entries.map((e) => {
    const confirmed = e.c.confirmed === true;
    const note = confirmed ? CONFIRMED_NOTE : (e.c.note ?? null);
    return s`
      WITH cur AS (
        SELECT COALESCE(SUM(qty), 0) AS qty
        FROM stock_levels WHERE product_id = ${e.c.productId}::int
      ), ins AS (
        INSERT INTO stock_counts
          (product_id, qty, parts, previous_qty, note, counted_by, container_qty)
        SELECT p.id,
               CASE WHEN ${confirmed}::boolean THEN cur.qty ELSE ${e.qty}::numeric END,
               ${e.c.parts ? JSON.stringify(e.c.parts) : null}::jsonb,
               cur.qty, ${note}::text, ${countedBy}::text, p.container_qty
        FROM products p, cur
        WHERE p.id = ${e.c.productId}::int AND p.active
          AND (NOT ${confirmed}::boolean OR cur.qty >= 0)
        RETURNING qty, previous_qty
      ), mov AS (
        INSERT INTO stock_movements
          (product_id, area, delta, reason, ref_type, note, created_by)
        SELECT ${e.c.productId}::int, ${e.area}::text, ins.qty - ins.previous_qty,
               'adjustment', 'count', ${note}::text, ${countedBy}::text
        FROM ins
        WHERE ins.qty - ins.previous_qty <> 0
      ), lvl AS (
        INSERT INTO stock_levels (product_id, area, qty, updated_at)
        SELECT ${e.c.productId}::int, ${e.area}::text, ins.qty - ins.previous_qty, now()
        FROM ins
        WHERE ins.qty - ins.previous_qty <> 0
        ON CONFLICT (product_id, area)
        DO UPDATE SET qty = stock_levels.qty + EXCLUDED.qty, updated_at = now()
      )
      SELECT qty, previous_qty FROM ins`;
  });

  let out: unknown[];
  try {
    out = await s.transaction([...locks, ...writes]);
  } catch (err) {
    if ((err as { code?: string }).code === '22012') {
      throw new ApiError(409, `A forma de contar mudou enquanto guardava. ${REGIME_CHANGED}`);
    }
    throw err;
  }

  const results: {
    product_id: number;
    qty: number;
    previous: number;
    delta: number;
    confirmed: boolean;
  }[] = [];
  entries.forEach((e, i) => {
    const written = (out[locks.length + i] as { qty: string; previous_qty: string }[] | undefined)?.[0];
    // Deactivated in the meantime, or confirmed with a negative level: nothing was written.
    if (!written) return;
    const qty = Number(written.qty);
    const previous = Number(written.previous_qty);
    results.push({
      product_id: e.c.productId,
      qty,
      previous,
      delta: Math.round((qty - previous) * 1000) / 1000,
      confirmed: e.c.confirmed === true,
    });
  });
  return results;
}

/**
 * Recalcula o min_level de cada produto a partir do consumo derivado das
 * vendas das últimas 4 semanas (receitas em sale_components + ligação direta
 * 1:1 × units_per_sale): média semanal ponderada — 70% as 2 semanas mais
 * recentes, 30% as 2 anteriores — com margem de segurança percentual
 * (app_settings 'min_level_margin_pct', default 20) e arredondado para cima.
 * Produtos com recipiente de contagem arredondam para cima a recipientes
 * inteiros (o mínimo de uma garrafa de 70 cl é 1 garrafa, nunca «0,2
 * garrafas»); os restantes, à unidade de stock.
 * Só altera produtos com consumo no período; os restantes mantêm o mínimo
 * definido à mão.
 */
export async function recomputeMinLevels(dry: boolean) {
  const marginRows = await sql()`
    SELECT value FROM app_settings WHERE key = 'min_level_margin_pct'`;
  const margin = Number(marginRows[0]?.value ?? '20');

  const rows = await sql()`
    WITH sales AS (
      SELECT si.sale_date, si.qty, si.zs_code, si.product_id AS direct_id
      FROM sale_items si
      WHERE si.sale_date >= (now() AT TIME ZONE 'Europe/Lisbon')::date - 28
    ),
    consumo AS (
      SELECT sc.product_id,
             CASE WHEN s.sale_date >= (now() AT TIME ZONE 'Europe/Lisbon')::date - 14
                  THEN 'recent' ELSE 'older' END AS half,
             SUM(s.qty * sc.qty_per_sale) AS q
      FROM sales s
      JOIN sale_components sc ON sc.zs_code = s.zs_code
      GROUP BY 1, 2
      UNION ALL
      SELECT s.direct_id,
             CASE WHEN s.sale_date >= (now() AT TIME ZONE 'Europe/Lisbon')::date - 14
                  THEN 'recent' ELSE 'older' END,
             SUM(s.qty * COALESCE(p.units_per_sale, 1))
      FROM sales s
      JOIN products p ON p.id = s.direct_id
      WHERE s.direct_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sale_components sc WHERE sc.zs_code = s.zs_code)
      GROUP BY 1, 2
    )
    SELECT c.product_id, p.name, p.min_level AS old_min,
           p.unit, p.container_name, p.container_qty,
           COALESCE(SUM(c.q) FILTER (WHERE c.half = 'recent'), 0) AS recent,
           COALESCE(SUM(c.q) FILTER (WHERE c.half = 'older'), 0) AS older
    FROM consumo c
    JOIN products p ON p.id = c.product_id AND p.active
    GROUP BY c.product_id, p.name, p.min_level, p.unit, p.container_name, p.container_qty
    ORDER BY p.name`;

  const changes: {
    id: number;
    name: string;
    old: number | null;
    novo: number;
    unit: string;
    container_name: string | null;
    container_qty: number | null;
  }[] = [];
  for (const r of rows) {
    const recent = Number(r.recent ?? 0);
    const older = Number(r.older ?? 0);
    if (recent + older <= 0) continue;
    const weekly = 0.7 * (recent / 2) + 0.3 * (older / 2);
    const containerQty = r.container_qty == null ? null : Number(r.container_qty);
    const novo = ceilToContainers(weekly * (1 + margin / 100), containerQty);
    changes.push({
      id: r.product_id as number,
      name: r.name as string,
      old: r.old_min == null ? null : Number(r.old_min),
      novo,
      unit: r.unit as string,
      container_name: (r.container_name as string | null) ?? null,
      container_qty: containerQty,
    });
  }
  if (!dry) {
    for (const c of changes) {
      await sql()`UPDATE products SET min_level = ${c.novo} WHERE id = ${c.id}`;
    }
  }
  return { margin, dry, updated: changes.length, changes };
}

export async function countHistory(opts: { productId?: number; limit: number; since?: string }) {
  return sql()`
    SELECT c.*, p.name AS product_name, p.unit, p.area, p.category, p.container_name
    FROM stock_counts c
    JOIN products p ON p.id = c.product_id
    WHERE (${opts.productId ?? null}::int IS NULL OR c.product_id = ${opts.productId ?? null})
      AND (${opts.since ?? null}::timestamptz IS NULL OR c.created_at >= ${opts.since ?? null}::timestamptz)
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT ${opts.limit}`;
}

/**
 * Movements (receções, vendas, acertos — everything except the count
 * adjustments themselves) that happened after each product's last count.
 * Powers the "locais desatualizados" warning on partial counts.
 */
export async function changesSinceLastCount(productIds: number[]) {
  if (productIds.length === 0) return [];
  return sql()`
    SELECT m.product_id, m.reason,
           SUM(m.delta) AS delta, COUNT(*) AS movements
    FROM stock_movements m
    WHERE m.product_id = ANY(${productIds})
      -- O acerto de uma correção de capacidade não muda o que foi contado.
      AND COALESCE(m.ref_type, '') NOT IN ('count', 'container_change')
      AND m.created_at > COALESCE(
        (SELECT MAX(c.created_at) FROM stock_counts c WHERE c.product_id = m.product_id),
        '1970-01-01'::timestamptz)
    GROUP BY m.product_id, m.reason
    ORDER BY m.product_id`;
}

/** Latest count per product — powers "anterior: X · date" on the counting page. */
export async function latestCounts() {
  return sql()`
    SELECT DISTINCT ON (product_id)
           product_id, qty, parts, counted_by, container_qty,
           to_char(created_at AT TIME ZONE 'Europe/Lisbon', 'YYYY-MM-DD') AS counted_on
    FROM stock_counts
    ORDER BY product_id, created_at DESC, id DESC`;
}

export async function movements(opts: {
  productId?: number;
  area?: Area;
  reason?: MovementReason;
  limit: number;
}) {
  return sql()`
    SELECT m.*, p.name AS product_name, p.unit, p.container_name, p.container_qty
    FROM stock_movements m
    JOIN products p ON p.id = m.product_id
    WHERE (${opts.productId ?? null}::int IS NULL OR m.product_id = ${opts.productId ?? null})
      AND (${opts.area ?? null}::text IS NULL OR m.area = ${opts.area ?? null})
      AND (${opts.reason ?? null}::text IS NULL OR m.reason = ${opts.reason ?? null})
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ${opts.limit}`;
}
