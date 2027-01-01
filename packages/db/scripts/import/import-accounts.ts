
import { PrismaClient } from '@prisma/client';
import * as XLSX from 'xlsx';
import * as fs from 'fs';

const prisma = new PrismaClient();

async function importAccounts() {
  const filePath = 'C:/Users/ASUS/.deepai-code/userdata/attachments/5a4fc98f-302e-4ba6-822d-c490612d5f44-3eaedf91-c754-437b-b3bd-57139d708158-xlsx.xlsx';
  const fileBuffer = fs.readFileSync(filePath);
  const wb = XLSX.read(fileBuffer, { type: 'buffer' });
  const sheet = wb.Sheets['الحسابات'];
  const rawData = XLSX.utils.sheet_to_json(sheet);

  const report = {
    totalParsed: rawData.length,
    imported: 0,
    errors: [],
    skipped: 0
  };

  const tenant = await prisma.tenant.findFirst();
  if (!tenant) {
    console.error('No tenant found.');
    return;
  }

  for (const row of rawData) {
    try {
      const accountData = {
        tenant_id: tenant.id,
        code: String(row['الكود']),
        old_code: row['الكود القديم'] ? String(row['الكود القديم']) : null,
        name_ar: row['الاسم العربي'],
        name_en: row['الاسم الإنجليزي'],
        type: mapType(row['النوع (مقترح)']),
        statement_item: row['بند القائمة (مقترح)'],
        is_control: !!row['دفتر مساعد (مقترح)'],
        sub_ledger_type: row['دفتر مساعد (مقترح)'] || null
      };

      await prisma.glAccount.create({ data: accountData });
      report.imported++;
    } catch (e) {
      report.errors.push({ code: row['الكود'], error: e.message });
    }
  }

  console.log('Import Report:', JSON.stringify(report, null, 2));
}

function mapType(typeStr) {
  if (typeStr === 'أصل') return 'asset';
  if (typeStr === 'التزام') return 'liability';
  if (typeStr === 'حقوق ملكية') return 'equity';
  if (typeStr === 'إيراد') return 'revenue';
  if (typeStr === 'مصروف') return 'expense';
  return 'expense';
}

importAccounts().catch(console.error).finally(() => prisma.$disconnect());
