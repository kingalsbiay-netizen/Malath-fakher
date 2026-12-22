import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, AuthGuard, PermissionsGuard, RequirePermissions } from '../../core/guards';
import { AppError } from '../../core/errors';
import type { AuthContext } from '../access/access.types';
import { ReportsService } from './reports.service';

/** تاريخ اليوم بتوقيت الرياض (YYYY-MM-DD) */
function todayRiyadh(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function shiftDays(iso: string, delta: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** يتحقق من التاريخ إن مُرر؛ وإلا يعيد '' (لا يرمي خطأ) */
function parseDate(value: string | undefined, field: string): string {
  const v = (value ?? '').trim();
  if (!v) return '';
  if (!isValidIsoDate(v)) {
    throw new AppError('VALIDATION_ERROR', `صيغة التاريخ غير صالحة للحقل ${field} (المتوقع YYYY-MM-DD)`, { field });
  }
  return v;
}

/**
 * يطبّع نطاق التاريخ: عند غياب القيمتين افتراضياً آخر 14 يوماً حتى اليوم (بتوقيت الرياض)،
 * وعند غياب إحداهما تُكمَّل الأخرى، مع رفض الصيغ غير الصالحة أو النطاق المعكوس برسالة 422 واضحة.
 */
function normalizeRange(fromRaw?: string, toRaw?: string): { from: string; to: string } {
  let from = parseDate(fromRaw, 'from');
  let to = parseDate(toRaw, 'to');
  if (!from && !to) {
    to = todayRiyadh();
    from = shiftDays(to, -13);
  } else if (!to) {
    to = todayRiyadh();
  } else if (!from) {
    from = shiftDays(to, -13);
  }
  if (from > to) {
    throw new AppError('VALIDATION_ERROR', 'تاريخ البداية (from) يجب أن يكون قبل تاريخ النهاية (to) أو مساوياً له', { from, to });
  }
  return { from, to };
}

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('reports')
@UseGuards(AuthGuard, PermissionsGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('occupancy')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'تقرير الإشغال (ليالٍ محجوزة لكل وحدة) — from/to اختياريان (الافتراضي آخر 14 يوماً)' })
  async occupancy(@Auth() auth: AuthContext, @Query('from') from?: string, @Query('to') to?: string, @Query('branchId') branchId?: string) {
    const range = normalizeRange(from, to);
    return this.reports.occupancy(auth, range.from, range.to, branchId);
  }

  @Get('arrivals-departures')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'تقرير الوصول والمغادرة (حسب تاريخ) — date اختياري (الافتراضي اليوم)' })
  async arrivalsDepartures(@Auth() auth: AuthContext, @Query('date') date?: string, @Query('branchId') branchId?: string) {
    const day = parseDate(date, 'date') || todayRiyadh();
    return this.reports.arrivalsDepartures(auth, day, branchId);
  }

  @Get('revenue-by-unit')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'الإيراد حسب الوحدة — from/to اختياريان (الافتراضي آخر 14 يوماً)' })
  async revenueByUnit(@Auth() auth: AuthContext, @Query('from') from?: string, @Query('to') to?: string, @Query('branchId') branchId?: string) {
    const range = normalizeRange(from, to);
    return this.reports.revenueByUnit(auth, range.from, range.to, branchId);
  }

  @Get('reservation-balances')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'أرصدة الحجوزات (مدين/دائن)' })
  async reservationBalances(@Auth() auth: AuthContext, @Query('branchId') branchId?: string) {
    return this.reports.reservationBalances(auth, branchId);
  }

  @Get('financial-summary')
  @RequirePermissions('reports.view')
  @ApiOperation({ summary: 'ملخص مالي (مقبوضات/مدفوعات/تأمينات) — from/to اختياريان (الافتراضي آخر 14 يوماً)' })
  async financialSummary(@Auth() auth: AuthContext, @Query('from') from?: string, @Query('to') to?: string, @Query('branchId') branchId?: string) {
    const range = normalizeRange(from, to);
    return this.reports.financialSummary(auth, range.from, range.to, branchId);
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
