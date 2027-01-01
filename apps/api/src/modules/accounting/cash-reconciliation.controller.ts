
import { Controller, Post, Body } from '@nestjs/common';
import { CashReconciliationService } from './cash-reconciliation.service';

@Controller('cash-reconciliation')
export class CashReconciliationController {
  constructor(private readonly cashReconciliationService: CashReconciliationService) {}

  @Post('reconcile-shift')
  async reconcileShift(@Body() body: { shiftId: string; branchId: string; countedCash: number; userId?: string }) {
    return this.cashReconciliationService.reconcileShift(
      body.shiftId,
      body.branchId,
      body.countedCash,
      body.userId || '00000000-0000-0000-0000-000000000000'
    );
  }
}
