import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, AuthGuard, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { DashboardService } from './dashboard.service';

@ApiTags('Dashboard')
@ApiBearerAuth()
@Controller('dashboard')
@UseGuards(AuthGuard, PermissionsGuard)
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('summary')
  @RequirePermissions('dashboard.view')
  @ApiOperation({ summary: 'بطاقات لوحة المعلومات: إيراد اليوم، الإشغال، رصيد الصندوق، الحجوزات، ADR/RevPAR، التنبيهات' })
  async summary(@Auth() auth: AuthContext, @Query('branchId') branchId?: string) {
    return this.dashboard.summary(auth, branchId);
  }

  @Get('branches')
  @RequirePermissions('dashboard.view')
  @ApiOperation({ summary: 'لوحة مجمّعة لكل الفروع: مقارنة الإشغال والإيراد والوصول/المغادرة' })
  async branches(@Auth() auth: AuthContext) {
    return this.dashboard.branches(auth);
  }
}
