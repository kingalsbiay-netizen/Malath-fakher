import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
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
import { CrmService, type GuestInput } from './crm.service';
import { GUEST_TYPES, ID_TYPES } from './id-validation';

class IdentityDto {
  @IsIn(ID_TYPES as unknown as string[]) idType!: 'national_id' | 'iqama' | 'passport' | 'gcc_id' | 'other';
  @IsString() idNumber!: string;
  @IsOptional() @IsString() idVersion?: string | null;
  @IsOptional() @IsString() issuingCountry?: string | null;
  @IsOptional() @IsString() issueDate?: string | null;
  @IsOptional() @IsString() issueDateHijri?: string | null;
  @IsOptional() @IsString() expiryDate?: string | null;
  @IsOptional() @IsString() expiryDateHijri?: string | null;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

class CreateGuestDto implements GuestInput {
  @IsString() firstNameAr!: string;
  @IsOptional() @IsString() fatherNameAr?: string | null;
  @IsOptional() @IsString() grandfatherNameAr?: string | null;
  @IsString() familyNameAr!: string;
  @IsOptional() @IsString() firstNameEn?: string | null;
  @IsOptional() @IsString() fatherNameEn?: string | null;
  @IsOptional() @IsString() grandfatherNameEn?: string | null;
  @IsOptional() @IsString() familyNameEn?: string | null;
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female' | null;
  @IsOptional() @IsString() birthDate?: string | null;
  @IsOptional() @IsString() birthDateHijri?: string | null;
  @IsOptional() @IsString() guestClass?: string;
  @IsOptional() @IsString() nationality?: string | null;
  @IsOptional() @IsIn(GUEST_TYPES as unknown as string[]) guestType?: 'citizen' | 'resident' | 'gcc_citizen' | 'visitor';
  @IsOptional() @IsString() phoneCountryCode?: string;
  @IsOptional() @IsString() phone?: string | null;
  @IsOptional() @IsString() workPhone?: string | null;
  @IsOptional() @IsString() email?: string | null;
  @IsOptional() @IsString() address?: string | null;
  @IsOptional() @IsString() city?: string | null;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() plateNumber?: string | null;
  @IsOptional() @IsString() photoUrl?: string | null;
  @IsOptional() @IsString() notes?: string | null;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsObject() identity?: IdentityDto | null;
  @IsOptional() @IsUUID('all') companyId?: string | null;
}

class UpdateGuestDto {
  @IsOptional() @IsString() firstNameAr?: string;
  @IsOptional() @IsString() fatherNameAr?: string | null;
  @IsOptional() @IsString() grandfatherNameAr?: string | null;
  @IsOptional() @IsString() familyNameAr?: string;
  @IsOptional() @IsString() firstNameEn?: string | null;
  @IsOptional() @IsString() fatherNameEn?: string | null;
  @IsOptional() @IsString() grandfatherNameEn?: string | null;
  @IsOptional() @IsString() familyNameEn?: string | null;
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female' | null;
  @IsOptional() @IsString() birthDate?: string | null;
  @IsOptional() @IsString() birthDateHijri?: string | null;
  @IsOptional() @IsString() guestClass?: string;
  @IsOptional() @IsString() nationality?: string | null;
  @IsOptional() @IsIn(GUEST_TYPES as unknown as string[]) guestType?: 'citizen' | 'resident' | 'gcc_citizen' | 'visitor';
  @IsOptional() @IsString() phoneCountryCode?: string;
  @IsOptional() @IsString() phone?: string | null;
  @IsOptional() @IsString() workPhone?: string | null;
  @IsOptional() @IsString() email?: string | null;
  @IsOptional() @IsString() address?: string | null;
  @IsOptional() @IsString() city?: string | null;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() plateNumber?: string | null;
  @IsOptional() @IsString() photoUrl?: string | null;
  @IsOptional() @IsString() notes?: string | null;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsObject() identity?: IdentityDto | null;
  @IsOptional() @IsUUID('all') companyId?: string | null;
}

class GuestNoteDto {
  @IsString() note!: string;
}

class MergeGuestDto {
  @IsUUID('all') primaryId!: string;
  @IsUUID('all') duplicateId!: string;
}

class BlacklistDto {
  @IsOptional() @IsUUID('all') guestId?: string;
  @IsOptional() @IsString() fullName?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() idNumber?: string;
  @IsString() reason!: string;
  @IsOptional() @IsIn(['warning', 'block']) level?: 'warning' | 'block';
  @IsOptional() @IsUUID('all') branchId?: string;
  @IsOptional() @IsString() endsAt?: string;
}

class CheckBlacklistDto {
  @IsOptional() @IsUUID('all') guestId?: string;
  @IsOptional() @IsString() idNumber?: string;
  @IsOptional() @IsString() phone?: string;
}

class CompanyDto {
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() cr_number?: string;
  @IsOptional() @IsString() vat_number?: string;
  @IsOptional() @IsString() contact_person?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) credit_limit?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payment_terms_days?: number;
  @IsOptional() @IsIn(['active', 'inactive', 'blocked']) status?: string;
  @IsOptional() @IsString() notes?: string;
}

