import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MinLength } from 'class-validator';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from './access.types';
import { PERMISSIONS } from './access.types';
import { BranchesService } from './branches.service';

class CreateBranchDto {
  @IsString() code!: string;
  @IsString() @MinLength(2) nameAr!: string;
  @IsOptional() @IsString() nameEn?: string;
  @IsOptional() @IsIn(['hotel', 'serviced_apartments', 'resort', 'mixed']) branchType?: 'hotel' | 'serviced_apartments' | 'resort' | 'mixed';
  @IsOptional() @IsString() vatNumber?: string;
  @IsOptional() @IsString() crNumber?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsString() checkInTime?: string;
  @IsOptional() @IsString() checkOutTime?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsObject() settings?: Record<string, unknown>;
}

class UpdateBranchDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() nameAr?: string;
  @IsOptional() @IsString() nameEn?: string;
  @IsOptional() @IsIn(['hotel', 'serviced_apartments', 'resort', 'mixed']) branchType?: 'hotel' | 'serviced_apartments' | 'resort' | 'mixed';
  @IsOptional() @IsString() vatNumber?: string;
  @IsOptional() @IsString() crNumber?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsString() checkInTime?: string;
  @IsOptional() @IsString() checkOutTime?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsObject() settings?: Record<string, unknown>;
}

@ApiTags('Branches')
@ApiBearerAuth()
@Controller('branches')
@UseGuards(AuthGuard, PermissionsGuard)
export class BranchesController {
  constructor(private readonly branches: BranchesService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.SETTINGS_VIEW)
  @ApiOperation({ summary: 'فروع المستأجر مع أعداد الوحدات والمستخدمين' })
  async list(@Auth() auth: AuthContext) {
    return this.branches.list(auth);
  }

  @Get('contracts')
  @ApiOperation({ summary: 'سياسات العقد لكل فروع المستأجر (قراءة لكل مسجّل الدخول — لعرض/طباعة عقد الحجز)' })
  async contracts(@Auth() auth: AuthContext) {
    return this.branches.contracts(auth);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.SETTINGS_VIEW)
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.branches.get(auth, id);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  @ApiOperation({ summary: 'إنشاء فرع جديد' })
  async create(@Auth() auth: AuthContext, @Body() dto: CreateBranchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.branches.create(auth, dto, meta);
  }

  @Patch(':id')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  @ApiOperation({ summary: 'تعديل فرع (الإعدادات التشغيلية والضريبية)' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateBranchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.branches.update(auth, id, dto, meta);
  }

  @Delete(':id')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  @ApiOperation({ summary: 'حذف فرع (إن كان فارغاً وغير افتراضي)' })
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.branches.remove(auth, id, meta);
  }
}
