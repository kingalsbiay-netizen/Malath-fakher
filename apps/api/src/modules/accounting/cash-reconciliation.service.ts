
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AccountingService } from './accounting.service';

@Injectable()
export class CashReconciliationService {
  private prisma = new PrismaClient();

  constructor(private accountingService: AccountingService) {}

  async reconcileShift(shiftId: string, branchId: string, countedCash: number, userId: string) {
    const shift: any = await this.prisma.shift.findUnique({
      where: { id: shiftId }
    });
    if (shift) {
      const cb: any = await this.prisma.cashBox.findUnique({ where: { id: shift.cash_box_id } });
      shift.cashBox = cb;
    }
    if (!shift) throw new Error('Shift not found');

    const txs = await this.prisma.cashBoxTransaction.findMany({
      where: { shift_id: shiftId }
    });

    let expectedCash = Number(shift.opening_balance);
    for (const tx of txs) {
      if (tx.direction === 'in') expectedCash += Number(tx.amount);
      else expectedCash -= Number(tx.amount);
    }

    const difference = countedCash - expectedCash;

    await this.prisma.shiftClosing.create({
      data: {
        tenant_id: shift.tenant_id,
        branch_id: branchId,
        shift_id: shiftId,
        cash_box_id: shift.cash_box_id,
        opening_balance: shift.opening_balance,
        expected_cash: expectedCash,
        counted_cash: countedCash,
        difference: difference,
        closed_by: userId,
      }
    });

    // Update shift status
    await this.prisma.shift.update({
      where: { id: shiftId },
      data: {
        status: 'closed',
        closing_expected: expectedCash,
        closing_actual: countedCash,
        difference: difference,
        closed_at: new Date()
      }
    });

    // Post to accounting: difference as adjustment
    if (Math.abs(difference) > 0.01) {
      const cashAccountCode = '111110'; // General Cashier
      const adjustmentAccountCode = difference > 0 ? '411199' : '511199'; // Gain/Loss on cash
      await this.accountingService.createJournalEntry({
        tenantId: shift.tenant_id,
        branchId,
        docType: 'ADJ',
        docDate: new Date().toISOString(),
        description: `تسوية عجز/زيادة صندوق - Shift ${shiftId}`,
        userId,
        lines: [
          { accountCode: cashAccountCode, debit: difference > 0 ? difference : 0, credit: difference < 0 ? -difference : 0, description: ' adjustment' },
          { accountCode: adjustmentAccountCode, debit: difference < 0 ? -difference : 0, credit: difference > 0 ? difference : 0, description: ' gain/loss' }
        ]
      });
    }

    return { expectedCash, countedCash, difference };
  }
}
