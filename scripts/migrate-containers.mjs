#!/usr/bin/env node
/**
 * Migração «recipientes de contagem» (pedido do Emanuel, 10/12/2026).
 *
 * 9 espirituosas passam a contar-se e a ver-se em garrafas, e 34 produtos de
 * Mercearia + Saco de Gelo em embalagens (lata, frasco, balde…). O stock
 * continua guardado na unidade de stock (cl, g, kg, L) — é nela que as
 * receitas descontam as vendas. O que este script faz, numa só transação:
 *
 *  1. Recipiente + capacidade em cada produto (PLAN). Os campos de contagem
 *     das espirituosas e da Maionese saem (passa a haver um só número).
 *  2. Stock dos produtos cuja ÚLTIMA CONTAGEM foi escrita em embalagens num
 *     campo de g/cl/kg/L («8» latas de atum guardadas como 8 g): o stock é
 *     convertido para a unidade verdadeira (8 × 785 = 6280 g). A conversão é
 *     ancorada na contagem — o que entrou ou saiu depois dela já estava na
 *     unidade certa (receções) ou é corrigido pela receita (ponto 3).
 *     Fica no histórico uma linha de contagem «convertida» (1 s depois da
 *     contagem real, para a data da contagem não mudar) e um movimento de
 *     acerto com a diferença.
 *  3. Receitas que estavam na escala errada (0,09 «kg» de atum num produto
 *     em gramas → 90 g). Vendas e refeições do staff já descontadas depois
 *     da última contagem são reescritas na escala nova.
 *  4. Pontos de encomenda: passam a recipientes inteiros (o mínimo de uma
 *     garrafa nunca é «0,04 garrafas»).
 *  5. Cópia de segurança de tudo o que é alterado, na tabela
 *     container_migration_backup, dentro da mesma transação.
 *
 * Uso:
 *   node scripts/migrate-containers.mjs                 plano (só leitura)
 *   node scripts/migrate-containers.mjs --rehearse      executa tudo e DESFAZ (prova o SQL)
 *   node scripts/migrate-containers.mjs --apply --expect=<impressão do plano>
 *
 * Só corre uma vez: recusa-se se algum dos produtos já tiver recipiente ou se
 * a tabela de cópia de segurança já existir. Precisa do DDL de scripts/setup.mjs
 * (colunas container_* e as regras da tabela products).
 */
