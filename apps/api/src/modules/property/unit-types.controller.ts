import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsNumber, IsOptional, IsString, IsUUID, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { UnitTypesService } from './unit-types.service';

class CreateUnitTypeDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) area_sqm?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) bedrooms?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) bathrooms?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) max_guests?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) base_guests?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) beds?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price_daily?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price_monthly?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price_yearly?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_guest_price?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) @ArrayMaxSize(50) images?: string[];
  @IsOptional() @Type(() => Number) @IsInt() sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) amenity_ids?: string[];
}

class UpdateUnitTypeDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string | null;
  @IsOptional() @IsString() description?: string | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) area_sqm?: number | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) bedrooms?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) bathrooms?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) max_guests?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) base_guests?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) beds?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price_daily?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price_monthly?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price_yearly?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_guest_price?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) @ArrayMaxSize(50) images?: string[];
  @IsOptional() @Type(() => Number) @IsInt() sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) amenity_ids?: string[];
}

class UnitTypeStatusDto {
  @IsBoolean() is_active!: boolean;
}

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

@ApiTags('Unit Types')
@ApiBearerAuth()
@Controller('unit-types')
@UseGuards(AuthGuard, PermissionsGuard)
export class UnitTypesController {
  constructor(private readonly types: UnitTypesService) {}

  @Get()
  @RequirePermissions('unit_types.view')
  @ApiOperation({ summary: 'أنواع الوحدات مع المرافق وأعداد الوحدات' })
  async list(@Auth() auth: AuthContext) {
    return this.types.list(auth);
  }

  @Get(':id')
  @RequirePermissions('unit_types.view')
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.types.get(auth, id);
  }

  @Post()
  @RequirePermissions('unit_types.create')
  @ApiOperation({ summary: 'إنشاء نوع وحدة (سعة/أسرّة/صور/مرافق/أسعار)' })
  async create(@Auth() auth: AuthContext, @Body() dto: CreateUnitTypeDto, @Meta() meta: MetaType) {
    return this.types.create(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch(':id/status')
  @RequirePermissions('unit_types.update')
  @ApiOperation({ summary: 'تفعيل/تعطيل نوع وحدة' })
  async setStatus(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UnitTypeStatusDto, @Meta() meta: MetaType) {
    return this.types.setActive(auth, id, dto.is_active, meta);
  }

  @Patch(':id')
  @RequirePermissions('unit_types.update')
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateUnitTypeDto, @Meta() meta: MetaType) {
    return this.types.update(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete(':id')
  @RequirePermissions('unit_types.delete')
  @ApiOperation({ summary: 'حذف نوع وحدة (فقط إن لم تكن هناك وحدات مرتبطة)' })
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.types.remove(auth, id, meta);
  }
}
