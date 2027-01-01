
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AccountingService } from '../accounting/accounting.service';

@Injectable()
export class NightAuditService {
  private prisma = new PrismaClient();

  constructor(private accountingService: AccountingService) {}

  async runNightAudit(tenantId: string, branchId: string, auditDate: string, userId: string) {
    const targetDate = new Date(auditDate);

    // 1. Find all in-house stays for this branch using raw query or standard client with proper typing
    const inHouseStays: any[] = await this.prisma.$queryRaw`
      SELECT s.id, s.reservation_id, s.unit_id, s.guest_id, ru.rate
      FROM stays s
      JOIN reservation_units ru ON s.reservation_unit_id = ru.id
      WHERE s.tenant_id = ${tenantId}::uuid
        AND s.branch_id = ${branchId}::uuid
        AND s.status = 'in_house'
    ` as any[];

    const auditResults: any = {
      date: auditDate,
      processedStays: 0,
      totalRoomRevenue: 0,
      errors: []
    };

    const arAccountCode = '112101'; // ذمم النزلاء
    const revAccountCode = '411101'; // إيراد الغرف

    for (const stay of inHouseStays) {
      try {
        const nightlyRate = Number(stay.rate || 0);
        if (nightlyRate <= 0) continue;

        let folio = await this.prisma.folio.findFirst({
          where: { reservation_id: stay.reservation_id, status: 'open' }
        });

        if (!folio) {
          const folioSeq = await this.prisma.documentSequence.upsert({
            where: {
              branch_id_doc_type_period_key: {
                branch_id: branchId,
                doc_type: 'FOL',
                period_key: targetDate.getFullYear().toString(),
              }
            },
            update: { last_number: { increment: 1 } },
            create: {
              tenant_id: tenantId,
              branch_id: branchId,
              doc_type: 'FOL',
              period_key: targetDate.getFullYear().toString(),
              last_number: 1,
            }
          });

          folio = await this.prisma.folio.create({
            data: {
              tenant_id: tenantId,
              branch_id: branchId,
              folio_number: Number(folioSeq.last_number),
              reservation_id: stay.reservation_id,
              guest_id: stay.guest_id,
              status: 'open',
              total_charges: nightlyRate,
              balance: nightlyRate,
            }
          });
        } else {
          await this.prisma.folio.update({
            where: { id: folio.id },
            data: {
              total_charges: { increment: nightlyRate },
              balance: { increment: nightlyRate }
            }
          });
        }

        await this.prisma.folioItem.create({
          data: {
            tenant_id: tenantId,
            branch_id: branchId,
            folio_id: folio.id,
            item_type: 'room_charge',
            description: `إيراد ليلة إقامة - تاريخ ${auditDate}`,
            quantity: 1,
            unit_price: nightlyRate,
            line_total: nightlyRate,
            service_date: targetDate,
            posted_by: userId,
          }
        });

        await this.accountingService.createJournalEntry({
          tenantId,
          branchId,
          docType: 'NA',
          docDate: auditDate,
          description: `تدقيق ليلي - إيراد سكن وحدة ${stay.unit_id} ليوم ${auditDate}`,
          userId,
          lines: [
            { accountCode: arAccountCode, debit: nightlyRate, credit: 0, description: 'ذمم النزلاء' },
            { accountCode: revAccountCode, debit: 0, credit: nightlyRate, description: 'إيراد السكن والغرف' }
          ]
        });

        auditResults.processedStays++;
        auditResults.totalRoomRevenue += nightlyRate;
      } catch (e: any) {
        auditResults.errors.push({ stayId: stay.id, error: e?.message || String(e) });
      }
    }

    return auditResults;
  }
}
