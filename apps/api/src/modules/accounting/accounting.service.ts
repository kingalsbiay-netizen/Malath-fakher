
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class AccountingService {
  private prisma = new PrismaClient();

  async createJournalEntry(data: {
    tenantId: string;
    branchId: string;
    docType: string;
    docDate: string;
    description: string;
    lines: Array<{
      accountCode: string;
      debit: number;
      credit: number;
      departmentId?: string;
      cashBoxId?: string;
      subLedgerId?: string;
      description?: string;
    }>;
    userId: string;
  }) {
    // 1. Validate balance
    const totalDebit = data.lines.reduce((sum, l) => sum + l.debit, 0);
    const totalCredit = data.lines.reduce((sum, l) => sum + l.credit, 0);

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      throw new BadRequestException(`Journal entry must be balanced. Debit: ${totalDebit}, Credit: ${totalCredit}`);
    }

    // 2. Get document sequence (Zero-gap numbering per Branch + DocType + Year)
    const year = new Date(data.docDate).getFullYear().toString();
    const sequenceKey = `${data.branchId}-${data.docType}-${year}`;

    const seq = await this.prisma.documentSequence.upsert({
      where: {
        branch_id_doc_type_period_key: {
          branch_id: data.branchId,
          doc_type: data.docType,
          period_key: year,
        }
      },
      update: { last_number: { increment: 1 } },
      create: {
        tenant_id: data.tenantId,
        branch_id: data.branchId,
        doc_type: data.docType,
        period_key: year,
        last_number: 1,
      }
    });

    const entryNumber = Number(seq.last_number);
    const displayNumber = `${data.docType}-${year}-${String(entryNumber).padStart(5, '0')}`;

    // 3. Resolve accounts and create entry & lines in a transaction
    return await this.prisma.$transaction(async (tx) => {
      // Create Header
      const entry = await tx.glJournalEntry.create({
        data: {
          tenant_id: data.tenantId,
          branch_id: data.branchId,
          entry_number: entryNumber,
          display_number: displayNumber,
          doc_type: data.docType,
          doc_date: new Date(data.docDate),
          description: data.description,
          status: 'draft',
          total_debit: totalDebit,
          total_credit: totalCredit,
          created_by: data.userId,
        }
      });

      // Create Lines
      for (const line of data.lines) {
        const account = await tx.glAccount.findUnique({ where: { code: line.accountCode } });
        if (!account) {
          throw new NotFoundException(`Account with code ${line.accountCode} not found.`);
        }

        await tx.glJournalLine.create({
          data: {
            tenant_id: data.tenantId,
            entry_id: entry.id,
            account_id: account.id,
            branch_id: data.branchId,
            department_id: line.departmentId,
            cash_box_id: line.cashBoxId,
            sub_ledger_id: line.subLedgerId,
            debit: line.debit,
            credit: line.credit,
            description: line.description || data.description,
          }
        });
      }

      return entry;
    });
  }

  async postJournalEntry(entryId: string, userId: string) {
    const entry = await this.prisma.glJournalEntry.findUnique({ where: { id: entryId } });
    if (!entry) throw new NotFoundException('Journal entry not found.');
    if (entry.status === 'posted') throw new BadRequestException('Entry already posted.');

    return await this.prisma.glJournalEntry.update({
      where: { id: entryId },
      data: {
        status: 'posted',
        posted_at: new Date(),
        posted_by: userId,
      }
    });
  }

  async reverseJournalEntry(entryId: string, userId: string, reason: string) {
    const entry = await this.prisma.glJournalEntry.findUnique({ where: { id: entryId } });
    if (!entry) throw new NotFoundException('Journal entry not found.');
    if (entry.status !== 'posted') throw new BadRequestException('Only posted entries can be reversed.');

    const lines = await this.prisma.glJournalLine.findMany({ where: { entry_id: entryId } });

    // Create reversing entry
    const reverseLines = lines.map(l => ({
      accountCode: '', // we will map by account id in transaction
      accountId: l.account_id,
      debit: Number(l.credit),
      credit: Number(l.debit),
      departmentId: l.department_id,
      cashBoxId: l.cash_box_id,
      subLedgerId: l.sub_ledger_id,
      description: `قيد عكسي لـ ${entry.display_number}: ${reason}`
    }));

    // Perform reversal transaction
    const year = new Date().getFullYear().toString();
    const seq = await this.prisma.documentSequence.upsert({
      where: {
        branch_id_doc_type_period_key: {
          branch_id: entry.branch_id,
          doc_type: 'REV',
          period_key: year,
        }
      },
      update: { last_number: { increment: 1 } },
      create: {
        tenant_id: entry.tenant_id,
        branch_id: entry.branch_id,
        doc_type: 'REV',
        period_key: year,
        last_number: 1,
      }
    });

    const entryNumber = Number(seq.last_number);
    const displayNumber = `REV-${year}-${String(entryNumber).padStart(5, '0')}`;

    return await this.prisma.$transaction(async (tx) => {
      const revEntry = await tx.glJournalEntry.create({
        data: {
          tenant_id: entry.tenant_id,
          branch_id: entry.branch_id,
          entry_number: entryNumber,
          display_number: displayNumber,
          doc_type: 'REV',
          doc_date: new Date(),
          description: `قيد عكسي لـ ${entry.display_number}: ${reason}`,
          status: 'posted', // posted directly as a reversing entry
          total_debit: entry.total_credit,
          total_credit: entry.total_debit,
          posted_at: new Date(),
          posted_by: userId,
          created_by: userId,
        }
      });

      for (const l of lines) {
        await tx.glJournalLine.create({
          data: {
            tenant_id: entry.tenant_id,
            entry_id: revEntry.id,
            account_id: l.account_id,
            branch_id: l.branch_id,
            department_id: l.department_id,
            cash_box_id: l.cash_box_id,
            sub_ledger_id: l.sub_ledger_id,
            debit: l.credit,
            credit: l.debit,
            description: `قيد عكسي: ${l.description || ''}`,
          }
        });
      }

      return revEntry;
    });
  }
}
