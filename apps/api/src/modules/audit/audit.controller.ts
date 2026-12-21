import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Auth, AuthGuard, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { PERMISSIONS } from '../access/access.types';
import { AuditService } from './audit.service';

@ApiTags('Audit')
@ApiBearerAuth()
@Controller('audit-logs')
@UseGuards(AuthGuard, PermissionsGuard)
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  private parse(q: Record<string, string | undefined>) {
    return {
      search: q.search,
      action: q.action,
      entityType: q.entityType,
      entityId: q.entityId,
      userId: q.userId,
      branchId: q.branchId,
      from: q.from,
      to: q.to,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
    };
  }

  @Get()
  @RequirePermissions(PERMISSIONS.AUDIT_VIEW)
  @ApiOperation({ summary: 'بحث وتصفية سجل التدقيق (غير قابل للتعديل أو الحذف)' })
  async list(@Auth() auth: AuthContext, @Query() q: Record<string, string | undefined>) {
    return this.audit.list(auth, this.parse(q));
  }

  @Get('stats')
  @RequirePermissions(PERMISSIONS.AUDIT_VIEW)
  @ApiOperation({ summary: 'أكثر الإجراءات/المستخدمين نشاطاً' })
  async stats(@Auth() auth: AuthContext, @Query('days') days?: string) {
    return this.audit.stats(auth, days ? Number(days) : 30);
  }

  @Get('export')
  @RequirePermissions(PERMISSIONS.AUDIT_VIEW)
  @ApiProduces('text/csv')
  @ApiOperation({ summary: 'تصدير سجل التدقيق CSV (مُحصّن ضد CSV Injection)' })
  async export(@Auth() auth: AuthContext, @Query() q: Record<string, string | undefined>, @Res() res: Response) {
    const csv = await this.audit.exportCsv(auth, this.parse(q));
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.AUDIT_VIEW)
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.audit.get(auth, id);
  }
}