class CompanyPatchDto {
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() cr_number?: string;
  @IsOptional() @IsString() vat_number?: string;
  @IsOptional() @IsString() contact_person?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) credit_limit?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payment_terms_days?: number;
  @IsOptional() @IsIn(['active', 'inactive', 'blocked']) status?: string;
  @IsOptional() @IsString() notes?: string;
}

class ContractDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsString() contract_number!: string;
  @IsOptional() @IsString() title?: string;
  @IsString() start_date!: string;
  @IsString() end_date!: string;
  @IsOptional() @IsIn(['percent', 'amount']) discount_type?: 'percent' | 'amount';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100) discount_value?: number;
  @IsOptional() @IsObject() special_rates?: Record<string, number>;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) credit_limit?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payment_terms_days?: number;
  @IsOptional() @IsIn(['active', 'expired', 'terminated']) status?: string;
  @IsOptional() @IsString() notes?: string;
}

class ContractPatchDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsString() start_date?: string;
  @IsOptional() @IsString() end_date?: string;
  @IsOptional() @IsIn(['percent', 'amount']) discount_type?: 'percent' | 'amount';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100) discount_value?: number;
  @IsOptional() @IsObject() special_rates?: Record<string, number>;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) credit_limit?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payment_terms_days?: number;
  @IsOptional() @IsIn(['active', 'expired', 'terminated']) status?: string;
  @IsOptional() @IsString() notes?: string;
}

class SupplierDto {
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsString() contact_person?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() vat_number?: string;
  @IsOptional() @IsString() cr_number?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payment_terms_days?: number;
  @IsOptional() @IsIn(['active', 'inactive', 'blocked']) status?: string;
  @IsOptional() @IsString() notes?: string;
}

class SupplierPatchDto {
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsString() contact_person?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() vat_number?: string;
  @IsOptional() @IsString() cr_number?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) payment_terms_days?: number;
  @IsOptional() @IsIn(['active', 'inactive', 'blocked']) status?: string;
  @IsOptional() @IsString() notes?: string;
}

class LookupDto {
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @Type(() => Number) @IsNumber() sort_order?: number;
}

class LookupPatchDto {
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @Type(() => Number) @IsNumber() sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

@ApiTags('CRM')
@ApiBearerAuth()
@Controller('crm')
@UseGuards(AuthGuard, PermissionsGuard)
export class CrmController {
  constructor(private readonly crm: CrmService) {}

  // ─────────── العملاء ───────────
  @Get('guests')
  @RequirePermissions('crm.view')
  @ApiOperation({ summary: 'قائمة العملاء (ملف موحّد بين الفروع) مع بحث وفلترة' })
  async listGuests(
    @Auth() auth: AuthContext,
    @Query('search') search?: string,
    @Query('guestType') guestType?: string,
    @Query('guestClass') guestClass?: string,
    @Query('nationality') nationality?: string,
    @Query('hasBlacklist') hasBlacklist?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.crm.listGuests(auth, { search, guestType, guestClass, nationality, hasBlacklist, page, pageSize });
  }

  @Get('guests/search')
  @RequirePermissions('crm.view')
  @ApiOperation({ summary: 'بحث سريع عن عميل (اسم/هاتف/هوية/لوحة) — لاختيار عميل في شاشة الحجز' })
  async searchGuests(@Auth() auth: AuthContext, @Query('query') query?: string, @Query('idNumber') idNumber?: string, @Query('phone') phone?: string) {
    return this.crm.searchGuests(auth, { query, idNumber, phone });
  }

  @Get('guests/options')
  @RequirePermissions('crm.view')
  @ApiOperation({ summary: 'خيارات نموذج العميل (أنواع الضيف/الهوية/الفئات/الجنسيات)' })
  async guestOptions() {
    return this.crm.guestOptions();
  }

  @Get('guests/suggest')
  @RequirePermissions('crm.view')
  @ApiOperation({ summary: 'الاقتراح التلقائي لنوع الهوية/الضيف من الجنسية' })
  async suggest(@Query('nationality') nationality?: string) {
    return this.crm.suggest(nationality);
  }

  @Get('guests/duplicates')
  @RequirePermissions('crm.merge')
  @ApiOperation({ summary: 'مجموعات العملاء المكررين (بالهاتف/الهوية) للدمج' })
  async duplicates(@Auth() auth: AuthContext) {
    return this.crm.duplicates(auth);
  }

  @Get('guests/:id')
  @RequirePermissions('crm.view')
  @ApiOperation({ summary: 'الملف الموحّد للعميل: إقامات + حجوزات + مدفوعات + ملاحظات + قائمة سوداء' })
  async getGuest(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.crm.getGuest(auth, id);
  }

  @Post('guests')
  @RequirePermissions('crm.manage')
  @ApiOperation({ summary: 'إنشاء عميل جديد (اسم رباعي، هوية مشفّرة، تحقق تلقائي)' })
  async createGuest(@Auth() auth: AuthContext, @Body() dto: CreateGuestDto, @Meta() meta: MetaType) {
    return this.crm.createGuest(auth, dto as GuestInput, meta);
  }

