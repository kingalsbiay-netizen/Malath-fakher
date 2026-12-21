import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import type { AuthContext } from '../access/access.types';

export interface IntegrationUpdate {
  is_active?: boolean;
  status?: 'connected' | 'disconnected' | 'error' | 'disabled';
  config?: Record<string, unknown>;
  name_ar?: string;
  sort_order?: number;
}

@Injectable()
export class IntegrationsService {
  async list(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, branch_id, provider, category, name_ar, name_en, status, last_status, last_sync_at,
                is_active, sort_order, config, (secrets_encrypted IS NOT NULL) AS has_secrets
           FROM integrations WHERE deleted_at IS NULL ORDER BY sort_order, name_ar`,
      );
      return { rows: r.rows };
    });
  }

  async update(auth: AuthContext, id: string, input: IntegrationUpdate) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM integrations WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'التكامل غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [id];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.is_active !== undefined) sets.push(`is_active = ${push(input.is_active)}`);
      if (input.status !== undefined) sets.push(`status = ${push(input.status)}`);
      if (input.name_ar !== undefined) sets.push(`name_ar = ${push(input.name_ar)}`);
      if (input.sort_order !== undefined) sets.push(`sort_order = ${push(input.sort_order)}`);
      if (input.config !== undefined) sets.push(`config = ${push(JSON.stringify(input.config))}::jsonb`);
      if (!sets.length) throw new AppError('VALIDATION_ERROR', 'لا توجد حقول للتعديل');
      const r = await c.query(
        `UPDATE integrations SET ${sets.join(', ')}, updated_at = now() WHERE id = $1
         RETURNING id, branch_id, provider, category, name_ar, name_en, status, last_status, is_active, sort_order, config`,
        params,
      );
      return r.rows[0];
    });
  }

  async templates(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(`SELECT * FROM message_templates WHERE deleted_at IS NULL ORDER BY code, channel`);
      return { rows: r.rows };
    });
  }

  async createTemplate(auth: AuthContext, input: { code: string; channel: string; name: string; subject?: string; body: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const dup = await c.query(`SELECT 1 FROM message_templates WHERE tenant_id=$1 AND code=$2 AND channel=$3 AND deleted_at IS NULL`, [auth.user.tenantId, input.code, input.channel]);
      if (dup.rows[0]) throw new AppError('CONFLICT', 'القالب موجود مسبقاً لنفس القناة', { constraint: 'uq_message_templates_tenant_code_channel' });
      const r = await c.query(
        `INSERT INTO message_templates (tenant_id, code, channel, name, subject, body, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`,
        [auth.user.tenantId, input.code, input.channel, input.name, input.subject ?? null, input.body, auth.user.id],
      );
      return r.rows[0];
    });
  }

  async updateTemplate(auth: AuthContext, id: string, input: { name?: string; subject?: string; body?: string; is_active?: boolean }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM message_templates WHERE id=$1 AND deleted_at IS NULL`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'القالب غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [id, auth.user.id];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.name !== undefined) sets.push(`name = ${push(input.name)}`);
      if (input.subject !== undefined) sets.push(`subject = ${push(input.subject)}`);
      if (input.body !== undefined) sets.push(`body = ${push(input.body)}`);
      if (input.is_active !== undefined) sets.push(`is_active = ${push(input.is_active)}`);
      if (!sets.length) throw new AppError('VALIDATION_ERROR', 'لا توجد حقول للتعديل');
      const r = await c.query(`UPDATE message_templates SET ${sets.join(', ')}, updated_by=$2, updated_at=now() WHERE id=$1 RETURNING *`, params);
      return r.rows[0];
    });
  }
}