import { neon } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const file of ['.env.local', '.env']) {
  try {
    for (const line of readFileSync(join(root, file), 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (match && !(match[1] in process.env)) {
        process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
      }
    }
  } catch {}
}

const APPLY = process.argv.includes('--apply');
const REHEARSE = process.argv.includes('--rehearse');
const EXPECT = (process.argv.find((a) => a.startsWith('--expect=')) ?? '').slice('--expect='.length);
if (APPLY && REHEARSE) {
  console.error('Escolha --rehearse ou --apply, não os dois.');
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);
const BACKUP_TABLE = 'container_migration_backup';

/**
 * O plano. `name` e `unit` são o que se espera encontrar (guarda contra ids
 * trocados). `convert`: a última contagem foi escrita em embalagens num campo
 * da unidade de stock. `assumed`: essa leitura é a mais provável mas não é
 * certa — fica assinalada para recontar. `partsCq`: a contagem foi feita em
 * garrafas com um multiplicador errado («Garrafas fechadas*100» numa garrafa
 * de 70 cl) — é refeita a partir dos campos com a capacidade nova.
 * `packSize`: nova embalagem de compra (na unidade de stock).
 */
const SPIRIT = { container: 'Garrafa', clearParts: true };
const PLAN = [
  // Espirituosas — 70 cl salvo prova em contrário (os artigos «1L» têm prova).
  { id: 57, name: 'Black Label', unit: 'cl', ...SPIRIT, cq: 70 },
  { id: 55, name: 'Jameson', unit: 'cl', ...SPIRIT, cq: 70 },
  { id: 56, name: 'Red Label', unit: 'cl', ...SPIRIT, cq: 70 },
  { id: 63, name: 'Vodka Eristoff', unit: 'cl', ...SPIRIT, cq: 70 },
  { id: 69, name: 'Ginja', unit: 'cl', ...SPIRIT, cq: 100 },
  // Groselha: o artigo da Makro é de 70 cl (decisão do Emanuel, 12/12). As
  // garrafas fechadas foram contadas a 100 cl: a contagem é refeita com 70.
  {
    id: 65, name: 'Groselha 1L', unit: 'cl', ...SPIRIT, cq: 70, partsCq: true, rename: 'Groselha',
    packSize: 70,
    packaging: { order_name: 'Garrafa', inner_name: null, inner_per_order: 1, units_per_inner: 70 },
  },
  { id: 58, name: 'Macieira 1L', unit: 'cl', ...SPIRIT, cq: 100 },
  { id: 509, name: 'Martini Bianco 1L', unit: 'cl', ...SPIRIT, cq: 100 },
  { id: 59, name: 'Martini Rosso 1L', unit: 'cl', ...SPIRIT, cq: 100 },
  // Mercearia
  { id: 152, name: 'Alho Moído (710gr)', unit: 'g', container: 'Embalagem', cq: 710 },
  { id: 167, name: 'Amendoim Frito c/ Sal (1kg)', unit: 'g', container: 'Embalagem', cq: 1000 },
  { id: 173, name: 'Arroz Agulha Bom Sucesso (kg)', unit: 'kg', container: 'Embalagem', cq: 1 },
  { id: 178, name: 'Atum 785g', unit: 'g', container: 'Lata', cq: 785, convert: true },
  // Azeite: garrafão de 5 L (decisão do Emanuel, 12/12).
  { id: 158, name: 'Azeite', unit: 'cl', container: 'Garrafão', cq: 500, convert: true, packSize: 500 },
  { id: 147, name: 'Azeitona Mista Natural (balde)', unit: 'kg', container: 'Balde', cq: 3, convert: true, assumed: true },
  { id: 186, name: 'Azeitona Rodela', unit: 'g', container: 'Frasco', cq: 165, convert: true },
  { id: 183, name: 'Açúcar Branco (1kg)', unit: 'kg', container: 'Embalagem', cq: 1 },
  { id: 161, name: 'Balsâmico', unit: 'cl', container: 'Garrafa', cq: 50, convert: true, rename: 'Molho Balsâmico' },
  { id: 164, name: 'Batata Palha', unit: 'g', container: 'Pacote', cq: 180, convert: true },
  { id: 179, name: 'Chocolate Barra (200gr)', unit: 'kg', container: 'Tablete', cq: 0.2, convert: true },
  { id: 172, name: 'Chocolate em Pó 1Kg', unit: 'kg', container: 'Embalagem', cq: 1 },
  // «Desmoldante (uni)»: já se conta em unidades — fica sem recipiente.
  { id: 530, name: 'Desmoldante', unit: 'un', container: null, cq: null },
  { id: 176, name: 'Farinha de arroz', unit: 'g', container: 'Embalagem', cq: 500, convert: true },
  { id: 184, name: 'Feijão Preto Cozido (820gr)', unit: 'g', container: 'Lata', cq: 820, convert: true },
  { id: 162, name: 'Fermento Royal (900gr)', unit: 'g', container: 'Embalagem', cq: 900, convert: true },
  { id: 187, name: 'Grão de Bico Frasco (540gr)', unit: 'g', container: 'Frasco', cq: 540, convert: true },
  // Ketchup: frasco da Makro de 575 g; sai a quantidade do nome (12/12).
  { id: 177, name: 'Ketchup Frasco', unit: 'g', container: 'Frasco', cq: 575, convert: true, rename: 'Ketchup', packSize: 575 },
  // A embalagem de COMPRA do leite chamava-se «Embalagem» (6 L); passa a
  // «Pack» de 6 embalagens de 1 L, para não haver duas «embalagens».
  {
    id: 431, name: 'Leite', unit: 'L', container: 'Embalagem', cq: 1,
    packaging: { order_name: 'Pack', inner_name: 'Embalagem', inner_per_order: 6, units_per_inner: 1 },
  },
  // O «1» em «g no balde aberto» é quase de certeza um balde aberto, não 1 g.
  { id: 154, name: 'Maionese (balde)', unit: 'g', container: 'un', cq: 4500, clearParts: true, assumed: true },
  { id: 185, name: 'Milho Doce (340gr)', unit: 'g', container: 'Lata', cq: 340, convert: true },
  // A embalagem de COMPRA dos nachos (6 kg) não tinha nome e aparecia como
  // «emb.»: passa a «Caixa» de 12 embalagens de 0,5 kg.
  {
    id: 188, name: 'Nachos (500gr)', unit: 'kg', container: 'Embalagem', cq: 0.5, convert: true,
    packaging: { order_name: 'Caixa', inner_name: 'Embalagem', inner_per_order: 12, units_per_inner: 0.5 },
  },
  { id: 165, name: 'Nozes', unit: 'kg', container: 'Embalagem', cq: 1 },
  { id: 169, name: 'Oregãos (160g)', unit: 'g', container: 'Embalagem', cq: 160, convert: true },
  { id: 151, name: 'Pesto', unit: 'g', container: 'Frasco', cq: 530, convert: true },
  // Pickles: fica só o «Pickles (balde)» (12/12) — balde de 2,3 kg, o artigo
  // da Makro. O produto 523 «Pickles» é desativado e a receita do Pica Pau
  // passa para este em scripts/fix-pickles-sangria.mjs, depois da migração.
  { id: 134, name: 'Pickles (balde)', unit: 'kg', container: 'Balde', cq: 2.3, convert: true, assumed: true },
  { id: 174, name: 'Piri Piri', unit: 'un', container: 'Frasco', cq: 1 },
  { id: 193, name: 'Sal Fino (500gr)', unit: '500gr', newUnit: 'un', container: 'Frasco', cq: 1 },
  { id: 189, name: 'Sal Grosso (1kg)', unit: 'uni', newUnit: 'un', container: 'Embalagem', cq: 1 },
  { id: 155, name: 'Topping Líquido Chocolate', unit: 'kg', container: 'Garrafa', cq: 1 },
  { id: 508, name: 'Vinho Branco Cozinha', unit: 'L', container: 'Box', cq: 3, convert: true, assumed: true },
  { id: 159, name: 'Vinho do Porto Cozinha', unit: 'L', container: 'Garrafa', cq: 0.75, convert: true },
  { id: 156, name: 'Óleo Alimentar (5L)', unit: 'L', container: 'Garrafão', cq: 5, convert: true, assumed: true },
  { id: 153, name: 'Óleo Alto Rendimento (10L)', unit: 'L', container: 'Garrafão', cq: 10, convert: true, assumed: true },
  // Bar
  { id: 200, name: 'Saco Gelo (kg)', unit: 'kg', container: 'Saco', cq: 2 },
];

/**
 * Receitas na escala errada: o valor antigo foi escrito a pensar em kg ou em
 * «embalagens» quando o stock estava nessa unidade. Valores absolutos, com o
 * valor antigo como condição (nunca um ×1000 que pudesse ser aplicado duas vezes).
 */
const RECIPES = [
  { zs: '143', pid: 167, old: 0.15, neu: 150, why: 'Amendoins: 150 g' },
  { zs: '17', pid: 178, old: 0.09, neu: 90, why: 'Tosta Tuna Turner: 90 g de atum' },
  { zs: '151', pid: 187, old: 0.1, neu: 100, why: 'Humus: 100 g de grão' },
  { zs: '150', pid: 188, old: 0.2, neu: 0.1, why: 'Guacamole: 0,2 embalagens de nachos = 100 g' },
  { zs: '279', pid: 188, old: 0.2, neu: 0.1, why: 'Extra Nachos: 100 g' },
  { zs: '100041', pid: 188, old: 0.2, neu: 0.1, why: 'Nachos: 100 g' },
  { zs: '6', pid: 151, old: 0.05, neu: 26.5, why: 'Tosta Mamma Mia: 0,05 frasco de pesto = 26,5 g' },
];

const r3 = (n) => Math.round(n * 1000) / 1000;
/**
 * Receção de mercadoria: já entra na unidade de stock (embalagens × un_pack).
 * A app regista-as pelo acerto com reason 'manual' e nota «Encomenda …» ou
 * «Receção …»; 'order' é o caminho antigo.
 */
const isReception = (m) =>
  m.reason === 'order' || (m.reason === 'manual' && /^(Encomenda|Receção) /.test(m.note ?? ''));
const num = (v) => (v === null || v === undefined ? null : Number(v));
const fmt = (n) => (n === null ? '—' : String(r3(n)).replace('.', ','));

function plural(word, n) {
  const w = word.toLowerCase();
  if (Math.abs(n) === 1 || w === 'un') return w;
  if (/ão$/.test(w)) return `${w.slice(0, -2)}ões`;
  if (/m$/.test(w)) return `${w.slice(0, -1)}ns`;
  if (/[rzx]$/.test(w)) return `${w}es`;
  return `${w}s`;
}
/** Uma quantidade na unidade de stock, mostrada em recipientes. */
function inContainers(qty, p) {
  if (qty === null) return '—';
  if (!p.cq) return `${fmt(qty)} ${p.newUnit ?? p.unit}`;
  const n = Math.round((qty / p.cq) * 100) / 100;
  return `${String(n).replace('.', ',')} ${plural(p.container, n)}`;
}
/** Mesmo arredondamento do cron dos mínimos (src/lib/containers.ts). */
function ceilToContainers(raw, cq) {
  if (!cq || !(cq > 0)) return Math.ceil(raw);
  const n = Math.ceil(raw / cq - 1e-9);
  return r3(Math.max(n, 1) * cq);
}

// ───────────────────────── leitura ─────────────────────────

const ids = PLAN.map((p) => p.id);
if (new Set(ids).size !== ids.length) throw new Error('PLAN tem ids repetidos');

const cols = await sql`
  SELECT table_name, column_name FROM information_schema.columns
  WHERE table_schema = 'public'
    AND ((table_name = 'products' AND column_name IN ('container_name', 'container_qty'))
      OR (table_name = 'stock_counts' AND column_name = 'container_qty'))`;
const schemaReady = cols.length === 3;
if (!schemaReady && (APPLY || REHEARSE)) {
  console.error('Faltam as colunas do recipiente (products.container_name/container_qty, stock_counts.container_qty). Aplique primeiro o DDL de scripts/setup.mjs.');
  process.exit(2);
}
const backupExists = (await sql`SELECT to_regclass(${'public.' + BACKUP_TABLE}) AS t`)[0].t !== null;

const products = await sql`SELECT * FROM products WHERE id = ANY(${ids}::int[])`;
const byId = new Map(products.map((p) => [p.id, p]));
const levels = await sql`
  SELECT product_id, count(*)::int AS n, COALESCE(SUM(qty), 0)::float8 AS qty
  FROM stock_levels WHERE product_id = ANY(${ids}::int[]) GROUP BY product_id`;
const levelById = new Map(levels.map((l) => [l.product_id, l]));
const lastCounts = await sql`
  SELECT DISTINCT ON (product_id) id, product_id, qty::float8 AS qty, parts, counted_by,
         created_at,
         to_char(created_at AT TIME ZONE 'Europe/Lisbon', 'DD/MM') AS dia
  FROM stock_counts WHERE product_id = ANY(${ids}::int[])
  ORDER BY product_id, created_at DESC, id DESC`;
const countById = new Map(lastCounts.map((c) => [c.product_id, c]));
// Tudo o que mexeu no stock depois da última contagem (menos o acerto da própria contagem).
const after = await sql`
  SELECT m.id, m.product_id, m.delta::float8 AS delta, m.reason, m.ref_type, m.ref_id, m.note
  FROM stock_movements m
  WHERE m.product_id = ANY(${ids}::int[])
    AND COALESCE(m.ref_type, '') <> 'count'
    AND m.created_at > COALESCE(
      (SELECT MAX(c.created_at) FROM stock_counts c WHERE c.product_id = m.product_id),
      '1970-01-01'::timestamptz)
  ORDER BY m.id`;
// Vendas do dia da contagem lançadas ANTES dela: o próximo re-sync desse dia
// devolve-as ao stock na escala antiga.
const sameDaySales = await sql`
  SELECT m.product_id, count(*)::int AS n
  FROM stock_movements m
  JOIN (SELECT DISTINCT ON (product_id) product_id, created_at,
               to_char(created_at AT TIME ZONE 'Europe/Lisbon', 'YYYY-MM-DD') AS day
        FROM stock_counts WHERE product_id = ANY(${ids}::int[])
        ORDER BY product_id, created_at DESC, id DESC) c ON c.product_id = m.product_id
  WHERE m.reason = 'sale' AND m.ref_type = 'sale_day' AND m.ref_id >= c.day
    AND m.created_at <= c.created_at
  GROUP BY m.product_id`;
const sameDayById = new Map(sameDaySales.map((r) => [r.product_id, r.n]));
const recipeRows = await sql`
  SELECT sc.zs_code, sc.product_id, sc.qty_per_sale::float8 AS qty, z.name AS sale_name
  FROM sale_components sc LEFT JOIN zs_products z ON z.code = sc.zs_code
  WHERE sc.product_id = ANY(${ids}::int[])`;
const marginRow = await sql`SELECT value FROM app_settings WHERE key = 'min_level_margin_pct'`;
const margin = Number(marginRow[0]?.value ?? '20');
// Vendas dos últimos 28 dias, por artigo de venda e metade do período — a
// mesma janela do recálculo semanal dos mínimos (recomputeMinLevels).
const sold = await sql`
  SELECT si.zs_code, si.product_id AS direct_id,
         CASE WHEN si.sale_date >= (now() AT TIME ZONE 'Europe/Lisbon')::date - 14
              THEN 'recent' ELSE 'older' END AS half,
         SUM(si.qty)::float8 AS qty
  FROM sale_items si
  WHERE si.sale_date >= (now() AT TIME ZONE 'Europe/Lisbon')::date - 28
  GROUP BY 1, 2, 3`;
const allComponents = await sql`SELECT zs_code, product_id, qty_per_sale::float8 AS qty FROM sale_components`;

// ───────────────────────── plano ─────────────────────────

const problems = [];
const recipeFor = (zs, pid) => RECIPES.find((r) => r.zs === zs && r.pid === pid);
for (const r of RECIPES) {
  const row = recipeRows.find((x) => x.zs_code === r.zs && x.product_id === r.pid);
  if (!row) problems.push(`receita ${r.zs} → produto ${r.pid}: não existe`);
  else if (Math.abs(row.qty - r.old) > 1e-9) {
    problems.push(`receita ${r.zs} → produto ${r.pid}: esperava ${r.old}, está ${row.qty}`);
  }
}
/** Fator da receita por produto (escala nova ÷ antiga), para corrigir vendas já descontadas. */
const recipeFactor = new Map();
for (const r of RECIPES) {
  const f = r.neu / r.old;
  if (recipeFactor.has(r.pid) && Math.abs(recipeFactor.get(r.pid) - f) > 1e-9) {
    problems.push(`produto ${r.pid}: receitas com fatores diferentes`);
  }
  recipeFactor.set(r.pid, f);
}

// O fator aplica-se a TODAS as vendas do produto depois da contagem: só é
// seguro se todas as receitas dele estiverem na lista a corrigir.
for (const pid of recipeFactor.keys()) {
  for (const row of recipeRows.filter((x) => x.product_id === pid)) {
    if (!recipeFor(row.zs_code, pid)) {
      problems.push(`produto ${pid}: a receita ${row.zs_code} (${row.qty}) não está na lista a corrigir — rever RECIPES`);
    }
  }
}

// Consumo semanal com as receitas JÁ corrigidas.
const componentsByZs = new Map();
for (const c of allComponents) {
  const fixed = recipeFor(c.zs_code, c.product_id);
  const list = componentsByZs.get(c.zs_code) ?? [];
  list.push({ product_id: c.product_id, qty: fixed ? fixed.neu : c.qty });
  componentsByZs.set(c.zs_code, list);
}
const consumption = new Map(); // product_id → { recent, older }
const addConsumption = (pid, half, q) => {
  const c = consumption.get(pid) ?? { recent: 0, older: 0 };
  c[half] += q;
  consumption.set(pid, c);
};
for (const s of sold) {
  const comps = s.zs_code ? componentsByZs.get(s.zs_code) : null;
  if (comps) for (const c of comps) addConsumption(c.product_id, s.half, s.qty * c.qty);
  else if (s.direct_id !== null && byId.has(s.direct_id)) {
    addConsumption(s.direct_id, s.half, s.qty * Number(byId.get(s.direct_id).units_per_sale ?? 1));
  }
}

const rows = [];
for (const plan of PLAN) {
  const p = byId.get(plan.id);
  if (!p) {
    problems.push(`[${plan.id}] ${plan.name}: produto não existe`);
    continue;
  }
  const tag = `[${plan.id}] ${p.name}`;
  if (p.name !== plan.name) problems.push(`${tag}: esperava o nome «${plan.name}»`);
  if (p.unit !== plan.unit) problems.push(`${tag}: esperava a unidade «${plan.unit}», está «${p.unit}»`);
  if (!p.active) problems.push(`${tag}: está desativado`);
  if ((p.container_name ?? null) !== null || (p.container_qty ?? null) !== null) {
    problems.push(`${tag}: já tem recipiente — a migração já correu?`);
  }

  const level = levelById.get(plan.id) ?? { n: 0, qty: 0 };
  const count = countById.get(plan.id) ?? null;
  const moved = after.filter((m) => m.product_id === plan.id);
  const factor = recipeFactor.get(plan.id) ?? 1;

  if (plan.convert) {
    if (!count) problems.push(`${tag}: sem contagens — não há o que converter`);
    if (level.n !== 1) problems.push(`${tag}: ${level.n} linhas de stock (esperava 1)`);
  }
  // Movimentos depois da contagem. Vendas e refeições do staff saem pela
  // receita (corrigem-se com o fator dela); receções entram na unidade de
  // stock. Um acerto manual num produto cuja unidade «de facto» vai mudar não
  // se sabe ler: pára-se e decide-se à mão.
  const rewrites = [];
  for (const m of moved) {
    if (m.reason === 'sale') {
      if (factor !== 1) rewrites.push({ id: m.id, old: m.delta, neu: r3(m.delta * factor) });
    } else if (!isReception(m) && (plan.convert || plan.partsCq || factor !== 1)) {
      problems.push(`${tag}: movimento ${m.id} (${m.reason}/${m.ref_type ?? '—'} ${m.delta}) depois da última contagem — rever à mão`);
    }
  }
  if ((plan.convert || plan.partsCq || factor !== 1) && count) {
    const expected = r3(count.qty + moved.reduce((s, m) => s + m.delta, 0));
    if (Math.abs(expected - level.qty) > 0.0005) {
      problems.push(`${tag}: stock ${fmt(level.qty)} ≠ contagem ${fmt(count.qty)} + movimentos depois dela (${fmt(expected)}) — recontar antes de migrar`);
    }
    if (sameDayById.get(plan.id)) {
      problems.push(`${tag}: há vendas do dia da contagem lançadas antes dela (o próximo re-sync desse dia mexe-lhes) — migrar depois do sync seguinte`);
    }
  }
  const rewriteShift = rewrites.reduce((s, w) => s + (w.neu - w.old), 0);
  let convertedCount = null;
  if (plan.convert && count) convertedCount = r3(count.qty * plan.cq);
  if (plan.partsCq && count) {
    if (!count.parts) problems.push(`${tag}: a última contagem não tem campos para refazer`);
    else {
      let total = 0;
      for (const label of p.count_parts ?? []) {
        if (label.startsWith('!')) continue;
        const m = /^(.*?)\*(\d+(?:[.,]\d+)?)$/.exec(label);
        const name = m ? m[1] : label;
        const value = Number(count.parts[name] ?? 0);
        total += m ? value * plan.cq : value;
      }
      convertedCount = r3(total);
    }
  }
  const countShift = convertedCount !== null ? r3(convertedCount - count.qty) : 0;
  const newLevel = r3(level.qty + countShift + rewriteShift);

  // Ponto de encomenda (só quando existe e é maior que zero).
  const oldMin = num(p.min_level);
  let newMin = oldMin;
  let minWhy = '';
  if (plan.cq && oldMin !== null && oldMin > 0) {
    const c = consumption.get(plan.id);
    if (c && c.recent + c.older > 0) {
      const weekly = 0.7 * (c.recent / 2) + 0.3 * (c.older / 2);
      newMin = ceilToContainers(weekly * (1 + margin / 100), plan.cq);
      minWhy = `consumo ${fmt(weekly)} ${plan.unit}/semana`;
    } else if (plan.convert && oldMin <= 20 && !recipeRows.some((x) => x.product_id === plan.id)) {
      // Sem receita, o mínimo foi escrito à mão — em embalagens. Com receita
      // foi o recálculo semanal que o escreveu, já na unidade de stock.
      newMin = ceilToContainers(oldMin * plan.cq, plan.cq);
      minWhy = 'estava em embalagens';
    } else {
      newMin = ceilToContainers(oldMin, plan.cq);
      minWhy = 'arredondado a recipientes inteiros';
    }
  }

  const packWarn =
    plan.cq && p.packaging?.order_name && !plan.packaging &&
    String(p.packaging.order_name).toLowerCase() === plan.container.toLowerCase() &&
    Math.abs(Number(p.pack_size) - plan.cq) > 1e-9
      ? `embalagem de compra também se chama «${p.packaging.order_name}» mas leva ${Number(p.pack_size)} ${plan.unit}`
      : '';

  rows.push({
    plan, p, level, count, rewrites, newLevel, oldMin, newMin, minWhy, packWarn,
    countShift, convertedCount, hasParts: (p.count_parts ?? []).length > 0,
  });
}
if (backupExists) problems.push(`a tabela ${BACKUP_TABLE} já existe — a migração já correu`);

// ───────────────────────── relatório ─────────────────────────

console.log(`\nMigração «recipientes de contagem» — ${rows.length} produtos · margem dos mínimos ${margin}%\n`);
for (const r of rows) {
  const { plan, p } = r;
  const what = plan.cq ? `${plan.container} de ${fmt(plan.cq)} ${plan.newUnit ?? plan.unit}` : 'sem recipiente (conta-se na unidade)';
  const bits = [];
  if (r.newLevel !== r.level.qty) {
    bits.push(`stock ${fmt(r.level.qty)} → ${fmt(r.newLevel)} ${plan.unit} = ${inContainers(r.newLevel, plan)}${plan.assumed ? '  ⚠️ leitura assumida — recontar' : ''}`);
  } else {
    bits.push(`stock ${fmt(r.level.qty)} ${plan.unit} = ${inContainers(r.level.qty, plan)}${plan.assumed ? '  ⚠️ leitura assumida — recontar' : ''}`);
  }
  if (r.newMin !== r.oldMin) bits.push(`mínimo ${fmt(r.oldMin)} → ${fmt(r.newMin)} ${plan.unit} = ${inContainers(r.newMin, plan)} (${r.minWhy})`);
  else if (r.oldMin) bits.push(`mínimo ${inContainers(r.oldMin, plan)}`);
  if (plan.rename) bits.push(`nome → «${plan.rename}»`);
  if (plan.newUnit) bits.push(`unidade «${plan.unit}» → «${plan.newUnit}»`);
  if (plan.clearParts && r.hasParts) bits.push(`campos de contagem retirados (${p.count_parts.join(', ')})`);
  if (plan.packSize && Number(p.pack_size) !== plan.packSize) bits.push(`embalagem de compra: ${fmt(Number(p.pack_size))} → ${fmt(plan.packSize)} ${plan.unit}`);
  if (plan.packaging) bits.push(`embalagem de compra: ${JSON.stringify(p.packaging)} → ${JSON.stringify(plan.packaging)}`);
  if (r.rewrites.length) bits.push(`${r.rewrites.length} venda(s) depois da contagem reescritas na escala nova`);
  if (r.packWarn) bits.push(`⚠️ ${r.packWarn}`);
  console.log(`[${String(plan.id).padStart(3)}] ${p.name} — ${what}\n      ${bits.join('\n      ')}`);
}
console.log('\nReceitas:');
for (const r of RECIPES) {
  const row = recipeRows.find((x) => x.zs_code === r.zs && x.product_id === r.pid);
  console.log(`  ${row?.sale_name ?? r.zs} → ${byId.get(r.pid)?.name}: ${fmt(r.old)} → ${fmt(r.neu)} ${byId.get(r.pid)?.unit}  (${r.why})`);
}

// A impressão liga o --apply ao plano que foi revisto.
const fingerprint = createHash('sha256')
  .update(JSON.stringify(rows.map((r) => [
    r.plan.id, r.plan.container, r.plan.cq, r.level.qty, r.newLevel, r.count?.id ?? null,
    r.oldMin, r.newMin, r.rewrites, r.plan.rename ?? null, r.plan.newUnit ?? null,
    r.plan.clearParts ?? false, r.plan.packaging ?? null, r.plan.convert ?? false,
    r.plan.packSize ?? null, r.convertedCount ?? null,
  ])) + JSON.stringify(RECIPES))
  .digest('hex')
  .slice(0, 12);

if (problems.length > 0) {
  console.log(`\n❌ ${problems.length} problema(s) — nada pode ser aplicado:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`\nImpressão do plano: ${fingerprint}`);
if (!schemaReady) console.log('⚠️ As colunas do recipiente ainda não existem na base de dados: aplique o DDL antes do ensaio.');
if (!APPLY && !REHEARSE) {
  console.log('Plano apenas — nada foi alterado. Ensaio: --rehearse · Gravar: --apply --expect=' + fingerprint);
  process.exit(0);
}
if (APPLY && EXPECT !== fingerprint) {
  console.error(`\nO plano mudou desde que foi revisto (--expect=${EXPECT || '∅'}, agora ${fingerprint}). Nada foi alterado.`);
  process.exit(1);
}

// ───────────────────────── transação ─────────────────────────

const q = [];
const guard = (name, statement) => q.push({ name: `guarda: ${name}`, statement });
const step = (name, statement) => q.push({ name, statement });

// Tranca os produtos (as contagens da app trancam a mesma linha antes de gravar).
step('trancar produtos', sql`SELECT id FROM products WHERE id = ANY(${ids}::int[]) ORDER BY id FOR NO KEY UPDATE`);
guard('nenhum produto tem recipiente', sql`
  SELECT 1 / (CASE WHEN count(*) = ${ids.length} THEN 1 ELSE 0 END) AS ok
  FROM products
  WHERE id = ANY(${ids}::int[]) AND active AND container_name IS NULL AND container_qty IS NULL`);
// Cópia de segurança — CREATE sem IF NOT EXISTS: uma segunda execução falha aqui.
step('criar tabela de cópia', sql`
  CREATE TABLE container_migration_backup (
    id serial PRIMARY KEY,
    kind text NOT NULL,
    ref text NOT NULL,
    data jsonb NOT NULL,
    saved_at timestamptz NOT NULL DEFAULT now()
  )`);
step('cópia: produtos', sql`
  INSERT INTO container_migration_backup (kind, ref, data)
  SELECT 'product', p.id::text, to_jsonb(p) FROM products p WHERE p.id = ANY(${ids}::int[])`);
step('cópia: níveis', sql`
  INSERT INTO container_migration_backup (kind, ref, data)
  SELECT 'stock_level', l.product_id::text, to_jsonb(l) FROM stock_levels l WHERE l.product_id = ANY(${ids}::int[])`);
step('cópia: receitas', sql`
  INSERT INTO container_migration_backup (kind, ref, data)
  SELECT 'sale_component', sc.id::text, to_jsonb(sc) FROM sale_components sc WHERE sc.product_id = ANY(${ids}::int[])`);
const lastCountIds = rows.map((r) => r.count?.id).filter((id) => id != null);
step('cópia: últimas contagens', sql`
  INSERT INTO container_migration_backup (kind, ref, data)
  SELECT 'stock_count', c.id::text, to_jsonb(c) FROM stock_counts c WHERE c.id = ANY(${lastCountIds}::int[])`);
const rewriteIds = rows.flatMap((r) => r.rewrites.map((w) => w.id));
if (rewriteIds.length > 0) {
  step('cópia: movimentos reescritos', sql`
    INSERT INTO container_migration_backup (kind, ref, data)
    SELECT 'stock_movement', m.id::text, to_jsonb(m) FROM stock_movements m WHERE m.id = ANY(${rewriteIds}::int[])`);
}

// Receitas: valor absoluto, só se o antigo ainda lá estiver.
for (const r of RECIPES) {
  guard(`receita ${r.zs}/${r.pid} ainda vale ${r.old}`, sql`
    SELECT 1 / (CASE WHEN count(*) = 1 THEN 1 ELSE 0 END) AS ok
    FROM sale_components
    WHERE zs_code = ${r.zs} AND product_id = ${r.pid} AND qty_per_sale = ${r.old}::numeric`);
  step(`receita ${r.zs}/${r.pid}`, sql`
    UPDATE sale_components SET qty_per_sale = ${r.neu}::numeric
    WHERE zs_code = ${r.zs} AND product_id = ${r.pid} AND qty_per_sale = ${r.old}::numeric`);
}

for (const r of rows) {
  const { plan, p } = r;
  const id = plan.id;
  // O que foi lido para o plano ainda é verdade: mesma última contagem, mesmo stock.
  guard(`[${id}] última contagem e stock iguais ao plano`, sql`
    SELECT 1 / (CASE WHEN
      (SELECT c.id FROM stock_counts c WHERE c.product_id = ${id}
        ORDER BY c.created_at DESC, c.id DESC LIMIT 1) IS NOT DISTINCT FROM ${r.count?.id ?? null}::int
      AND (SELECT COALESCE(SUM(l.qty), 0) FROM stock_levels l WHERE l.product_id = ${id}) = ${r.level.qty}::numeric
      AND (SELECT count(*) FROM stock_movements m WHERE m.product_id = ${id}
            AND COALESCE(m.ref_type, '') <> 'count'
            AND m.created_at > COALESCE((SELECT MAX(c.created_at) FROM stock_counts c WHERE c.product_id = ${id}), '1970-01-01'::timestamptz)
          ) = ${after.filter((m) => m.product_id === id).length}
    THEN 1 ELSE 0 END) AS ok`);

  step(`[${id}] produto`, sql`
    UPDATE products SET
      container_name = ${plan.container},
      container_qty = ${plan.cq}::numeric,
      count_parts = CASE WHEN ${plan.clearParts === true} THEN NULL ELSE count_parts END,
      name = COALESCE(${plan.rename ?? null}, name),
      unit = COALESCE(${plan.newUnit ?? null}, unit),
      pack_size = COALESCE(${plan.packSize ?? null}::numeric, pack_size),
      packaging = CASE WHEN ${plan.packaging !== undefined}
                       THEN ${plan.packaging ? JSON.stringify(plan.packaging) : null}::jsonb
                       ELSE packaging END,
      min_level = CASE WHEN ${r.newMin !== r.oldMin} THEN ${r.newMin}::numeric ELSE min_level END
    WHERE id = ${id}`);

  for (const w of r.rewrites) {
    step(`[${id}] venda ${w.id} na escala nova`, sql`
      UPDATE stock_movements
      SET delta = ${w.neu}::numeric,
          note = COALESCE(note, '') || ${` [escala corrigida: ${w.old} → ${w.neu}]`}
      WHERE id = ${w.id} AND delta = ${w.old}::numeric`);
  }

  if (r.rewrites.length > 0) {
    guard(`[${id}] ${r.rewrites.length} venda(s) reescritas`, sql`
      SELECT 1 / (CASE WHEN count(*) = ${r.rewrites.length} THEN 1 ELSE 0 END) AS ok
      FROM stock_movements
      WHERE id = ANY(${r.rewrites.map((w) => w.id)}::int[]) AND note LIKE '%[escala corrigida:%'`);
  }

  if (r.newLevel !== r.level.qty) {
    // O livro de movimentos tem de continuar a somar o nível: as vendas
    // reescritas já levam a sua parte da diferença; o acerto leva só a
    // conversão da contagem (contagem × capacidade − contagem).
    const delta = r3(r.countShift);
    if (delta !== 0) {
      const note =
        (plan.partsCq
          ? `Conversão para recipientes: as ${plural(plan.container, 2)} da contagem de ${r.count.dia} ` +
            `são de ${fmt(plan.cq)} ${plan.unit} (estavam contadas a ` +
            `${(p.count_parts ?? []).map((l) => /\*(\d+(?:[.,]\d+)?)$/.exec(l)?.[1]).find(Boolean) ?? '?'} ${plan.unit})`
          : `Conversão para recipientes: a contagem de ${r.count.dia} («${fmt(r.count.qty)}») foi escrita em ` +
            `${plural(plan.container, 2)} de ${fmt(plan.cq)} ${plan.unit}`) +
        (plan.assumed ? ' (leitura assumida — recontar)' : '');
      step(`[${id}] movimento de acerto`, sql`
        INSERT INTO stock_movements (product_id, area, delta, reason, ref_type, note, created_by)
        SELECT l.product_id, l.area, ${delta}::numeric, 'adjustment', 'count', ${note}, 'migração'
        FROM stock_levels l WHERE l.product_id = ${id}`);
    }
    step(`[${id}] nível`, sql`
      UPDATE stock_levels SET qty = ${r.newLevel}::numeric, updated_at = now()
      WHERE product_id = ${id} AND qty = ${r.level.qty}::numeric`);
    guard(`[${id}] nível ficou ${r.newLevel}`, sql`
      SELECT 1 / (CASE WHEN COALESCE(SUM(qty), 0) = ${r.newLevel}::numeric AND count(*) = 1 THEN 1 ELSE 0 END) AS ok
      FROM stock_levels WHERE product_id = ${id}`);
  }

  if (r.convertedCount !== null) {
    // Linha de contagem «convertida»: 1 s depois da contagem real, com a
    // mesma pessoa. A data da última contagem não muda (é ela que decide que
    // vendas descontam stock) e o «anterior» passa a ler-se bem.
    const converted = r.convertedCount;
    const note =
      `Contagem de ${r.count.dia} convertida para recipientes: «${fmt(r.count.qty)}» = ` +
      `${inContainers(converted, plan)} de ${fmt(plan.cq)} ${plan.unit}` +
      (plan.assumed ? ' (leitura assumida — recontar)' : '');
    step(`[${id}] contagem convertida`, sql`
      INSERT INTO stock_counts (product_id, qty, parts, previous_qty, note, counted_by, created_at, container_qty)
      SELECT c.product_id, ${converted}::numeric, NULL, c.qty, ${note}, c.counted_by,
             c.created_at + interval '1 second', ${plan.cq}::numeric
      FROM stock_counts c WHERE c.id = ${r.count.id}`);
  } else if (plan.cq && r.count) {
    // Contada na unidade de stock: a contagem passa só a dizer com que
    // capacidade se lê em recipientes (para uma correção futura da
    // capacidade não desalinhar o «anterior»).
    step(`[${id}] capacidade na última contagem`, sql`
      UPDATE stock_counts SET container_qty = ${plan.cq}::numeric
      WHERE id = ${r.count.id} AND container_qty IS NULL`);
  }
}

// Fim: tudo o que tem recipiente respeita as regras, e o resto ficou intacto.
guard('resultado coerente', sql`
  SELECT 1 / (CASE WHEN
    (SELECT count(*) FROM products WHERE id = ANY(${ids}::int[]) AND container_qty IS NOT NULL) = ${PLAN.filter((p) => p.cq).length}
    AND (SELECT count(*) FROM products WHERE id = ANY(${ids}::int[]) AND container_qty IS NOT NULL
          AND min_level IS NOT NULL AND min_level > 0 AND min_level < container_qty) = 0
  THEN 1 ELSE 0 END) AS ok`);
if (REHEARSE) {
  // Depende de uma tabela, para não ser avaliado antes da execução: falha de
  // propósito no fim e a transação inteira é desfeita.
  step('ENSAIO: desfazer', sql`SELECT ('ENSAIO_OK_' || count(*))::int AS x FROM products`);
}

console.log(`\n${REHEARSE ? 'Ensaio' : 'A aplicar'}: ${q.length} instruções numa transação…`);
try {
  await sql.transaction(q.map((x) => x.statement));
} catch (err) {
  const message = String(err?.message ?? err);
  if (REHEARSE && message.includes('ENSAIO_OK_')) {
    console.log('✅ Ensaio completo: todas as instruções e guardas passaram; a transação foi desfeita (nada foi alterado).');
    process.exit(0);
  }
  if (!err?.code) {
    // Sem código SQL a resposta perdeu-se: o servidor pode ter gravado.
    console.error(`\n❌ Sem resposta da base de dados — NÃO se sabe se a migração foi gravada.\n   ${message}`);
    console.error(`   Verifique antes de repetir: se a tabela ${BACKUP_TABLE} existe, a migração foi aplicada.`);
    process.exit(1);
  }
  console.error(`\n❌ Falhou — a transação foi desfeita, nada foi alterado.\n   ${message}`);
  if (err?.code === '22012') {
    console.error('   (divisão por zero = uma guarda não passou: algo mudou desde a leitura do plano. Volte a correr o plano.)');
  }
  process.exit(1);
}
if (REHEARSE) {
  console.error('O ensaio devia ter sido desfeito e não foi — verifique a base de dados.');
  process.exit(1);
}

// ───────────────────────── verificação ─────────────────────────

const done = await sql`
  SELECT p.id, p.name, p.unit, p.container_name, p.container_qty::float8 AS cq,
         p.min_level::float8 AS min, COALESCE(SUM(l.qty), 0)::float8 AS qty
  FROM products p LEFT JOIN stock_levels l ON l.product_id = p.id
  WHERE p.id = ANY(${ids}::int[]) GROUP BY p.id ORDER BY p.id`;
let bad = 0;
for (const d of done) {
  const r = rows.find((x) => x.plan.id === d.id);
  const ok =
    d.container_name === r.plan.container &&
    (d.cq ?? null) === (r.plan.cq ?? null) &&
    Math.abs(d.qty - r.newLevel) < 1e-9 &&
    (d.min ?? null) === (r.newMin ?? null);
  if (!ok) {
    bad++;
    console.log(`  ❌ [${d.id}] ${d.name}: ${JSON.stringify(d)}`);
  }
}
console.log(bad === 0
  ? `✅ Aplicado e verificado: ${done.length} produtos, ${RECIPES.length} receitas. Cópia de segurança em ${BACKUP_TABLE}.`
  : `⚠️ Aplicado, mas ${bad} produto(s) não batem com o plano — ver acima.`);
