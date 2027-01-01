
import { Controller, Post, Body } from '@nestjs/common';
import { NightAuditService } from './night-audit.service';

@Controller('night-audit')
export class NightAuditController {
  constructor(private readonly nightAuditService: NightAuditService) {}

  @Post('run')
  async runAudit(@Body() body: { tenantId: string; branchId: string; auditDate: string; userId?: string }) {
    return this.nightAuditService.runNightAudit(
      body.tenantId,
      body.branchId,
      body.auditDate,
      body.userId || '00000000-0000-0000-0000-000000000000'
    );
  }
}
