import { Controller, Get, Param, Query } from '@nestjs/common';
import { AccountingReportsService } from './accounting-reports.service';

@Controller('accounting/reports')
export class AccountingReportsController {
  constructor(private readonly reportsService: AccountingReportsService) {}

  @Get('trial-balance')
  async trialBalance(@Query() q: any) {
    return this.reportsService.getTrialBalance(q.tenantId, q.branchId, q.asOfDate || new Date().toISOString());
  }

  @Get('general-ledger/:accountCode')
  async generalLedger(@Param('accountCode') accountCode: string, @Query() q: any) {
    return this.reportsService.getGeneralLedger(q.tenantId, q.branchId, accountCode, q.fromDate, q.toDate);
  }

  @Get('income-statement')
  async incomeStatement(@Query() q: any) {
    return this.reportsService.getIncomeStatement(q.tenantId, q.branchId, q.fromDate, q.toDate);
  }

  @Get('balance-sheet')
  async balanceSheet(@Query() q: any) {
    return this.reportsService.getBalanceSheet(q.tenantId, q.branchId, q.asOfDate);
  }
}
