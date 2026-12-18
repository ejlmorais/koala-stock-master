#!/usr/bin/env node
/**
 * DDL das «datas de validade» — só a parte nova de scripts/setup.mjs, para
 * aplicar numa base de dados em produção sem correr o setup inteiro.
 *
 *   node scripts/ddl-expiry.mjs
 *
 * Aditivo e repetível: uma coluna nova (vazia) e uma regra na tabela products.
 * Não toca em dados. Tem de correr ANTES de publicar o código que escreve esta
 * coluna (PATCH /api/products/:id passa a referi-la sempre).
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

// Datas de validade («AAAA-MM-DD», por ordem): opcionais, no máximo três.
await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS expiry_dates text[]`;
await sql`ALTER TABLE products DROP CONSTRAINT IF EXISTS products_expiry_dates`;
await sql`
  ALTER TABLE products ADD CONSTRAINT products_expiry_dates CHECK (
    expiry_dates IS NULL
    OR array_to_string(expiry_dates, ',') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(,[0-9]{4}-[0-9]{2}-[0-9]{2}){0,2}$'
  )`;

const cols = await sql`
  SELECT column_name, data_type, udt_name FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'expiry_dates'`;
console.table(cols);

// A regra apanha exatamente o que deve?
const probe = await sql`
  SELECT label,
         array_to_string(dates, ',') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(,[0-9]{4}-[0-9]{2}-[0-9]{2}){0,2}$' AS allowed
  FROM (VALUES
    ('uma', ARRAY['2027-01-15']),
    ('três', ARRAY['2027-01-15', '2027-02-01', '2027-03-10']),
    ('quatro', ARRAY['2027-01-15', '2027-02-01', '2027-03-10', '2027-04-01']),
    ('vazia', ARRAY[]::text[]),
    ('formato pt', ARRAY['15/01/2027'])
  ) AS t(label, dates)`;
console.table(probe);
const expected = { uma: true, 'três': true, quatro: false, vazia: false, 'formato pt': false };
const wrong = probe.filter((p) => p.allowed !== expected[p.label]);
if (cols.length !== 1 || wrong.length > 0) {
  console.error('❌ A coluna ou a regra products_expiry_dates não ficou como esperado:', wrong);
  process.exit(1);
}
console.log('✅ DDL aplicado e verificado.');