  @Patch('guests/:id')
  @RequirePermissions('crm.manage')
  async updateGuest(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateGuestDto, @Meta() meta: MetaType) {
    return this.crm.updateGuest(auth, id, dto as Partial<GuestInput>, meta);
  }

  @Delete('guests/:id')
  @RequirePermissions('crm.manage')
  @ApiOperation({ summary: 'حذف ناعم لعميل بلا حجوزات/إقامات' })
  async deleteGuest(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.crm.deleteGuest(auth, id, meta);
  }

  @Post('guests/:id/notes')
  @RequirePermissions('crm.manage')
  async addGuestNote(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: GuestNoteDto, @Meta() meta: MetaType) {
    return this.crm.addGuestNote(auth, id, dto.note, meta);
  }

  @Post('guests/merge')
  @RequirePermissions('crm.merge')
  @ApiOperation({ summary: 'دمج عميلين مكررين (نقل الحجوزات/الإقامات/الملاحظات/الوثائق)' })
  async mergeGuests(@Auth() auth: AuthContext, @Body() dto: MergeGuestDto, @Meta() meta: MetaType) {
    return this.crm.mergeGuests(auth, dto.primaryId, dto.duplicateId, meta);
  }

  // ─────────── القائمة السوداء ───────────
  @Get('blacklist')
  @RequirePermissions('crm.view')
  async blacklist(@Auth() auth: AuthContext) {
    return this.crm.blacklist(auth);
  }

  @Post('blacklist')
  @RequirePermissions('crm.blacklist.manage')
  async addBlacklist(@Auth() auth: AuthContext, @Body() dto: BlacklistDto, @Meta() meta: MetaType) {
    return this.crm.addBlacklist(auth, dto, meta);
  }

  @Post('blacklist/check')
  @RequirePermissions('crm.view')
  @ApiOperation({ summary: 'فحص القائمة السوداء (بالنزيل/الهوية/الجوال) — يُنفّذ قبل التسكين' })
  async checkBlacklist(@Auth() auth: AuthContext, @Body() dto: CheckBlacklistDto) {
    return this.crm.checkBlacklist(auth, dto);
  }

  @Delete('blacklist/:id')
  @RequirePermissions('crm.blacklist.manage')
  async removeBlacklist(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.crm.removeBlacklist(auth, id, meta);
  }

  // ─────────── الشركات والعقود ───────────
  @Get('companies')
  @RequirePermissions('companies.view')
  async listCompanies(@Auth() auth: AuthContext, @Query('search') search?: string, @Query('status') status?: string) {
    return this.crm.listCompanies(auth, { search, status });
  }

  @Get('companies/:id')
  @RequirePermissions('companies.view')
  async getCompany(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.crm.getCompany(auth, id);
  }

  @Post('companies')
  @RequirePermissions('companies.manage')
  async createCompany(@Auth() auth: AuthContext, @Body() dto: CompanyDto, @Meta() meta: MetaType) {
    return this.crm.createCompany(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('companies/:id')
  @RequirePermissions('companies.manage')
  async updateCompany(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CompanyPatchDto, @Meta() meta: MetaType) {
    return this.crm.updateCompany(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('companies/:id/contracts')
  @RequirePermissions('companies.manage')
  async createContract(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: ContractDto, @Meta() meta: MetaType) {
    return this.crm.createContract(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('contracts/:id')
  @RequirePermissions('companies.manage')
  async updateContract(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: ContractPatchDto, @Meta() meta: MetaType) {
    return this.crm.updateContract(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  // ─────────── الموردون ───────────
  @Get('suppliers')
  @RequirePermissions('companies.view')
  async listSuppliers(@Auth() auth: AuthContext, @Query('search') search?: string, @Query('status') status?: string) {
    return this.crm.listSuppliers(auth, { search, status });
  }

  @Post('suppliers')
  @RequirePermissions('companies.manage')
  async createSupplier(@Auth() auth: AuthContext, @Body() dto: SupplierDto, @Meta() meta: MetaType) {
    return this.crm.createSupplier(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('suppliers/:id')
  @RequirePermissions('companies.manage')
  async updateSupplier(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: SupplierPatchDto, @Meta() meta: MetaType) {
    return this.crm.updateSupplier(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  // ─────────── القوائم المرجعية ───────────
  @Get('lookups')
  @RequirePermissions('crm.view')
  async lookups(@Auth() auth: AuthContext) {
    return this.crm.listLookups(auth);
  }

  @Post('lookups/:type')
  @RequirePermissions('lookups.manage')
  async createLookup(@Auth() auth: AuthContext, @Param('type') type: 'sources' | 'purposes', @Body() dto: LookupDto, @Meta() meta: MetaType) {
    return this.crm.createLookup(auth, type, dto, meta);
  }

  @Patch('lookups/:type/:id')
  @RequirePermissions('lookups.manage')
  async updateLookup(@Auth() auth: AuthContext, @Param('type') type: 'sources' | 'purposes', @Param('id') id: string, @Body() dto: LookupPatchDto, @Meta() meta: MetaType) {
    return this.crm.updateLookup(auth, type, id, dto, meta);
  }
}
