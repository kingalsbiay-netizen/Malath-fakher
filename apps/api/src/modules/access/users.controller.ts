import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEmail, IsIn, IsOptional, IsString, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from './access.types';
import { UsersService } from './users.service';
import { PERMISSIONS } from './access.types';

class RoleAssignmentDto {
  @IsString() branchId!: string;
  @IsString() roleId!: string;
  @IsOptional() @IsBoolean() allBranches?: boolean;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

class CreateUserDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(3) fullNameAr!: string;
  @IsOptional() @IsString() fullNameEn?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() password?: string;
  @IsOptional() @IsIn(['ar', 'en']) preferredLocale?: 'ar' | 'en';
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => RoleAssignmentDto) roleAssignments?: RoleAssignmentDto[];
}

class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(3) fullNameAr?: string;
  @IsOptional() @IsString() fullNameEn?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsIn(['ar', 'en']) preferredLocale?: 'ar' | 'en';
  @IsOptional() @IsIn(['light', 'dark', 'system']) preferredTheme?: 'light' | 'dark' | 'system';
  @IsOptional() @IsBoolean() mustChangePassword?: boolean;
  @IsOptional() @IsArray() @IsString({ each: true }) allowedIps?: string[];
}

class SetStatusDto {
  @IsIn(['active', 'inactive', 'suspended', 'locked']) status!: 'active' | 'inactive' | 'suspended' | 'locked';
}

class AssignRoleDto {
  @IsString() branchId!: string;
  @IsString() roleId!: string;
  @IsOptional() @IsBoolean() allBranches?: boolean;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

class ReplaceAssignmentsDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => RoleAssignmentDto) assignments!: RoleAssignmentDto[];
}

@ApiTags('Users')
@ApiBearerAuth()
@Controller('users')
@UseGuards(AuthGuard, PermissionsGuard)
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @ApiOperation({ summary: 'قائمة المستخدمين مع الأدوار' })
  async list(
    @Auth() auth: AuthContext,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('branchId') branchId?: string,
    @Query('roleId') roleId?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.users.list(auth, {
      search,
      status,
      branchId,
      roleId,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.users.get(auth, id);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.USERS_MANAGE, PERMISSIONS.USERS_VIEW)
  @ApiOperation({ summary: 'إنشاء مستخدم + إسناد الأدوار للفروع' })
  async create(@Auth() auth: AuthContext, @Body() dto: CreateUserDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.create(auth, dto, meta);
  }

  @Patch(':id')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateUserDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.update(auth, id, dto, meta);
  }

  @Patch(':id/status')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @ApiOperation({ summary: 'تفعيل/تعطيل/تقييد المستخدم (مع إبطال جلساته)' })
  async setStatus(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: SetStatusDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.setStatus(auth, id, dto.status, meta);
  }

  @Post(':id/unlock')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  async unlock(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.unlock(auth, id, meta);
  }

  @Post(':id/reset-password')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @ApiOperation({ summary: 'إعادة تعيين كلمة المرور إلى كلمة مؤقتة (must_change_password)' })
  async resetPassword(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.resetPassword(auth, id, meta);
  }

  @Post(':id/roles')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  async assignRole(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: AssignRoleDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.assignRole(auth, id, dto, meta);
  }

  @Post(':id/roles/replace')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @ApiOperation({ summary: 'استبدال كل إسنادات الأدوار للمستخدم (معاملاتية)' })
  async replace(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: ReplaceAssignmentsDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.replaceAssignments(auth, id, dto.assignments, meta);
  }

  @Post(':id/roles/:assignmentId/remove')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  async removeAssignment(@Auth() auth: AuthContext, @Param('id') id: string, @Param('assignmentId') assignmentId: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.users.removeAssignment(auth, id, assignmentId, meta);
  }
}
