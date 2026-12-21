import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, IsUUID, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { OperationsService } from './operations.service';

const HK_TYPES = ['checkout_clean', 'stayover_clean', 'deep_clean', 'inspection', 'turndown', 'other'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];

class CreateHousekeepingDto {
  @IsUUID('all') unit_id!: string;
  @IsOptional() @IsIn(HK_TYPES) task_type?: string;
  @IsOptional() @IsIn(PRIORITIES) priority?: string;
  @IsOptional() @IsUUID('all') assigned_to?: string;
  @IsOptional() @IsUUID('all') reservation_id?: string;
  @IsOptional() @IsUUID('all') stay_id?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsString() due_at?: string;
}

class UpdateHousekeepingDto {
  @IsOptional() @IsUUID('all') assigned_to?: string | null;
  @IsOptional() @IsIn(PRIORITIES) priority?: string;
  @IsOptional() @IsIn(['pending', 'in_progress', 'done', 'cancelled']) status?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsString() due_at?: string;
}

class CompleteHousekeepingDto {
  @IsOptional() @IsString() notes?: string;
}

class CreateMaintenanceDto {
  @IsOptional() @IsUUID('all') unit_id?: string;
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsString() title!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsIn(PRIORITIES) severity?: string;
  @IsOptional() @IsUUID('all') assigned_to?: string;
  @IsOptional() @IsBoolean() out_of_order?: boolean;
}

class UpdateMaintenanceDto {
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsIn(PRIORITIES) severity?: string;
  @IsOptional() @IsIn(['open', 'in_progress', 'resolved', 'closed']) status?: string;
  @IsOptional() @IsUUID('all') assigned_to?: string | null;
  @IsOptional() @IsString() resolution_notes?: string;
  @IsOptional() @IsBoolean() out_of_order?: boolean;
}

class CloseMaintenanceDto {
  @IsOptional() @IsString() resolution_notes?: string;
}

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

@ApiTags('Operations — Housekeeping')
@ApiBearerAuth()
@Controller('operations/housekeeping')
@UseGuards(AuthGuard, PermissionsGuard)
export class HousekeepingController {
  constructor(private readonly ops: OperationsService) {}

  @Get('tasks')
  @RequirePermissions('housekeeping.view')
  @ApiOperation({ summary: 'قائمة مهام التنظيف (فلترة بالحالة/الأولوية/الوحدة/المسؤول/التاريخ) مع عدّادات' })
  async list(
    @Auth() auth: AuthContext,
    @Query('status') status?: string,
    @Query('priority') priority?: string,
    @Query('taskType') taskType?: string,
    @Query('unitId') unitId?: string,
    @Query('assignedTo') assignedTo?: string,
    @Query('date') date?: string,
    @Query('branchId') branchId?: string,
  ) {
    return this.ops.listHousekeeping(auth, { status, priority, taskType, unitId, assignedTo, date, branchId });
  }

  @Get('departure-alerts')
  @RequirePermissions('housekeeping.view')
  @ApiOperation({ summary: 'تنبيهات مغادرة النزلاء (مغادرون بلا مهمة تنظيف)' })
  async departureAlerts(@Auth() auth: AuthContext) {
    return this.ops.departureAlerts(auth);
  }

  @Post('tasks')
  @RequirePermissions('housekeeping.manage')
  async create(@Auth() auth: AuthContext, @Body() dto: CreateHousekeepingDto, @Meta() meta: MetaType) {
    return this.ops.createHousekeeping(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('tasks/:id')
  @RequirePermissions('housekeeping.manage')
  @ApiOperation({ summary: 'تحديث مهمة (إسناد/أولوية/حالة/ملاحظات)' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateHousekeepingDto, @Meta() meta: MetaType) {
    return this.ops.updateHousekeeping(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('tasks/:id/start')
  @HttpCode(200)
  @RequirePermissions('housekeeping.manage')
  async start(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.ops.startHousekeeping(auth, id, meta);
  }

  @Post('tasks/:id/complete')
  @HttpCode(200)
  @RequirePermissions('housekeeping.manage')
  @ApiOperation({ summary: 'إنهاء المهمة (يحدّث حالة تنظيف الوحدة → clean)' })
  async complete(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CompleteHousekeepingDto, @Meta() meta: MetaType) {
    return this.ops.completeHousekeeping(auth, id, dto.notes, meta);
  }

  @Post('tasks/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('housekeeping.manage')
  async cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.ops.cancelHousekeeping(auth, id, meta);
  }
}

@ApiTags('Operations — Maintenance')
@ApiBearerAuth()
@Controller('operations/maintenance')
@UseGuards(AuthGuard, PermissionsGuard)
export class MaintenanceController {
  constructor(private readonly ops: OperationsService) {}

  @Get('tickets')
  @RequirePermissions('maintenance.view')
  @ApiOperation({ summary: 'قائمة بلاغات الصيانة (فلترة بالحالة/الأهمية/الوحدة/المسؤول/بحث)' })
  async list(
    @Auth() auth: AuthContext,
    @Query('status') status?: string,
    @Query('severity') severity?: string,
    @Query('unitId') unitId?: string,
    @Query('assignedTo') assignedTo?: string,
    @Query('branchId') branchId?: string,
    @Query('search') search?: string,
  ) {
    return this.ops.listMaintenance(auth, { status, severity, unitId, assignedTo, branchId, search });
  }

  @Post('tickets')
  @RequirePermissions('maintenance.manage')
  @ApiOperation({ summary: 'إنشاء بلاغ صيانة (out_of_order=true → إيقاف الوحدة تلقائياً)' })
  async create(@Auth() auth: AuthContext, @Body() dto: CreateMaintenanceDto, @Meta() meta: MetaType) {
    return this.ops.createMaintenance(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Get('tickets/:id')
  @RequirePermissions('maintenance.view')
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.ops.getMaintenance(auth, id);
  }

  @Patch('tickets/:id')
  @RequirePermissions('maintenance.manage')
  @ApiOperation({ summary: 'تحديث البلاغ (حالة/إسناد/أهمية) — الحل/الإغلاق يعيد الوحدة تلقائياً' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateMaintenanceDto, @Meta() meta: MetaType) {
    return this.ops.updateMaintenance(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('tickets/:id/close')
  @HttpCode(200)
  @RequirePermissions('maintenance.manage')
  @ApiOperation({ summary: 'إغلاق البلاغ واستعادة الوحدة (vacant_clean)' })
  async close(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CloseMaintenanceDto, @Meta() meta: MetaType) {
    return this.ops.closeMaintenance(auth, id, dto.resolution_notes, meta);
  }
}
