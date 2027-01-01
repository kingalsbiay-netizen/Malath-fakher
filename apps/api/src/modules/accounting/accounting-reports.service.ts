import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class AccountingReportsService {
  private prisma = new PrismaClient();

  async getTrialBalance(tenantId: string, branchId: string, asOfDate: string) {
    const rows: any[] = await this.prisma.$queryRaw`
      SELECT
        a.code,
        a.name_ar,
        a.type::text AS account_type,
        COALESCE(SUM(l.debit), 0)::float8 AS total_debit,
        COALESCE(SUM(l.credit), 0)::float8 AS total_credit,
        (COALESCE(SUM(l.debit), 0) - COALESCE(SUM(l.credit), 0))::float8 AS balance
      FROM gl_accounts a
      LEFT JOIN gl_journal_lines l ON l.account_id = a.id
      LEFT JOIN gl_journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.doc_date <= ${asOfDate}::date
      WHERE a.tenant_id = ${tenantId}::uuid
      GROUP BY a.code, a.name_ar, a.type
      ORDER BY a.code
    `;
    const totalDebit = rows.reduce((s, r) => s + Number(r.total_debit || 0), 0);
    const totalCredit = rows.reduce((s, r) => s + Number(r.total_credit || 0), 0);
    return { asOfDate, rows, totalDebit, totalCredit, balanced: Math.abs(totalDebit - totalCredit) < 0.01 };
  }

  async getGeneralLedger(tenantId: string, branchId: string, accountCode: string, fromDate: string, toDate: string) {
    const account: any = await this.prisma.$queryRaw`
      SELECT id, code, name_ar, type::text AS account_type FROM gl_accounts WHERE code = ${accountCode} AND tenant_id = ${tenantId}::uuid
    `;
    if (!account || !account.length) throw new Error('Account not found');

    const lines: any[] = await this.prisma.$queryRaw`
      SELECT
        e.entry_number,
        e.display_number,
        e.doc_type,
        e.doc_date,
        l.description,
        l.debit::float8,
        l.credit::float8,
        l.branch_id,
        l.department_id,
        l.sub_ledger_id
      FROM gl_journal_lines l
      JOIN gl_journal_entries e ON e.id = l.entry_id
      WHERE l.account_id = ${account[0].id}::uuid
        AND e.status = 'posted'
        AND e.doc_date >= ${fromDate}::date
        AND e.doc_date <= ${toDate}::date
      ORDER BY e.doc_date, e.entry_number
    `;

    let runningBalance = 0;
    const result = lines.map(l => {
      runningBalance += Number(l.debit || 0) - Number(l.credit || 0);
      return { ...l, running_balance: runningBalance };
    });

    return { account: account[0], fromDate, toDate, lines: result, closingBalance: runningBalance };
  }

  async getIncomeStatement(tenantId: string, branchId: string, fromDate: string, toDate: string) {
    const rows: any[] = await this.prisma.$queryRaw`
      SELECT
        a.code,
        a.name_ar,
        a.type::text AS account_type,
        a.statement_item,
        COALESCE(SUM(l.credit - l.debit), 0)::float8 AS balance
      FROM gl_accounts a
      JOIN gl_journal_lines l ON l.account_id = a.id
      JOIN gl_journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.doc_date >= ${fromDate}::date AND e.doc_date <= ${toDate}::date
      WHERE a.tenant_id = ${tenantId}::uuid
        AND a.type IN ('revenue', 'expense')
      GROUP BY a.code, a.name_ar, a.type, a.statement_item
      ORDER BY a.code
    `;

    const revenue = rows.filter(r => r.account_type === 'revenue');
    const expenses = rows.filter(r => r.account_type === 'expense');
    const totalRevenue = revenue.reduce((s, r) => s + Number(r.balance || 0), 0);
    const totalExpenses = expenses.reduce((s, r) => s + Math.abs(Number(r.balance || 0)), 0);
    const netProfit = totalRevenue - totalExpenses;

    return {
      fromDate, toDate,
      revenue: { items: revenue, total: totalRevenue },
      expenses: { items: expenses, total: totalExpenses },
      netProfit,
    };
  }

  async getBalanceSheet(tenantId: string, branchId: string, asOfDate: string) {
    const rows: any[] = await this.prisma.$queryRaw`
      SELECT
        a.code,
        a.name_ar,
        a.type::text AS account_type,
        a.statement_item,
        COALESCE(SUM(l.debit - l.credit), 0)::float8 AS balance
      FROM gl_accounts a
      LEFT JOIN gl_journal_lines l ON l.account_id = a.id
      LEFT JOIN gl_journal_entries e ON e.id = l.entry_id AND e.status = 'posted' AND e.doc_date <= ${asOfDate}::date
      WHERE a.tenant_id = ${tenantId}::uuid
        AND a.type IN ('asset', 'liability', 'equity')
      GROUP BY a.code, a.name_ar, a.type, a.statement_item
      ORDER BY a.code
    `;

    const assets = rows.filter(r => r.account_type === 'asset');
    const liabilities = rows.filter(r => r.account_type === 'liability');
    const equity = rows.filter(r => r.account_type === 'equity');

    const totalAssets = assets.reduce((s, r) => s + Number(r.balance || 0), 0);
    const totalLiabilities = liabilities.reduce((s, r) => s + Number(r.balance || 0), 0);
    const totalEquity = equity.reduce((s, r) => s + Number(r.balance || 0), 0);

    return {
      asOfDate,
      assets: { items: assets, total: totalAssets },
      liabilities: { items: liabilities, total: totalLiabilities },
      equity: { items: equity, total: totalEquity },
      totalLiabilitiesAndEquity: totalLiabilities + totalEquity,
      balanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01,
    };
  }
}
