#!/usr/bin/env node
/**
 * Desfaz scripts/migrate-containers.mjs a partir da cópia de segurança
 * (tabela container_migration_backup): produtos, stock, receitas, contagens e
 * movimentos voltam exatamente ao que eram antes da migração.
 *
 *   node scripts/restore-containers.mjs            plano (só leitura)
 *   node scripts/restore-containers.mjs --rehearse executa tudo e DESFAZ (prova o SQL)
 *   node scripts/restore-containers.mjs --apply    repõe
 *
 * Só repõe se NADA tiver mexido nesses produtos depois da migração (contagens,
 * vendas, receções, acertos, edições de recipiente): repor por cima de
 * atividade nova apagava-a. Nesse caso recusa-se e diz o que encontrou — o
 * caminho passa a ser corrigir produto a produto (capacidade, recontagem).
 *
 * No fim a cópia de segurança muda de nome (container_migration_backup_undone_…),
 * para a migração poder voltar a correr mais tarde.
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
const REHEARSE = process.argv.includes('--rehearse');
if (APPLY && REHEARSE) {
  console.error('Escolha --rehearse ou --apply, não os dois.');
  process.exit(1);
}
const sql = neon(process.env.DATABASE_URL);

const exists = (await sql`SELECT to_regclass('public.container_migration_backup') AS t`)[0].t !== null;
if (!exists) {
  console.error('Não há cópia de segurança (container_migration_backup): a migração não correu, ou já foi desfeita.');
  process.exit(1);
}

const backup = await sql`SELECT kind, ref, data, saved_at FROM container_migration_backup ORDER BY id`;
const of = (kind) => backup.filter((b) => b.kind === kind);
const bProducts = of('product');
const bLevels = of('stock_level');
const bRecipes = of('sale_component');
const bCounts = of('stock_count');
const bMoves = of('stock_movement');
const ids = bProducts.map((b) => Number(b.ref));
const savedAt = (await sql`SELECT max(saved_at) AS t, min(saved_at) AS t0 FROM container_migration_backup`)[0];
// Os instantes comparam-se SEMPRE dentro do SQL: lidos para JavaScript perdem
// os microssegundos e os movimentos da própria migração (gravados no mesmo
// instante da cópia) pareciam «posteriores».

// O que a migração ACRESCENTOU (não tem imagem anterior — apaga-se):
// contagens «convertidas» (1 s depois da contagem real) e movimentos de acerto.
const synthetic = await sql`
  SELECT c.id, c.product_id FROM stock_counts c
  JOIN container_migration_backup b
    ON b.kind = 'stock_count' AND (b.data ->> 'product_id')::int = c.product_id
  WHERE c.created_at = (b.data ->> 'created_at')::timestamptz + interval '1 second'
    AND c.container_qty IS NOT NULL
    AND c.note LIKE 'Contagem de % convertida para recipientes:%'`;
const adjustments = await sql`
  SELECT m.id, m.product_id FROM stock_movements m
  WHERE m.product_id = ANY(${ids}::int[])
    AND m.created_by = 'migração' AND m.reason = 'adjustment' AND m.ref_type = 'count'
    AND m.note LIKE 'Conversão para recipientes:%'
    AND m.created_at >= (SELECT min(saved_at) FROM container_migration_backup)`;

// Atividade posterior à migração nestes produtos.
const laterCounts = await sql`
  SELECT c.id, c.product_id, p.name, c.created_at FROM stock_counts c JOIN products p ON p.id = c.product_id
  WHERE c.product_id = ANY(${ids}::int[])
    AND c.created_at > (SELECT max(saved_at) FROM container_migration_backup)
  ORDER BY c.created_at`;
const laterMoves = await sql`
  SELECT m.id, m.product_id, p.name, m.reason, m.ref_type, m.delta::float8 AS delta, m.created_at
  FROM stock_movements m JOIN products p ON p.id = m.product_id
  WHERE m.product_id = ANY(${ids}::int[])
    AND m.created_at > (SELECT max(saved_at) FROM container_migration_backup)
    AND NOT (m.id = ANY(${adjustments.map((a) => a.id)}::int[]))
  ORDER BY m.created_at`;
// Recipientes editados depois da migração (a capacidade ou o nome já não são os que ela pôs)
// não se conseguem distinguir aqui sem o plano; os movimentos 'container_change' denunciam-nos.

const when = new Date(savedAt.t).toLocaleString('pt-PT', { timeZone: 'Europe/Lisbon' });
console.log(`\nCópia de segurança de ${when}: ${bProducts.length} produtos, ${bLevels.length} níveis de stock, ` +
  `${bRecipes.length} receitas, ${bCounts.length} contagens, ${bMoves.length} vendas reescritas.`);
console.log(`A migração acrescentou ${synthetic.length} contagens «convertidas» e ${adjustments.length} movimentos de acerto (serão apagados).`);

const current = await sql`
  SELECT p.id, p.name, p.unit, p.container_name, p.container_qty::float8 AS cq, p.min_level::float8 AS min,
         COALESCE((SELECT SUM(qty) FROM stock_levels l WHERE l.product_id = p.id), 0)::float8 AS qty
  FROM products p WHERE p.id = ANY(${ids}::int[]) ORDER BY p.name`;
const beforeLevel = new Map();
for (const l of bLevels) beforeLevel.set(Number(l.ref), (beforeLevel.get(Number(l.ref)) ?? 0) + Number(l.data.qty));
const beforeProduct = new Map(bProducts.map((b) => [Number(b.ref), b.data]));
console.log('\nO que volta atrás:');
for (const c of current) {
  const b = beforeProduct.get(c.id);
  const bits = [];
  const lvl = beforeLevel.get(c.id) ?? 0;
  if (Math.abs(lvl - c.qty) > 1e-9) bits.push(`stock ${c.qty} → ${lvl} ${b.unit}`);
  if ((b.min_level === null ? null : Number(b.min_level)) !== c.min) bits.push(`mínimo ${c.min ?? '—'} → ${b.min_level ?? '—'}`);
  if (b.name !== c.name) bits.push(`nome → «${b.name}»`);
  if (b.unit !== c.unit) bits.push(`unidade → «${b.unit}»`);
  if (c.container_name !== null) bits.push(`sem recipiente (era ${c.container_name} de ${c.cq})`);
  if (bits.length) console.log(`  [${String(c.id).padStart(3)}] ${c.name}: ${bits.join(' · ')}`);
}

const problems = [];
if (laterCounts.length > 0) {
  problems.push(`${laterCounts.length} contagem(ns) depois da migração (ex.: ${laterCounts.slice(0, 5).map((c) => c.name).join(', ')})`);
}
if (laterMoves.length > 0) {
  problems.push(`${laterMoves.length} movimento(s) de stock depois da migração (ex.: ${laterMoves.slice(0, 5).map((m) => `${m.name} ${m.reason} ${m.delta}`).join('; ')})`);
}
if (problems.length > 0) {
  console.log(`\n❌ Não é seguro repor — houve atividade nestes produtos depois da migração:\n  - ${problems.join('\n  - ')}`);
  console.log('   Repor apagava essa atividade. Corrija produto a produto (capacidade no editor, ou recontagem).');
  process.exit(1);
}
if (!APPLY && !REHEARSE) {
  console.log('\nPlano apenas — nada foi alterado. Ensaio: --rehearse · Repor: --apply');
  process.exit(0);
}

// ───────────────────────── transação ─────────────────────────
const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
const undone = `container_migration_backup_undone_${stamp}`;
if (!/^[a-z_0-9]+$/.test(undone)) throw new Error('nome de tabela inválido');

const q = [];
q.push(sql`SELECT id FROM products WHERE id = ANY(${ids}::int[]) ORDER BY id FOR NO KEY UPDATE`);
// Guarda: continua a não haver atividade posterior (a mesma verificação, dentro da transação).
q.push(sql`
  SELECT 1 / (CASE WHEN
    (SELECT count(*) FROM stock_counts WHERE product_id = ANY(${ids}::int[])
       AND created_at > (SELECT max(saved_at) FROM container_migration_backup)) = 0
    AND (SELECT count(*) FROM stock_movements WHERE product_id = ANY(${ids}::int[])
       AND created_at > (SELECT max(saved_at) FROM container_migration_backup)
       AND NOT (id = ANY(${adjustments.map((a) => a.id)}::int[]))) = 0
  THEN 1 ELSE 0 END) AS ok`);
// Guarda: as linhas acrescentadas pela migração são exatamente as que foram lidas.
q.push(sql`
  SELECT 1 / (CASE WHEN
    (SELECT count(*) FROM stock_counts WHERE id = ANY(${synthetic.map((s) => s.id)}::int[])) = ${synthetic.length}
    AND (SELECT count(*) FROM stock_movements WHERE id = ANY(${adjustments.map((a) => a.id)}::int[])) = ${adjustments.length}
  THEN 1 ELSE 0 END) AS ok`);
// As regras da tabela só são verificadas no fim de cada instrução: os
// campos de contagem e o recipiente voltam juntos.
q.push(sql`
  UPDATE products p SET
    name = b.data ->> 'name',
    unit = b.data ->> 'unit',
    min_level = (b.data ->> 'min_level')::numeric,
    pack_size = (b.data ->> 'pack_size')::numeric,
    packaging = CASE WHEN jsonb_typeof(b.data -> 'packaging') = 'null' THEN NULL ELSE b.data -> 'packaging' END,
    count_parts = CASE WHEN jsonb_typeof(b.data -> 'count_parts') = 'array'
                       THEN ARRAY(SELECT jsonb_array_elements_text(b.data -> 'count_parts')) ELSE NULL END,
    container_name = b.data ->> 'container_name',
    container_qty = (b.data ->> 'container_qty')::numeric
  FROM container_migration_backup b
  WHERE b.kind = 'product' AND p.id = b.ref::int`);
q.push(sql`
  UPDATE stock_levels l SET qty = (b.data ->> 'qty')::numeric, updated_at = (b.data ->> 'updated_at')::timestamptz
  FROM container_migration_backup b
  WHERE b.kind = 'stock_level' AND l.product_id = b.ref::int AND l.area = b.data ->> 'area'`);
q.push(sql`
  UPDATE sale_components sc SET qty_per_sale = (b.data ->> 'qty_per_sale')::numeric
  FROM container_migration_backup b
  WHERE b.kind = 'sale_component'
    AND sc.zs_code = b.data ->> 'zs_code' AND sc.product_id = (b.data ->> 'product_id')::int`);
// Guarda: todas as receitas da cópia voltaram ao valor antigo (uma receita
// apagada entretanto, ou com o produto trocado, pára tudo).
q.push(sql`
  SELECT 1 / (CASE WHEN NOT EXISTS (
    SELECT 1 FROM container_migration_backup b
    WHERE b.kind = 'sale_component' AND NOT EXISTS (
      SELECT 1 FROM sale_components sc
      WHERE sc.zs_code = b.data ->> 'zs_code' AND sc.product_id = (b.data ->> 'product_id')::int
        AND sc.qty_per_sale = (b.data ->> 'qty_per_sale')::numeric))
  THEN 1 ELSE 0 END) AS ok`);
q.push(sql`DELETE FROM stock_counts WHERE id = ANY(${synthetic.map((s) => s.id)}::int[])`);
q.push(sql`
  UPDATE stock_counts c SET container_qty = (b.data ->> 'container_qty')::numeric
  FROM container_migration_backup b
  WHERE b.kind = 'stock_count' AND c.id = b.ref::int`);
q.push(sql`DELETE FROM stock_movements WHERE id = ANY(${adjustments.map((a) => a.id)}::int[])`);
q.push(sql`
  UPDATE stock_movements m SET delta = (b.data ->> 'delta')::numeric, note = b.data ->> 'note'
  FROM container_migration_backup b
  WHERE b.kind = 'stock_movement' AND m.id = b.ref::int`);
// Guarda final: nenhum dos produtos ficou com recipiente e o stock é o da cópia.
q.push(sql`
  SELECT 1 / (CASE WHEN
    (SELECT count(*) FROM products WHERE id = ANY(${ids}::int[]) AND (container_name IS NOT NULL OR container_qty IS NOT NULL)) = 0
    AND NOT EXISTS (
      SELECT 1 FROM container_migration_backup b
      JOIN stock_levels l ON l.product_id = b.ref::int AND l.area = b.data ->> 'area'
      WHERE b.kind = 'stock_level' AND l.qty <> (b.data ->> 'qty')::numeric)
  THEN 1 ELSE 0 END) AS ok`);
q.push(sql.query(`ALTER TABLE container_migration_backup RENAME TO ${undone}`));
q.push(sql.query(`ALTER SEQUENCE IF EXISTS container_migration_backup_id_seq RENAME TO ${undone}_id_seq`));
q.push(sql.query(`ALTER INDEX IF EXISTS container_migration_backup_pkey RENAME TO ${undone}_pkey`));
if (REHEARSE) q.push(sql`SELECT ('ENSAIO_OK_' || count(*))::int AS x FROM products`);

console.log(`\n${REHEARSE ? 'Ensaio' : 'A repor'}: ${q.length} instruções numa transação…`);
try {
  await sql.transaction(q);
} catch (err) {
  const message = String(err?.message ?? err);
  if (REHEARSE && message.includes('ENSAIO_OK_')) {
    console.log('✅ Ensaio completo: todas as instruções e guardas passaram; a transação foi desfeita (nada foi alterado).');
    process.exit(0);
  }
  console.error(`\n❌ Falhou — a transação foi desfeita, nada foi alterado.\n   ${message}`);
  if (err?.code === '22012') {
    console.error('   (divisão por zero = uma guarda não passou: algo mudou desde a leitura. Volte a correr o plano.)');
  }
  process.exit(1);
}
if (REHEARSE) {
  console.error('O ensaio devia ter sido desfeito e não foi — verifique a base de dados.');
  process.exit(1);
}
const left = await sql`
  SELECT count(*)::int AS n FROM products
  WHERE id = ANY(${ids}::int[]) AND (container_name IS NOT NULL OR container_qty IS NOT NULL)`;
console.log(left[0].n === 0
  ? `✅ Reposto: ${ids.length} produtos como estavam antes da migração. A cópia de segurança ficou em ${undone}.`
  : `⚠️ Reposto, mas ${left[0].n} produto(s) ainda têm recipiente — verifique.`);
