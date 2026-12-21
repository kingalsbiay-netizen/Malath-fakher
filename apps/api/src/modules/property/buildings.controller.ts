import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { BuildingsService } from './buildings.service';

class CreateBuildingDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) floors_count?: number;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class UpdateBuildingDto {
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string | null;
  @IsOptional() @IsString() description?: string | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) floors_count?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class CreateFloorDto {
  @IsUUID() building_id!: string;
  @Type(() => Number) @IsInt() floor_number!: number;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class UpdateFloorDto {
  @IsOptional() @Type(() => Number) @IsInt() floor_number?: number;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string | null;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

@ApiTags('Buildings')
@ApiBearerAuth()
@Controller('buildings')
@UseGuards(AuthGuard, PermissionsGuard)
export class BuildingsController {
  constructor(private readonly buildings: BuildingsService) {}

  @Get()
  @RequirePermissions('units.view')
  @ApiOperation({ summary: 'المباني مع طوابقها وأعداد الوحدات' })
  async list(@Auth() auth: AuthContext) {
    return this.buildings.list(auth);
  }

  @Get(':id')
  @RequirePermissions('units.view')
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.buildings.get(auth, id);
  }

  @Post()
  @RequirePermissions('buildings.manage')
  async create(@Auth() auth: AuthContext, @Body() dto: CreateBuildingDto, @Meta() meta: MetaType) {
    return this.buildings.create(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch(':id')
  @RequirePermissions('buildings.manage')
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateBuildingDto, @Meta() meta: MetaType) {
    return this.buildings.update(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete(':id')
  @RequirePermissions('buildings.manage')
  @ApiOperation({ summary: 'حذف مبنى (فقط إن كان بلا وحدات)' })
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.buildings.remove(auth, id, meta);
  }
}

@ApiTags('Floors')
@ApiBearerAuth()
@Controller('floors')
@UseGuards(AuthGuard, PermissionsGuard)
export class FloorsController {
  constructor(private readonly buildings: BuildingsService) {}

  @Get()
  @RequirePermissions('units.view')
  async list(@Auth() auth: AuthContext, @Query('buildingId') buildingId?: string) {
    return this.buildings.listFloors(auth, buildingId);
  }

  @Post()
  @RequirePermissions('buildings.manage')
  async create(@Auth() auth: AuthContext, @Body() dto: CreateFloorDto, @Meta() meta: MetaType) {
    return this.buildings.createFloor(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch(':id')
  @RequirePermissions('buildings.manage')
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateFloorDto, @Meta() meta: MetaType) {
    return this.buildings.updateFloor(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete(':id')
  @RequirePermissions('buildings.manage')
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.buildings.removeFloor(auth, id, meta);
  }
}
