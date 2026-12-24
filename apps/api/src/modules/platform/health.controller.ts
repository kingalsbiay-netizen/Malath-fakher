import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../core/guards';
import { withTenantTx } from '../../core/db';

@ApiTags('Health')
@Public()
@Controller('health')
export class HealthController {
  @Public()
  @Get()
  @ApiOperation({ summary: 'صحة الخادم + اتصال قاعدة البيانات/Redis (Health checks)' })
  async health() {
    let db: 'ok' | 'error' = 'ok';
    let databaseError: string | null = null;
    try {
      await withTenantTx(
        { tenantId: '00000000-0000-7000-8000-000000000000', userId: null, branchIds: [], bypassBranch: false },
        async (c) => {
          await c.query('SELECT 1');
        },
      );
    } catch (error) {
      db = 'error';
      databaseError =
        error instanceof Error
          ? `${error.name}${'code' in error && typeof error.code === 'string' ? `:${error.code}` : ''}:${error.message}`
          : 'UnknownDatabaseError';
    }
    return {
      status: db === 'ok' ? 'ok' : 'degraded',
      service: 'malaz-fakher-api',
      version: process.env.npm_package_version ?? '0.1.0',
      checks: { database: db, ...(databaseError ? { databaseError } : {}) },
      timestamp: new Date().toISOString(),
    };
  }
}
