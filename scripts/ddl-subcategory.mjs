#!/usr/bin/env node
/**
 * DDL da «subcategoria» — só a parte nova de scripts/setup.mjs, para aplicar
 * numa base de dados em produção sem correr o setup inteiro.
 *
 *   node scripts/ddl-subcategory.mjs
 *
 * Aditivo e repetível: uma coluna nova (vazia) na tabela products. Não toca
 * em dados. Tem de correr ANTES de publicar o código que escreve esta coluna
 * (PATCH /api/products/:id passa a referi-la sempre).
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

// Subcategoria: texto livre, opcional, que arruma os produtos dentro da
// categoria (Economato › Loiça, Limpeza, WC…).
await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS subcategory text`;

const cols = await sql`
  SELECT column_name, data_type, is_nullable FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'subcategory'`;
console.table(cols);
if (cols.length !== 1 || cols[0].data_type !== 'text' || cols[0].is_nullable !== 'YES') {
  console.error('❌ A coluna products.subcategory não ficou como esperado.');
  process.exit(1);
}
console.log('✅ DDL aplicado e verificado.');
