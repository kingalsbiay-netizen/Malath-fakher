import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { ctxFromAuth } from '../../core/guards';
import type { AuthContext } from '../access/access.types';

@Injectable()
export class NotificationsService {
  async queue(auth: AuthContext, input: { branchId: string; userId?: string | null; title: string; body?: string; category?: string; channel?: string; data?: Record<string, unknown> }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO notifications (tenant_id, branch_id, user_id, title, body, category, channel, status, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8::jsonb) RETURNING id`,
        [auth.user.tenantId, input.branchId, input.userId ?? null, input.title, input.body ?? null, input.category ?? 'general', input.channel ?? 'in_app', JSON.stringify(input.data ?? {})],
      );
      return { id: r.rows[0]!.id, queued: true };
    });
  }
}
