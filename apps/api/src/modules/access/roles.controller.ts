import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsArray, IsNumber, IsOptional, IsString, MinLength } from 'class-validator';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from './access.types';
import { PERMISSIONS } from './access.types';
import { RolesService } from './roles.service';

class RoleDto {
  @IsString() code!: string;
  @IsString() @MinLength(2) nameAr!: string;
  @IsOptional() @IsString() nameEn?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() maxDiscountPercent?: number;
  @IsOptional() @IsNumber() maxDiscountAmount?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) permissions?: string[];
}

class RolePatchDto {
  @IsOptional() @IsString() @MinLength(2) nameAr?: string;
  @IsOptional() @IsString() nameEn?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() maxDiscountPercent?: number;
  @IsOptional() @IsNumber() maxDiscountAmount?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) permissions?: string[];
}

@ApiTags('Roles')
@ApiBearerAuth()
@Controller('roles')
@UseGuards(AuthGuard, PermissionsGuard)
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @ApiOperation({ summary: 'قائمة الأدوار + حدود الخصم + عدد الصلاحيات' })
  async list(@Auth() auth: AuthContext) {
    return this.roles.list(auth);
  }

  @Get('permissions')
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @ApiOperation({ summary: 'فهرس الصلاحيات المتاحة (لمصفوفة الأدوار)' })
  async catalog() {
    return this.roles.permissionsCatalog();
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.roles.get(auth, id);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @ApiOperation({ summary: 'إنشاء دور مخصص + صلاحياته + حد الخصم' })
  async create(@Auth() auth: AuthContext, @Body() dto: RoleDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.roles.create(auth, dto, meta);
  }

  @Patch(':id')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @ApiOperation({ summary: 'تعديل دور/مصفوفة صلاحياته' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: RolePatchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.roles.update(auth, id, dto, meta);
  }

  @Delete(':id')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @ApiOperation({ summary: 'حذف دور (مع طلب عدم استخدامه)' })
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.roles.remove(auth, id, meta);
  }
}
