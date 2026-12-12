#!/usr/bin/env node
/**
 * Syncs an edited produtos.csv back into the database.
 *
 *   node scripts/sync-products.mjs exports/produtos.csv         # dry run (diff)
 *   node scripts/sync-products.mjs exports/produtos.csv --apply # write changes
 *   … --apply --force  # grava também linhas exportadas com outra forma de contar
 *
 * Matches rows by `id`. Rows with empty id are created. Products in the DB
 * but absent from the file are only reported — never deleted (use ativo=não
 * to deactivate). Informational columns (stock/valor) are ignored.
 */
import { neon } from '@neondatabase/serverless';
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
const FORCE = process.argv.includes('--force');
const file = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!file) {
  console.error('Uso: node scripts/sync-products.mjs <ficheiro.csv> [--apply]');
  process.exit(1);
}

/** Semicolon-separated CSV with quoted fields (as produced by the export). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ';') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.some((f) => f !== '')) rows.push(row);
  }
  return rows;
}

const numOrNull = (v) => {
  const s = String(v ?? '').trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

const [header, ...lines] = parseCsv(readFileSync(file, 'utf8'));
// As colunas «(info)» nunca se leem como editáveis (ponto_encomenda_em_recipientes
// começa como ponto_encomenda e está noutra escala).
const col = (name) => {
  const i = header.findIndex(
    (h) => h.trim().toLowerCase().startsWith(name) && !h.toLowerCase().includes('(info)'),
  );
  if (i === -1) throw new Error(`coluna "${name}" não encontrada no ficheiro`);
  return i;
};
const C = {
  id: col('id'), ativo: col('ativo'), nome: col('nome'), area: col('area'),
  categoria: col('categoria'), unidade: col('unidade'), un_pack: col('un_pack'),
  fornecedores: col('fornecedores'), preco: col('preco_siva'), iva: col('iva'),
  ponto: col('ponto_encomenda'), campos: col('campos_contagem'),
  zonesoft: col('zonesoft'), por_venda: col('por_venda'), notas: col('notas'),
};
// Optional column (older files may not have it)
const precoPackIdx = header.findIndex((h) => h.trim().toLowerCase().startsWith('preco_pack'));
// Capacidade do recipiente quando o ficheiro foi exportado (ficheiros antigos não a têm).
const capIdx = header.findIndex((h) => h.trim().toLowerCase().startsWith('capacidade_recipiente'));

function rowToProduct(r) {
  return {
    id: String(r[C.id] ?? '').trim() ? Number(r[C.id]) : null,
    active: String(r[C.ativo]).trim().toLowerCase() !== 'não' &&
      String(r[C.ativo]).trim().toLowerCase() !== 'nao',
    name: String(r[C.nome] ?? '').trim(),
    area: String(r[C.area] ?? '').trim().toLowerCase() === 'cozinha' ? 'kitchen' : 'bar',
    category: String(r[C.categoria] ?? '').trim() || null,
    unit: String(r[C.unidade] ?? '').trim() || 'un',
    pack_size: numOrNull(r[C.un_pack]) ?? 1,
    supplier: String(r[C.fornecedores] ?? '').trim() || null,
    price_net: numOrNull(r[C.preco]),
    preco_pack: precoPackIdx === -1 ? null : numOrNull(r[precoPackIdx]),
    iva: numOrNull(r[C.iva]),
    min_level: numOrNull(r[C.ponto]),
    count_parts: String(r[C.campos] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    zonesoft_name: String(r[C.zonesoft] ?? '').trim() || null,
    units_per_sale: numOrNull(r[C.por_venda]) ?? 1,
    notes: String(r[C.notas] ?? '').trim() || null,
    file_cq: capIdx === -1 ? undefined : numOrNull(r[capIdx]),
  };
}

/**
 * preco_siva é por unidade de stock; preco_pack é por embalagem. Se o
 * utilizador editou o preço do pack, deriva-se o unitário (pack ÷ un_pack);
 * se editou os dois, o pack ganha.
 */
