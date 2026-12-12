#!/usr/bin/env node
/**
 * Acertos pedidos pelo Emanuel em 12/12/2026, a correr DEPOIS de
 * migrate-containers.mjs:
 *
 *  - Pickles: fica só o «Pickles (balde)» (134). O produto 523 «Pickles»
 *    (em g, com a receita do Pica Pau mas sem compras) é desativado e passa a
 *    chamar-se «Pickles (antigo)» — o nome «Pickles» coincide com um artigo
 *    do Zonesoft e não deve ligar a nada.
 *  - Pica Pau e Chouriço Assado levam ~50 g de pickles cada (0,05 kg do 134).
 *  - Sangria Espumante: 7 cl de Ginja (estava 7,14).
 *
 *   node scripts/fix-pickles-sangria.mjs           plano (só leitura)
 *   node scripts/fix-pickles-sangria.mjs --apply   grava (uma transação, com guardas)
 *
 * Para desfazer: o plano imprime os valores atuais.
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
const sql = neon(process.env.DATABASE_URL);

const OLD = 523; // «Pickles» (g)
const KEEP = 134; // «Pickles (balde)» (kg)
const PICA_PAU = '48';
const CHOURICO = '153';
const SANGRIA = '99';
const GINJA = 69;

const products = await sql`
  SELECT id, name, unit, active FROM products WHERE id IN (${OLD}, ${KEEP}, ${GINJA}) ORDER BY id`;
const recipes = await sql`
  SELECT sc.zs_code, sc.product_id, sc.qty_per_sale::float8 AS qty, z.name AS sale
  FROM sale_components sc LEFT JOIN zs_products z ON z.code = sc.zs_code
  WHERE sc.zs_code IN (${PICA_PAU}, ${CHOURICO}, ${SANGRIA})
  ORDER BY sc.zs_code, sc.product_id`;

console.log('\nProdutos:');
for (const p of products) console.log(`  [${p.id}] ${p.name} (${p.unit})${p.active ? '' : ' — desativado'}`);
console.log('Receitas atuais:');
for (const r of recipes) console.log(`  ${r.sale} (${r.zs_code}) → produto ${r.product_id}: ${r.qty}`);

const problems = [];
const prod = (id) => products.find((p) => p.id === id);
const rec = (zs, pid) => recipes.find((r) => r.zs_code === zs && r.product_id === pid);
if (prod(OLD)?.name !== 'Pickles' || !prod(OLD)?.active || prod(OLD)?.unit !== 'g') {
  problems.push('o produto 523 já não é o «Pickles» ativo em g');
}
if (prod(KEEP)?.name !== 'Pickles (balde)' || !prod(KEEP)?.active || prod(KEEP)?.unit !== 'kg') {
  problems.push('o produto 134 já não é o «Pickles (balde)» ativo em kg');
}
if (rec(PICA_PAU, OLD)?.qty !== 100) problems.push('Pica Pau → Pickles (523) já não é 100 g');
if (rec(PICA_PAU, KEEP)) problems.push('Pica Pau já tem o Pickles (balde)');
if (rec(CHOURICO, KEEP)) problems.push('Chouriço Assado já tem o Pickles (balde)');
if (rec(SANGRIA, GINJA)?.qty !== 7.14) problems.push('Sangria Espumante → Ginja já não é 7,14 cl');

console.log('\nPlano:');
console.log('  Pica Pau: Pickles (523) 100 g → Pickles (balde) 0,05 kg');
console.log('  Chouriço Assado: + Pickles (balde) 0,05 kg');
console.log('  Sangria Espumante: Ginja 7,14 → 7 cl');
console.log('  Produto 523 «Pickles» → desativado, nome «Pickles (antigo)»');
if (problems.length) {
  console.log(`\n❌ Nada pode ser aplicado:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
if (!APPLY) {
  console.log('\nPlano apenas — nada foi alterado. Gravar: --apply');
  process.exit(0);
}

try {
  await sql.transaction([
    sql`
      UPDATE sale_components SET product_id = ${KEEP}, qty_per_sale = 0.05
      WHERE zs_code = ${PICA_PAU} AND product_id = ${OLD} AND qty_per_sale = 100`,
    sql`INSERT INTO sale_components (zs_code, product_id, qty_per_sale) VALUES (${CHOURICO}, ${KEEP}, 0.05)`,
    sql`
      UPDATE sale_components SET qty_per_sale = 7
      WHERE zs_code = ${SANGRIA} AND product_id = ${GINJA} AND qty_per_sale = 7.14`,
    sql`
      UPDATE products SET active = false, name = 'Pickles (antigo)', min_level = NULL
      WHERE id = ${OLD} AND name = 'Pickles' AND active`,
    // Guarda: as quatro alterações ficaram feitas (senão tudo é desfeito).
    sql`
      SELECT 1 / (CASE WHEN
        (SELECT count(*) FROM sale_components WHERE zs_code = ${PICA_PAU} AND product_id = ${KEEP} AND qty_per_sale = 0.05) = 1
        AND (SELECT count(*) FROM sale_components WHERE zs_code = ${PICA_PAU} AND product_id = ${OLD}) = 0
        AND (SELECT count(*) FROM sale_components WHERE zs_code = ${CHOURICO} AND product_id = ${KEEP} AND qty_per_sale = 0.05) = 1
        AND (SELECT count(*) FROM sale_components WHERE zs_code = ${SANGRIA} AND product_id = ${GINJA} AND qty_per_sale = 7) = 1
        AND (SELECT count(*) FROM products WHERE id = ${OLD} AND NOT active AND name = 'Pickles (antigo)') = 1
      THEN 1 ELSE 0 END) AS ok`,
  ]);
} catch (err) {
  if (!err?.code) {
    console.error(`\n❌ Sem resposta da base de dados — verifique se foi gravado antes de repetir.\n   ${err?.message ?? err}`);
  } else {
    console.error(`\n❌ Falhou — a transação foi desfeita, nada foi alterado.\n   ${err.message}`);
  }
  process.exit(1);
}
console.log('\n✅ Aplicado.');
