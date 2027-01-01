
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AccountingService } from './accounting.service';

@Injectable()
export class VatPostingService {
  private prisma = new PrismaClient();

  constructor(private accountingService: AccountingService) {}

  async postInvoiceToGL(invoiceId: string, userId: string) {
    const invoice: any = await this.prisma.$queryRaw`
      SELECT i.id, i.branch_id, i.tenant_id, i.subtotal, i.tax_total, i.total, i.issue_date
      FROM invoices i WHERE i.id = ${invoiceId}::uuid
    `;
    if (!invoice || !invoice.length) throw new Error('Invoice not found');

    const inv = invoice[0];
    const branchId = inv.branch_id;
    const tenantId = inv.tenant_id;
    const subtotal = Number(inv.subtotal);
    const taxTotal = Number(inv.tax_total);
    const total = Number(inv.total);

    // Revenue account (411101) and VAT Output (213101)
    const revenueAccount = '411101';
    const vatAccount = '213101';

    await this.accountingService.createJournalEntry({
      tenantId,
      branchId,
      docType: 'INV',
      docDate: inv.issue_date || new Date().toISOString(),
      description: `ترحيل فاتورة #${invoiceId}`,
      userId,
      lines: [
        { accountCode: revenueAccount, debit: 0, credit: subtotal, description: 'إيراد' },
        { accountCode: vatAccount, debit: 0, credit: taxTotal, description: 'ضريبة القيمة المضافة المستحقة' },
        { accountCode: '112101', debit: total, credit: 0, description: 'ذمم النزلاء (مبيعات)' }
      ]
    });

    return { status: 'posted', invoiceId };
  }
}