function resolvePackPrice(next, current) {
  if (next.preco_pack === null) return;
  const pack = next.pack_size > 0 ? next.pack_size : 1;
  const fromPack = Math.round((next.preco_pack / pack) * 1e6) / 1e6;
  const dbPrice = current.price_net === null ? null : Number(current.price_net);
  const unitEdited = (next.price_net ?? null) !== (dbPrice ?? null);
  const packEdited = fromPack !== (dbPrice ?? null);
  if (packEdited && !unitEdited) next.price_net = fromPack;
  else if (packEdited && unitEdited) {
    console.log(`  ⚠️  [${next.id}] ${next.name}: preço unitário e por pack ambos alterados — usa o por pack (${fromPack})`);
    next.price_net = fromPack;
  }
}

/**
 * Produtos com recipiente de contagem (Garrafa de 70 cl…): o ficheiro não
 * conhece o recipiente, por isso há duas armadilhas a evitar.
 *  - Campos de contagem com multiplicador («Garrafas*70») não podem voltar a
 *    um produto com recipiente (a capacidade seria aplicada duas vezes; a
 *    base de dados recusa-os): mantêm-se os campos atuais.
 *  - O ponto_encomenda do ficheiro está na unidade de stock. Um «2» escrito a
 *    pensar em garrafas ficaria 2 cl: avisa-se, com a conversão à vista.
 */
function guardContainer(next, current) {
  // Ficheiro exportado com outra forma de contar (antes da migração, ou antes
  // de a capacidade mudar): o mínimo, a unidade, o nome, a embalagem e o
  // preço dele estão noutra escala. Mantêm-se os da base de dados (--force
  // grava-os na mesma).
  const dbCq = current.container_qty == null ? null : Number(current.container_qty);
  const fileCq = next.file_cq === undefined ? null : next.file_cq;
  const sameRegime =
    next.file_cq === undefined ? dbCq === null : (dbCq ?? null) === (fileCq ?? null) ||
      (dbCq !== null && fileCq !== null && Math.abs(dbCq - fileCq) < 0.0005);
  if (!sameRegime && !FORCE) {
    console.log(
      `  ⚠️  [${next.id}] ${next.name}: o ficheiro é de quando se contava ${fileCq ? `com recipiente de ${fileCq}` : 'sem recipiente'} ` +
        `e agora ${dbCq ? `conta-se em ${String(current.container_name).toLowerCase()} de ${dbCq} ${current.unit}` : 'conta-se sem recipiente'} — ` +
        'nome, unidade, un_pack, preço, ponto_encomenda e campos ficam como estão (exporte de novo, ou --force)',
    );
    next.name = current.name;
    next.unit = current.unit;
    next.pack_size = Number(current.pack_size);
    next.price_net = current.price_net === null ? null : Number(current.price_net);
    next.min_level = current.min_level === null ? null : Number(current.min_level);
    next.count_parts = current.count_parts ?? [];
    return;
  }
  const cq = Number(current.container_qty);
  if (!(cq > 0)) return;
  const noun = String(current.container_name ?? 'recipiente').toLowerCase();
  if (next.count_parts.some((p) => /\*\d+(?:[.,]\d+)?$/.test(p))) {
    console.log(
      `  ⚠️  [${next.id}] ${next.name}: conta-se em ${noun} — campos com multiplicador ` +
        `(«${next.count_parts.join(',')}») ignorados; os campos atuais mantêm-se`,
    );
    next.count_parts = current.count_parts ?? [];
  }
  const dbMin = current.min_level === null ? null : Number(current.min_level);
  if (next.min_level !== null && next.min_level !== dbMin) {
    const n = Math.round((next.min_level / cq) * 100) / 100;
    console.log(
      `  ⚠️  [${next.id}] ${next.name}: ponto_encomenda ${next.min_level} ${current.unit} = ${n} ${noun} ` +
        `(a coluna está em ${current.unit}; para ${next.min_level} ${noun} escreva ${Math.round(next.min_level * cq * 1000) / 1000})`,
    );
  }
}

const sql = neon(process.env.DATABASE_URL);
const dbRows = await sql`SELECT * FROM products ORDER BY id`;
const dbById = new Map(dbRows.map((p) => [p.id, p]));

