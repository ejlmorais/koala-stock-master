import { sql, isArea } from '@/lib/db';
import { withApi, readJson, ApiError } from '@/lib/api';
import { parseContainer, parseCountParts, partsHaveMultiplier } from '@/lib/containers';
import { parseExpiryDates } from '@/lib/expiry';
import { cleanSubcategory } from '@/lib/subcategory';

async function getProduct(id: number) {
  const rows = await sql()`
    SELECT p.*, COALESCE(SUM(l.qty), 0) AS total_qty
    FROM products p
    LEFT JOIN stock_levels l ON l.product_id = p.id
    WHERE p.id = ${id}
    GROUP BY p.id`;
  if (!rows[0]) throw new ApiError(404, `product ${id} not found`);
  return rows[0];
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export const GET = withApi(async (_req, params) => {
  return { product: await getProduct(Number(params.id)) };
});

/**
 * PATCH /api/products/:id — campos ausentes do corpo ficam como estão.
 *
 * Recipiente de contagem (container_name + container_qty, capacidade na
 * unidade de stock). Mudar a capacidade de um produto que já tem recipiente
 * NUNCA é implícito — o corpo tem de dizer qual das duas coisas aconteceu:
 *
 *  - `rescale_from: <capacidade antiga>` — «a capacidade estava errada». O
 *    que a equipa contou foram recipientes, por isso a ÚLTIMA CONTAGEM passa
 *    a valer o mesmo nº de recipientes na capacidade nova: o stock muda só
 *    nessa parte (o que entrou e saiu depois dela — vendas pelas receitas,
 *    receções — já estava na unidade certa). Salvo se vierem neste pedido,
 *    também o ponto de encomenda, a embalagem de compra (pack_size e
 *    packaging.units_per_inner, quando são múltiplos inteiros da capacidade
 *    antiga) e o preço por unidade de stock (para o preço por recipiente
 *    ficar igual) são convertidos. Só se aceita quando a última contagem foi
 *    MESMO feita com a capacidade antiga (senão não há nada a corrigir: 422,
 *    use keep_units). `rescale_from` tem de ser a capacidade gravada: um
 *    formulário desatualizado (ou um pedido repetido) recebe 409 em vez de
 *    converter segunda vez ou ao contrário.
 *  - `keep_units: true` — «o formato mudou». Nada é convertido: as
 *    quantidades ficam como estão na unidade de stock.
 *
 * Campos de contagem com multiplicador (`Embalagens*50`) não podem coexistir
 * com um recipiente (a capacidade seria aplicada duas vezes): 400.
 *
 * `subcategory`: texto livre que arruma os produtos dentro da categoria
 * (Economato › Loiça, Limpeza, WC…); null ou "" retira-a.
 *
 * `expiry_dates`: lista de «AAAA-MM-DD» (máx. 3) que substitui a que lá está;
 * null ou [] apaga. Só para acompanhar validades — não mexe no stock.
 */
export const PATCH = withApi(async (req, params) => {
  const id = Number(params.id);
  const current = await getProduct(id);
  const body = await readJson(req);
  if (body.area !== undefined && !isArea(body.area)) {
    throw new ApiError(400, 'area must be "bar" or "kitchen"');
  }

  // Os dois campos do recipiente andam juntos; quem só manda um herda o
  // outro do produto, e o par resultante é validado.
  const touchesContainer = body.container_name !== undefined || body.container_qty !== undefined;
  const container = touchesContainer
    ? parseContainer(
        body.container_name !== undefined ? body.container_name : current.container_name,
        body.container_qty !== undefined ? body.container_qty : current.container_qty,
      )
    : null;
  const oldCq = current.container_qty == null ? null : Number(current.container_qty);
  const newCq = container ? container.qty : oldCq;

  const partsProvided = body.count_parts !== undefined;
  const parts = partsProvided ? parseCountParts(body.count_parts) : null;
  if (newCq !== null && partsHaveMultiplier(partsProvided ? parts : current.count_parts)) {
    throw new ApiError(
      400,
      'count_parts cannot carry a *N multiplier on a product with a counting container',
    );
  }

  const capacityChanged =
    touchesContainer && oldCq !== null && oldCq > 0 && newCq !== null && newCq !== oldCq;
  let rescale: { from: number; to: number } | null = null;
  if (capacityChanged) {
    const hasFrom = body.rescale_from !== undefined && body.rescale_from !== null;
    const keepUnits = body.keep_units === true;
    if (hasFrom === keepUnits) {
      throw new ApiError(
        400,
        'changing container_qty needs exactly one of "rescale_from" (capacity was wrong) or "keep_units": true (format changed)',
      );
    }
    if (hasFrom) {
      const from = Number(body.rescale_from);
      if (!Number.isFinite(from) || round3(from) !== oldCq) {
        throw new ApiError(409, `container capacity is ${oldCq}, not ${body.rescale_from}`);
      }
      // Prova de que alguém contou recipientes com a capacidade errada: a
      // última contagem foi feita com ela. Sem isso (o recipiente acabou de
      // ser posto, ou a última contagem foi na unidade de stock) converter
      // multiplicava quantidades que nunca estiveram erradas.
      const last = await sql()`
        SELECT container_qty FROM stock_counts WHERE product_id = ${id}
        ORDER BY created_at DESC, id DESC LIMIT 1`;
      const lastCq = last[0]?.container_qty == null ? null : Number(last[0].container_qty);
      if (lastCq === null || Math.abs(lastCq - (oldCq as number)) >= 0.0005) {
        throw new ApiError(
          422,
          `Ainda não há nenhuma contagem feita com a capacidade de ${oldCq} ${current.unit}, ` +
            'por isso não há nada a converter. Escolha «O formato mudou» (as quantidades ficam como estão).',
        );
      }
      rescale = { from: oldCq as number, to: newCq as number };
    }
  }

  // Artigos dos fornecedores: { aviludo: {code,name,qty?,pack?} | […], makro: … }.
  // qty = quanto entra no stock (na unidade do produto) por 1 unidade
  // encomendada desse artigo; pack = nome dessa unidade («Pack (5 sacos)»).
  // Substitui o objeto inteiro.
  const aliasesProvided = body.supplier_aliases !== undefined;
  const aliases = aliasesProvided ? cleanAliases(body.supplier_aliases) : null;

  // Datas de validade («AAAA-MM-DD», no máximo três): só para acompanhar, não
  // mexem no stock. Substitui a lista inteira; null ou [] apaga.
  const expiryProvided = body.expiry_dates !== undefined;
  const expiry = expiryProvided ? parseExpiryDates(body.expiry_dates) : null;

  const minProvided = body.min_level !== undefined;
  const packProvided = body.pack_size !== undefined && body.pack_size !== null;
  const packagingProvided = body.packaging !== undefined;
  const priceProvided = body.price_net !== undefined;
  const scale = rescale !== null;
  const from = rescale?.from ?? 1;
  const to = rescale?.to ?? 1;

  const s = sql();
  const update = s`
    UPDATE products SET
      name = COALESCE(${(body.name as string) ?? null}, name),
      unit = COALESCE(${(body.unit as string) ?? null}, unit),
      area = COALESCE(${(body.area as string) ?? null}, area),
      zonesoft_name = CASE WHEN ${body.zonesoft_name !== undefined}
                           THEN ${(body.zonesoft_name as string) ?? null} ELSE zonesoft_name END,
      units_per_sale = COALESCE(${(body.units_per_sale as number) ?? null}, units_per_sale),
      min_level = CASE WHEN ${minProvided}
                       THEN ${(body.min_level as number) ?? null}
                       WHEN ${scale}
                       THEN round(min_level * ${to}::numeric / ${from}::numeric, 3)
                       ELSE min_level END,
      category = CASE WHEN ${body.category !== undefined}
                      THEN ${(body.category as string) ?? null} ELSE category END,
      subcategory = CASE WHEN ${body.subcategory !== undefined}
                         THEN ${cleanSubcategory(body.subcategory)} ELSE subcategory END,
      supplier = CASE WHEN ${body.supplier !== undefined}
                      THEN ${(body.supplier as string) ?? null} ELSE supplier END,
      price_net = CASE WHEN ${priceProvided}
                       THEN ${(body.price_net as number) ?? null}
                       WHEN ${scale}
                       THEN round(price_net * ${from}::numeric / ${to}::numeric, 6)
                       ELSE price_net END,
      iva = CASE WHEN ${body.iva !== undefined}
                 THEN ${(body.iva as number) ?? null} ELSE iva END,
      notes = CASE WHEN ${body.notes !== undefined}
                   THEN ${(body.notes as string) ?? null} ELSE notes END,
      supplier_aliases = CASE WHEN ${aliasesProvided}
                              THEN ${aliases ? JSON.stringify(aliases) : null}::jsonb
                              ELSE supplier_aliases END,
      count_parts = CASE WHEN ${partsProvided} THEN ${parts}::text[] ELSE count_parts END,
      pack_size = CASE WHEN ${packProvided}
                       THEN ${(body.pack_size as number) ?? null}
                       WHEN ${scale} AND pack_size >= ${from}::numeric
                            AND pack_size / ${from}::numeric = round(pack_size / ${from}::numeric)
                       THEN round(pack_size / ${from}::numeric * ${to}::numeric, 3)
                       ELSE pack_size END,
      packaging = CASE WHEN ${packagingProvided}
                       THEN ${body.packaging ? JSON.stringify(body.packaging) : null}::jsonb
                       WHEN ${scale} AND jsonb_typeof(packaging -> 'units_per_inner') = 'number'
                            AND (packaging ->> 'units_per_inner')::numeric >= ${from}::numeric
                            AND (packaging ->> 'units_per_inner')::numeric / ${from}::numeric
                                = round((packaging ->> 'units_per_inner')::numeric / ${from}::numeric)
                       THEN jsonb_set(
                              packaging, '{units_per_inner}',
                              to_jsonb(round((packaging ->> 'units_per_inner')::numeric
                                             / ${from}::numeric * ${to}::numeric, 3)::float8))
                       ELSE packaging END,
      container_name = CASE WHEN ${touchesContainer}
                            THEN ${container?.name ?? null} ELSE container_name END,
      container_qty = CASE WHEN ${touchesContainer}
                           THEN ${container?.qty ?? null}::numeric ELSE container_qty END,
      expiry_dates = CASE WHEN ${expiryProvided} THEN ${expiry}::text[] ELSE expiry_dates END,
      active = COALESCE(${(body.active as boolean) ?? null}, active)
    WHERE id = ${id}
      -- Quem mexe no recipiente só grava se a capacidade ainda for a que leu
      -- (outro pedido pode tê-la corrigido entretanto).
      AND (NOT ${touchesContainer} OR container_qty IS NOT DISTINCT FROM ${oldCq}::numeric)
    RETURNING id`;

  try {
    if (!rescale) {
      const written = await update;
      if (written.length === 0) {
        throw new ApiError(409, 'container capacity was changed by another request');
      }
    } else {
      const note =
        `Capacidade do recipiente corrigida: ${rescale.from} → ${rescale.to} ${current.unit} ` +
        `(a última contagem mantém o número de recipientes)`;
      const by = typeof body.changed_by === 'string' ? body.changed_by.slice(0, 80) : null;
      // Tudo ou nada, e uma só vez: a primeira instrução tranca o produto e
      // divide por zero (abortando tudo) se a capacidade gravada já não for a
      // de partida — é o que impede dois pedidos iguais, a chegar ao mesmo
      // tempo, de converterem o stock duas vezes.
      await s.transaction([
        s`
          SELECT 1 / (CASE WHEN container_qty = ${rescale.from}::numeric THEN 1 ELSE 0 END) AS ok
          FROM products WHERE id = ${id} FOR NO KEY UPDATE`,
        update,
        // A diferença é só a da última contagem: contagem × (nova ÷ antiga) −
        // contagem, no livro de movimentos e no stock da área do produto. A
        // própria contagem passa a dizer o mesmo nº de recipientes na
        // capacidade nova (é isso que «estava errada» quer dizer) — assim o
        // «anterior» não muda e uma segunda correção (ou desfazer esta) parte
        // de uma contagem feita com a capacidade gravada.
        s`
          WITH lc AS (
            SELECT id, qty FROM stock_counts WHERE product_id = ${id}
            ORDER BY created_at DESC, id DESC LIMIT 1
          ), d AS (
            SELECT round(lc.qty * ${rescale.to}::numeric / ${rescale.from}::numeric, 3) - lc.qty AS delta
            FROM lc
          ), cnt AS (
            UPDATE stock_counts c
            SET qty = round(c.qty * ${rescale.to}::numeric / ${rescale.from}::numeric, 3),
                container_qty = ${rescale.to}::numeric,
                note = btrim(COALESCE(c.note, '') || ' ' || ${`[capacidade corrigida: ${rescale.from} → ${rescale.to}]`}::text)
            FROM lc WHERE c.id = lc.id
          ), mov AS (
            INSERT INTO stock_movements (product_id, area, delta, reason, ref_type, note, created_by)
            SELECT ${id}::int, ${current.area}::text, d.delta, 'adjustment', 'container_change', ${note}, ${by}
            FROM d WHERE d.delta <> 0
          )
          INSERT INTO stock_levels (product_id, area, qty, updated_at)
          SELECT ${id}::int, ${current.area}::text, d.delta, now()
          FROM d WHERE d.delta <> 0
          ON CONFLICT (product_id, area)
          DO UPDATE SET qty = stock_levels.qty + EXCLUDED.qty, updated_at = now()`,
      ]);
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === '22012') {
      throw new ApiError(409, 'container capacity was changed by another request');
    }
    if (code === '23514') {
      // CHECK da tabela (recipiente incompleto, ou multiplicador com recipiente).
      throw new ApiError(400, 'product violates a container rule (see products constraints)');
    }
    if (code === '23505') {
      // 422 e não 409: na app, 409 numa edição quer dizer «alterado noutro sítio».
      const constraint = String((err as { constraint?: string }).constraint ?? '');
      throw new ApiError(
        422,
        constraint.includes('zonesoft')
          ? 'Esse artigo do Zonesoft já está ligado a outro produto.'
          : 'Já existe outro produto com este nome (pode estar desativado).',
      );
    }
    throw err;
  }
  return { product: await getProduct(id) };
});

export const DELETE = withApi(async (_req, params) => {
  const id = Number(params.id);
  await getProduct(id);
  // Soft delete: keeps movement and sales history intact.
  await sql()`UPDATE products SET active = false WHERE id = ${id}`;
  return { ok: true };
});

export const OPTIONS = withApi(async () => ({}));

type AliasEntry = { code?: string; name?: string; qty?: number; pack?: string };

/** Valida supplier_aliases (ver PATCH). null/{} apaga. */
function cleanAliases(raw: unknown): Record<string, AliasEntry | AliasEntry[]> | null {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'supplier_aliases must be an object { source: entry | entry[] }');
  }
  const out: Record<string, AliasEntry | AliasEntry[]> = {};
  for (const [source, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z0-9_-]{1,30}$/.test(source)) throw new ApiError(400, `invalid alias source «${source}»`);
    const list = (Array.isArray(value) ? value : [value]).map((v) => {
      if (!v || typeof v !== 'object') throw new ApiError(400, `invalid alias entry for ${source}`);
      const e = v as Record<string, unknown>;
      const entry: AliasEntry = {};
      if (e.code != null && String(e.code).trim()) entry.code = String(e.code).trim().slice(0, 40);
      if (e.name != null && String(e.name).trim()) entry.name = String(e.name).trim().slice(0, 200);
      if (e.qty != null) {
        const q = Number(e.qty);
        if (!Number.isFinite(q) || q <= 0) throw new ApiError(400, `alias qty must be > 0 (${source})`);
        entry.qty = Math.round(q * 1000) / 1000;
      }
      if (e.pack != null && String(e.pack).trim()) entry.pack = String(e.pack).trim().slice(0, 60);
      if (!entry.code && !entry.name) throw new ApiError(400, `alias for ${source} needs code or name`);
      return entry;
    });
    if (list.length > 0) out[source] = list.length === 1 ? list[0] : list;
  }
  return Object.keys(out).length > 0 ? out : null;
}
