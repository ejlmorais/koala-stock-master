#!/usr/bin/env node
/**
 * DDL dos «recipientes de contagem» — só a parte nova de scripts/setup.mjs,
 * para aplicar numa base de dados em produção sem correr o setup inteiro.
 *
 *   node scripts/ddl-containers.mjs
 *
 * Aditivo e repetível: colunas novas (vazias), duas regras na tabela products
 * e mais casas decimais no preço. Não toca em dados. Tem de correr ANTES de
 * publicar o código que lê estas colunas, e antes de scripts/migrate-containers.mjs.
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
const sql = neon(process.env.DATABASE_URL);

// Recipiente de contagem (Garrafa de 70 cl…): capacidade NA UNIDADE DE STOCK.
await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS container_name text`;
await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS container_qty numeric(12,3)`;
// Capacidade em vigor em cada contagem.
await sql`ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS container_qty numeric(12,3)`;
// Nome e capacidade andam juntos; capacidade positiva.
await sql`ALTER TABLE products DROP CONSTRAINT IF EXISTS products_container_pair`;
await sql`
  ALTER TABLE products ADD CONSTRAINT products_container_pair CHECK (
    (container_name IS NULL AND container_qty IS NULL)
    OR (container_name IS NOT NULL AND btrim(container_name) <> '' AND container_qty > 0)
  )`;
// Com recipiente não há campos de contagem com multiplicador («Embalagens*50»).
await sql`ALTER TABLE products DROP CONSTRAINT IF EXISTS products_container_no_multiplier`;
await sql`
  ALTER TABLE products ADD CONSTRAINT products_container_no_multiplier CHECK (
    container_qty IS NULL
    OR count_parts IS NULL
    OR array_to_string(count_parts, chr(10)) !~ '[*][0-9]+([.,][0-9]+)?[[:space:]]*($|\n)'
  )`;
// Preço por unidade de stock com 6 casas (escreve-se por recipiente).
await sql`ALTER TABLE products ALTER COLUMN price_net TYPE numeric(14,6)`;

const cols = await sql`
  SELECT table_name, column_name, data_type, numeric_precision AS prec, numeric_scale AS scale
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND ((table_name = 'products' AND column_name IN ('container_name', 'container_qty', 'price_net'))
      OR (table_name = 'stock_counts' AND column_name = 'container_qty'))
  ORDER BY 1, 2`;
console.table(cols);
const rules = await sql`
  SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
  WHERE conrelid = 'public.products'::regclass AND contype = 'c' ORDER BY conname`;
for (const r of rules) console.log(`${r.conname}: ${r.def}`);

// A regra dos multiplicadores apanha exatamente o que deve?
const probe = await sql`
  SELECT label,
         array_to_string(ARRAY[label, 'Frios'], chr(10))
           !~ '[*][0-9]+([.,][0-9]+)?[[:space:]]*($|\n)' AS allowed_first,
         array_to_string(ARRAY['Frios', label], chr(10))
           !~ '[*][0-9]+([.,][0-9]+)?[[:space:]]*($|\n)' AS allowed_last
  FROM unnest(ARRAY['Armazém', '!Vazios', 'cl na garrafa aberta', 'Caixa 2*3 un',
                    'Embalagens*50', 'Garrafas fechadas*70', 'A*1,5']) AS label`;
console.table(probe);
const expected = { 'Armazém': true, '!Vazios': true, 'cl na garrafa aberta': true, 'Caixa 2*3 un': true,
  'Embalagens*50': false, 'Garrafas fechadas*70': false, 'A*1,5': false };
const wrong = probe.filter((p) => p.allowed_first !== expected[p.label] || p.allowed_last !== expected[p.label]);
if (wrong.length > 0) {
  console.error('❌ A regra products_container_no_multiplier não se comporta como esperado:', wrong);
  process.exit(1);
}
console.log('✅ DDL aplicado e verificado.');
