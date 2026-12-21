import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { UnitsService, type BoardQuery, type UnitsListQuery } from './units.service';
import { CLEANING_STATUSES, UNIT_STATUSES } from './unit-state.machine';

class CreateUnitDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsOptional() @IsUUID() building_id?: string;
  @IsUUID() floor_id!: string;
  @IsUUID() unit_type_id!: string;
  @IsString() code!: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsIn(CLEANING_STATUSES as readonly string[]) cleaning_status?: string;
  @IsOptional() @IsObject() flags?: Record<string, unknown>;
  @IsOptional() @IsBoolean() needs_maintenance?: boolean;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsBoolean() is_smoking?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) max_guests?: number;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort_order?: number;
}

class UpdateUnitDto {
  @IsOptional() @IsUUID() building_id?: string;
  @IsOptional() @IsUUID() floor_id?: string;
  @IsOptional() @IsUUID() unit_type_id?: string;
  @IsOptional() @IsString() name?: string | null;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsBoolean() is_smoking?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) max_guests?: number;
  @IsOptional() @IsString() notes?: string | null;
  @IsOptional() @Type(() => Number) @IsInt() sort_order?: number;
  @IsOptional() @IsObject() flags?: Record<string, unknown>;
  @IsOptional() @IsBoolean() needs_maintenance?: boolean;
  @IsOptional() @IsString() out_of_order_reason?: string | null;
  @IsOptional() @IsString() out_of_order_until?: string | null;
}

class BulkCreateUnitsDto {
  @IsOptional() @IsUUID() building_id?: string;
  @IsUUID() floor_id!: string;
  @IsUUID() unit_type_id!: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @ArrayMaxSize(500) codes?: string[];
  @IsOptional() @IsString() prefix?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) start?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) count?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(6) digits?: number;
  @IsOptional() @IsString() name_prefix?: string;
  @IsOptional() @IsIn(CLEANING_STATUSES as readonly string[]) cleaning_status?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsBoolean() is_smoking?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) max_guests?: number;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @Type(() => Number) @IsInt() sort_order?: number;
}

class ChangeUnitStatusDto {
  @IsIn(UNIT_STATUSES as readonly string[]) status!: string;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() reference_type?: string;
  @IsOptional() @IsUUID() reference_id?: string;
  @IsOptional() @IsString() out_of_order_until?: string;
}

class BulkStatusDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsUUID('all', { each: true }) unitIds!: string[];
  @IsIn(UNIT_STATUSES as readonly string[]) status!: string;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() out_of_order_until?: string;
}

class ChangeCleaningDto {
  @IsIn(CLEANING_STATUSES as readonly string[]) cleaning_status!: string;
  @IsOptional() @IsString() note?: string;
}

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

@ApiTags('Units')
@ApiBearerAuth()
@Controller('units')
@UseGuards(AuthGuard, PermissionsGuard)
export class UnitsController {
  constructor(private readonly units: UnitsService) {}

  @Get('board')
  @RequirePermissions('units.view')
  @ApiOperation({ summary: 'لوحة حالة الوحدات (v_unit_board) مع العدّادات والفلاتر' })
  async board(@Auth() auth: AuthContext, @Query() q: BoardQuery) {
    return this.units.board(auth, q);
  }

  @Get()
  @RequirePermissions('units.view')
  @ApiOperation({ summary: 'قائمة الوحدات مع البحث والفلاتر والترقيم' })
  async list(@Auth() auth: AuthContext, @Query() q: UnitsListQuery) {
    return this.units.list(auth, q);
  }

  @Post('bulk')
  @RequirePermissions('units.bulk')
  @ApiOperation({ summary: 'إنشاء جماعي للوحدات (نطاق رموز أو قائمة رموز)' })
  async bulkCreate(@Auth() auth: AuthContext, @Body() dto: BulkCreateUnitsDto, @Meta() meta: MetaType) {
    return this.units.bulkCreate(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('bulk-status')
  @RequirePermissions('unit_status.change')
  @ApiOperation({ summary: 'تغيير الحالة التشغيلية لعدة وحدات (يطبّق آلة الحالة ويتخطى غير المسموح)' })
  async bulkStatus(@Auth() auth: AuthContext, @Body() dto: BulkStatusDto, @Meta() meta: MetaType) {
    return this.units.bulkStatus(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Get(':id/history')
  @RequirePermissions('unit_status.history.view')
  @ApiOperation({ summary: 'سجل تغيّر الحالة التشغيلية للوحدة' })
  async history(@Auth() auth: AuthContext, @Param('id') id: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.units.history(auth, id, { page, pageSize });
  }

  @Get(':id')
  @RequirePermissions('units.view')
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.units.get(auth, id);
  }

  @Post()
  @RequirePermissions('units.create')
  @ApiOperation({ summary: 'إنشاء وحدة جديدة' })
  async create(@Auth() auth: AuthContext, @Body() dto: CreateUnitDto, @Meta() meta: MetaType) {
    return this.units.create(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch(':id')
  @RequirePermissions('units.update')
  @ApiOperation({ summary: 'تعديل بيانات الوحدة (بلا تغيير الحالة التشغيلية)' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateUnitDto, @Meta() meta: MetaType) {
    return this.units.update(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete(':id')
  @RequirePermissions('units.delete')
  @ApiOperation({ summary: 'حذف ناعم للوحدة (يمنع إن كانت مشغولة أو محجوزة قادماً)' })
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.units.remove(auth, id, meta);
  }

  @Patch(':id/status')
  @RequirePermissions('unit_status.change')
  @ApiOperation({ summary: 'تغيير الحالة التشغيلية للوحدة عبر آلة الحالة + سجل التغيير' })
  async changeStatus(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: ChangeUnitStatusDto, @Meta() meta: MetaType) {
    return this.units.changeStatus(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch(':id/cleaning')
  @RequirePermissions('units.status.update')
  @ApiOperation({ summary: 'تحديث حالة التنظيف المستقلة للوحدة' })
  async changeCleaning(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: ChangeCleaningDto, @Meta() meta: MetaType) {
    return this.units.changeCleaning(auth, id, dto as unknown as Record<string, unknown>, meta);
  }
}
