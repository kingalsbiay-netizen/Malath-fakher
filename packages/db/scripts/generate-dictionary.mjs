// توليد قاموس بيانات كامل (جدول، عمود، نوع، NULL، افتراضي، وصف) من قاعدة بيانات حيّة
// الاستخدام: node packages/db/scripts/generate-dictionary.mjs [MIGRATOR_DATABASE_URL]
// الناتج: docs/database/data-dictionary.generated.md
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { env, repoRoot } from './env.mjs';

const { Client } = pg;
const url = process.argv[2] ?? env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';
const outFile = path.join(repoRoot, 'docs', 'database', 'data-dictionary.generated.md');

const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

async function main() {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const tables = await client.query(`
      SELECT c.relname AS table_name, obj_description(c.oid, 'pg_class') AS table_comment
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         AND c.relname <> '_prisma_migrations'
       ORDER BY c.relname`);

    const cols = await client.query(`
      SELECT table_name, ordinal_position, column_name, data_type, udt_name, is_nullable, column_default,
             character_maximum_length, numeric_precision, numeric_scale, col_description(format('%I.%I', table_schema, table_name)::regclass, ordinal_position) AS comment
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
       ORDER BY table_name, ordinal_position`);

    const byTable = new Map();
    for (const col of cols.rows) {
      if (!byTable.has(col.table_name)) byTable.set(col.table_name, []);
      byTable.get(col.table_name).push(col);
    }

    const lines = [
      '# قاموس البيانات المُولَّد آلياً — ملاذ فاخر',
      '',
      `> تم التوليد من قاعدة البيانات الحيّة بتاريخ ${new Date().toISOString()}. لا تُحرّر هذا الملف يدوياً؛ أعد التوليد بالأمر: \`node packages/db/scripts/generate-dictionary.mjs\`.`,
      '',
    ];

    for (const t of tables.rows) {
      lines.push(`## ${t.table_name}`);
      if (t.table_comment) lines.push('', `**الوصف:** ${t.table_comment}`);
      lines.push('', '| # | العمود | النوع | NULL | الافتراضي | الوصف |', '|---|---|---|---|---|---|');
      for (const c of byTable.get(t.table_name) ?? []) {
        let type = c.data_type === 'USER-DEFINED' ? c.udt_name : c.data_type;
        if (c.character_maximum_length) type += `(${c.character_maximum_length})`;
        else if (c.numeric_precision && c.numeric_scale !== null && /numeric|decimal/i.test(c.data_type)) type += `(${c.numeric_precision},${c.numeric_scale})`;
        lines.push(
          `| ${c.ordinal_position} | \`${c.column_name}\` | ${esc(type)} | ${c.is_nullable === 'YES' ? '✓' : '—'} | ${esc(c.column_default ?? '')} | ${esc(c.comment ?? '')} |`,
        );
      }
      lines.push('');
    }

    fs.writeFileSync(outFile, lines.join('\n'), 'utf8');
    console.log(`✅ تم توليد قاموس البيانات: ${outFile} (${tables.rowCount} جدولاً)`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ generate-dictionary فشل:', err.message ?? err);
  process.exit(1);
});
