import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, AuthGuard, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { ReportsService } from './reports.service';

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('reports')
@UseGuards(AuthGuard, PermissionsGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('occupancy')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'تقرير الإشغال (ليالٍ محجوزة لكل وحدة)' })
  async occupancy(@Auth() auth: AuthContext, @Query('from') from = '', @Query('to') to = '', @Query('branchId') branchId?: string) {
    return this.reports.occupancy(auth, from, to, branchId);
  }

  @Get('arrivals-departures')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'تقرير الوصول والمغادرة (حسب تاريخ)' })
  async arrivalsDepartures(@Auth() auth: AuthContext, @Query('date') date = '', @Query('branchId') branchId?: string) {
    return this.reports.arrivalsDepartures(auth, date, branchId);
  }

  @Get('revenue-by-unit')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'الإيراد حسب الوحدة' })
  async revenueByUnit(@Auth() auth: AuthContext, @Query('from') from = '', @Query('to') to = '', @Query('branchId') branchId?: string) {
    return this.reports.revenueByUnit(auth, from, to, branchId);
  }

  @Get('reservation-balances')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'أرصدة الحجوزات (مدين/دائن)' })
  async reservationBalances(@Auth() auth: AuthContext, @Query('branchId') branchId?: string) {
    return this.reports.reservationBalances(auth, branchId);
  }

  @Get('financial-summary')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'ملخص مالي (مقبوضات/مدفوعات/تأمينات)' })
  async financialSummary(@Auth() auth: AuthContext, @Query('from') from = '', @Query('to') to = '', @Query('branchId') branchId?: string) {
    return this.reports.financialSummary(auth, from, to, branchId);
  }

  @Get('deposits')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'تقرير التأمينات' })
  async deposits(@Auth() auth: AuthContext, @Query('branchId') branchId?: string) {
    return this.reports.deposits(auth, branchId);
  }

  @Get('bank-transactions')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'المعاملات البنكية/الصندوق' })
  async bankTransactions(@Auth() auth: AuthContext, @Query('branchId') branchId?: string) {
    return this.reports.bankTransactions(auth, branchId);
  }
}
