import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { FrontdeskService } from '../frontdesk/frontdesk.service';

export interface QueuedOperation {
  clientId: string;
  operation: 'check_in' | 'check_out' | 'reservation_create' | 'transfer' | 'extend' | 'cancel';
  payload: Record<string, unknown>;
}

@Injectable()
export class SyncService {
  constructor(private readonly frontdesk: FrontdeskService) {}

  private async seen(auth: AuthContext, clientId: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(`SELECT status, result FROM sync_operations WHERE tenant_id = $1 AND client_id = $2`, [auth.user.tenantId, clientId]);
      return r.rows[0] ?? null;
    });
  }

  private async record(auth: AuthContext, op: QueuedOperation, status: string, result: unknown) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      await c.query(
        `INSERT INTO sync_operations (tenant_id, client_id, operation, status, result, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (tenant_id, client_id) DO NOTHING`,
        [auth.user.tenantId, op.clientId, op.operation, status, JSON.stringify(result), auth.user.id],
      );
    });
  }

  private async execute(auth: AuthContext, op: QueuedOperation): Promise<unknown> {
    const meta = { ip: null, userAgent: 'offline-sync', requestId: `sync-${op.clientId}` };
    const p = op.payload as Record<string, any>;
    switch (op.operation) {
      case 'check_in':
        return this.frontdesk.checkIn(auth, String(p.reservationId), { overrideBlacklist: p.override_blacklist === true, notes: p.notes }, meta);
      case 'check_out':
        return this.frontdesk.checkOut(auth, String(p.reservationId), { notes: p.notes }, meta);
      case 'reservation_create':
        return this.frontdesk.create(auth, p as unknown as Parameters<FrontdeskService['create']>[1], meta);
      case 'transfer':
        return this.frontdesk.transfer(auth, String(p.reservationId), { from_unit_id: String(p.from_unit_id), to_unit_id: String(p.to_unit_id), notes: p.notes }, meta);
      case 'extend':
        return this.frontdesk.extend(auth, String(p.reservationId), { extra_nights: p.extra_nights, new_check_out: p.new_check_out, reason: p.reason }, meta);
      case 'cancel':
        return this.frontdesk.cancel(auth, String(p.reservationId), { reason: p.reason }, meta);
      default:
        throw new AppError('VALIDATION_ERROR', 'نوع العملية غير مدعوم للمزامنة');
    }
  }

  async syncBatch(auth: AuthContext, operations: QueuedOperation[]) {
    const results: Array<Record<string, unknown>> = [];
    for (const op of operations) {
      const prior = await this.seen(auth, op.clientId);
      if (prior) {
        results.push({ clientId: op.clientId, operation: op.operation, status: prior.status, result: prior.result, replayed: true });
        continue;
      }
      try {
        const result = await this.execute(auth, op);
        await this.record(auth, op, 'done', result);
        results.push({ clientId: op.clientId, operation: op.operation, status: 'done', result, replayed: false });
      } catch (e) {
        results.push({
          clientId: op.clientId,
          operation: op.operation,
          status: 'failed',
          error: { code: (e as { code?: string }).code ?? 'INTERNAL_ERROR', message: (e as Error).message },
          replayed: false,
        });
      }
    }
    return {
      results,
      done: results.filter((r) => r.status === 'done').length,
      failed: results.filter((r) => r.status === 'failed').length,
    };
  }
}