const FIELDS = [
  ['active', (p) => p.active],
  ['name', (p) => p.name],
  ['area', (p) => p.area],
  ['category', (p) => p.category],
  ['unit', (p) => p.unit],
  ['pack_size', (p) => Number(p.pack_size)],
  ['supplier', (p) => p.supplier],
  ['price_net', (p) => (p.price_net === null ? null : Number(p.price_net))],
  ['iva', (p) => (p.iva === null ? null : Number(p.iva))],
  ['min_level', (p) => (p.min_level === null ? null : Number(p.min_level))],
  ['count_parts', (p) => (p.count_parts ?? []).join(',')],
  ['zonesoft_name', (p) => p.zonesoft_name],
  ['units_per_sale', (p) => Number(p.units_per_sale)],
  ['notes', (p) => p.notes],
];

const updates = [];
const creates = [];
const seen = new Set();
for (const line of lines) {
  const next = rowToProduct(line);
  if (!next.name) continue;
  if (next.id === null) {
    if (next.price_net === null && next.preco_pack !== null) {
      next.price_net = Math.round((next.preco_pack / (next.pack_size > 0 ? next.pack_size : 1)) * 1e6) / 1e6;
    }
    creates.push(next);
    continue;
  }
  seen.add(next.id);
  const current = dbById.get(next.id);
  if (current) resolvePackPrice(next, current);
  if (!current) {
    console.log(`⚠️  id ${next.id} («${next.name}») não existe na base de dados — ignorado`);
    continue;
  }
  guardContainer(next, current);
  const changed = FIELDS.filter(([, get]) => {
    const a = get(current);
    const b = get(next);
    return (a ?? null) !== (b ?? null) && String(a ?? '') !== String(b ?? '');
  });
  if (changed.length > 0) {
    updates.push({ id: next.id, name: next.name, next, changed });
  }
}
const missing = dbRows.filter((p) => !seen.has(p.id));

console.log(`\nAlterações: ${updates.length} · Novos: ${creates.length} · No BD mas fora do ficheiro: ${missing.length}\n`);
for (const u of updates) {
  const parts = u.changed.map(([f, get]) => `${f}: «${get(dbById.get(u.id)) ?? '—'}» → «${get(u.next) ?? '—'}»`);
  console.log(`  ~ [${u.id}] ${u.name}: ${parts.join(' · ')}`);
}
for (const c of creates) console.log(`  + NOVO: ${c.name} (${c.area}/${c.category ?? '—'})`);
if (missing.length) {
  console.log(`  (fora do ficheiro, mantidos: ${missing.slice(0, 10).map((p) => p.name).join(', ')}${missing.length > 10 ? '…' : ''})`);
}

if (!APPLY) {
  console.log('\nDry run — nada foi alterado. Repetir com --apply para gravar.');
  process.exit(0);
}

for (const u of updates) {
  const p = u.next;
  await sql`
    UPDATE products SET
      active = ${p.active}, name = ${p.name}, area = ${p.area},
      category = ${p.category}, unit = ${p.unit}, pack_size = ${p.pack_size},
      supplier = ${p.supplier}, price_net = ${p.price_net}, iva = ${p.iva},
      min_level = ${p.min_level},
      count_parts = ${p.count_parts.length ? p.count_parts : null},
      zonesoft_name = ${p.zonesoft_name}, units_per_sale = ${p.units_per_sale},
      notes = ${p.notes}
    WHERE id = ${u.id}`;
}
for (const p of creates) {
  await sql`
    INSERT INTO products (active, name, area, category, unit, pack_size, supplier,
                          price_net, iva, min_level, count_parts, zonesoft_name,
                          units_per_sale, notes)
    VALUES (${p.active}, ${p.name}, ${p.area}, ${p.category}, ${p.unit},
            ${p.pack_size}, ${p.supplier}, ${p.price_net}, ${p.iva}, ${p.min_level},
            ${p.count_parts.length ? p.count_parts : null}, ${p.zonesoft_name},
            ${p.units_per_sale}, ${p.notes})
    ON CONFLICT (name) DO NOTHING`;
}
console.log(`\nAplicado: ${updates.length} atualizados, ${creates.length} criados. ✅`);
