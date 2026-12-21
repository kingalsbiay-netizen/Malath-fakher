import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, Public, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { FrontdeskService, type ReservationInput } from './frontdesk.service';

class ReservationUnitDto {
  @IsUUID('all') unit_id!: string;
  @IsOptional() @IsString() check_in?: string;
  @IsOptional() @IsString() check_out?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) rate?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) adults?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) children?: number;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsUUID('all') guest_id?: string;
}

class CompanionDto {
  @IsUUID('all') guest_id!: string;
  @IsOptional() @IsUUID('all') reservation_unit_id?: string;
}

class AddonDto {
  @IsString() description!: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) quantity?: number;
  @Type(() => Number) @IsNumber() @Min(0) unit_price!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) tax_rate?: number;
}

class CreateReservationDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsIn(['individual', 'group']) booking_type?: 'individual' | 'group';
  @IsOptional() @IsIn(['tentative', 'confirmed']) status?: 'tentative' | 'confirmed';
  @IsOptional() @IsUUID('all') source_id?: string | null;
  @IsOptional() @IsString() external_source_ref?: string | null;
  @IsOptional() @IsUUID('all') purpose_id?: string | null;
  @IsOptional() @IsIn(['daily', 'monthly', 'yearly']) rental_mode?: 'daily' | 'monthly' | 'yearly';
  @IsString() check_in!: string;
  @IsOptional() @IsString() check_out?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) nights?: number;
  @IsOptional() @IsBoolean() auto_extend?: boolean;
  @IsOptional() @IsString() end_date?: string | null;
  @IsOptional() @IsString() end_date_hijri?: string | null;
  @IsOptional() @IsUUID('all') guest_id?: string | null;
  @IsOptional() @IsObject() new_guest?: Record<string, unknown> | null;
  @IsOptional() @IsUUID('all') company_id?: string | null;
  @IsOptional() @IsUUID('all') contract_id?: string | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) adults?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) children?: number;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsObject({ each: true }) @Type(() => ReservationUnitDto) units!: ReservationUnitDto[];
  @IsOptional() @IsArray() @IsObject({ each: true }) @Type(() => CompanionDto) companions?: CompanionDto[];
  @IsOptional() @IsArray() @IsObject({ each: true }) @Type(() => AddonDto) addons?: AddonDto[];
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) penalty_total?: number;
  @IsOptional() @IsIn(['percent', 'amount']) discount_type?: 'percent' | 'amount' | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) discount_value?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) override_subtotal?: number | null;
  @IsOptional() @IsString() notes?: string | null;
}

class UpdateReservationDto {
  @IsOptional() @IsIn(['individual', 'group']) booking_type?: 'individual' | 'group';
  @IsOptional() @IsIn(['tentative', 'confirmed']) status?: 'tentative' | 'confirmed';
  @IsOptional() @IsUUID('all') source_id?: string | null;
  @IsOptional() @IsString() external_source_ref?: string | null;
  @IsOptional() @IsUUID('all') purpose_id?: string | null;
  @IsOptional() @IsIn(['daily', 'monthly', 'yearly']) rental_mode?: 'daily' | 'monthly' | 'yearly';
  @IsOptional() @IsString() check_in?: string;
  @IsOptional() @IsString() check_out?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) nights?: number;
  @IsOptional() @IsBoolean() auto_extend?: boolean;
  @IsOptional() @IsString() end_date?: string | null;
  @IsOptional() @IsString() end_date_hijri?: string | null;
  @IsOptional() @IsUUID('all') guest_id?: string | null;
  @IsOptional() @IsUUID('all') company_id?: string | null;
  @IsOptional() @IsUUID('all') contract_id?: string | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) adults?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) children?: number;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsObject({ each: true }) @Type(() => ReservationUnitDto) units?: ReservationUnitDto[];
  @IsOptional() @IsArray() @IsObject({ each: true }) @Type(() => AddonDto) addons?: AddonDto[];
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) penalty_total?: number;
  @IsOptional() @IsIn(['percent', 'amount']) discount_type?: 'percent' | 'amount' | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) discount_value?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) override_subtotal?: number | null;
  @IsOptional() @IsString() notes?: string | null;
}

class CheckInDto {
  @IsOptional() @IsBoolean() override_blacklist?: boolean;
  @IsOptional() @IsString() notes?: string;
}

class CheckOutDto {
  @IsOptional() @IsUUID('all') unit_id?: string;
  @IsOptional() @IsString() notes?: string;
}

class TransferDto {
  @IsUUID('all') from_unit_id!: string;
  @IsUUID('all') to_unit_id!: string;
  @IsOptional() @IsUUID('all') guest_id?: string;
  @IsOptional() @IsString() notes?: string;
}

class TransferBranchDto {
  @IsUUID('all') branch_id!: string;
  @IsOptional() @IsString() reason?: string;
}

class ExtendDto {
  @IsOptional() @IsString() new_check_out?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) extra_nights?: number;
  @IsOptional() @IsString() reason?: string;
}

class CancelDto {
  @IsOptional() @IsString() reason?: string;
}

class CompanionAddDto {
  @IsUUID('all') guest_id!: string;
  @IsOptional() @IsUUID('all') reservation_unit_id?: string;
}

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

@ApiTags('Frontdesk — Reservations')
@ApiBearerAuth()
@Controller('reservations')
@UseGuards(AuthGuard, PermissionsGuard)
export class ReservationsController {
  constructor(private readonly frontdesk: FrontdeskService) {}

  @Get()
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'قائمة الحجوزات (فلاتر: الحالة/التاريخ/الفرع/العميل/الشركة/بحث)' })
  async list(
    @Auth() auth: AuthContext,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('bookingType') bookingType?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('guestId') guestId?: string,
    @Query('companyId') companyId?: string,
    @Query('sourceId') sourceId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.frontdesk.list(auth, { branchId, status, bookingType, from, to, guestId, companyId, sourceId, search, page, pageSize });
  }

  @Get('integration-status')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'شريط حالة التكاملات (أخضر/أحمر) — حكومي/أمني، سياحة، دفع، رسائل...' })
  async integrationStatus(@Auth() auth: AuthContext) {
    return this.frontdesk.integrationStatus(auth);
  }

  @Get('export')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'تصدير قائمة الحجوزات CSV (مُحصّن ضد CSV Injection، نفس فلاتر القائمة)' })
  async exportCsv(
    @Auth() auth: AuthContext,
    @Res() res: Response,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('bookingType') bookingType?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
  ) {
    const csv = await this.frontdesk.exportCsv(auth, { branchId, status, bookingType, from, to, search });
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="reservations-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }

  @Post()
  @RequirePermissions('reservations.create')
  @ApiOperation({ summary: 'إنشاء حجز (معالج الحجز): بيانات أساسية + وحدات + نزلاء + ملخص مالي' })
  async create(@Auth() auth: AuthContext, @Body() dto: CreateReservationDto, @Meta() meta: MetaType) {
    return this.frontdesk.create(auth, dto as unknown as ReservationInput, meta);
  }

  @Get(':id')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'ملخص الحجز الكامل (وحدات + نزلاء + مالي + كشف حساب + تنبيه القائمة السوداء)' })
  async get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.frontdesk.get(auth, id);
  }

  @Patch(':id')
  @RequirePermissions('reservations.update')
  @ApiOperation({ summary: 'حفظ تعديلات الحجز (المعالج) مع إعادة احتساب المالية' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateReservationDto, @Meta() meta: MetaType) {
    return this.frontdesk.update(auth, id, dto as unknown as Partial<ReservationInput>, meta);
  }

  @Post(':id/check-in')
  @HttpCode(200)
  @RequirePermissions('reservations.checkin')
  @ApiOperation({ summary: 'تسجيل الدخول: إنشاء الإقامات + إشغال الوحدات + فحص القائمة السوداء' })
  async checkIn(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CheckInDto, @Meta() meta: MetaType) {
    return this.frontdesk.checkIn(auth, id, { overrideBlacklist: dto.override_blacklist, notes: dto.notes }, meta);
  }

  @Post(':id/check-out')
  @HttpCode(200)
  @RequirePermissions('reservations.checkout')
  @ApiOperation({ summary: 'تسجيل الخروج (كامل أو لوحدة): إخلاء + مهمة تنظيف + إغلاق الكشف' })
  async checkOut(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CheckOutDto, @Meta() meta: MetaType) {
    return this.frontdesk.checkOut(auth, id, { unit_id: dto.unit_id, notes: dto.notes }, meta);
  }

  @Post(':id/revert-checkout')
  @HttpCode(200)
  @RequirePermissions('reservations.revert_checkout')
  @ApiOperation({ summary: 'استرجاع الحجز بعد المغادرة (للمالك والمدير العام): إعادة الوحدة للإشغال + إلغاء مهام التنظيف + إعادة فتح الكشف' })
  async revertCheckOut(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: { notes?: string }, @Meta() meta: MetaType) {
    return this.frontdesk.revertCheckOut(auth, id, { notes: body?.notes }, meta);
  }

  @Post(':id/transfer')
  @HttpCode(200)
  @RequirePermissions('reservations.update')
  @ApiOperation({ summary: 'نقل النزيل بين وحدتين (إن كان مسجّل الدخول: إقامة جديدة + مهمة تنظيف للوحدة السابقة)' })
  async transfer(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: TransferDto, @Meta() meta: MetaType) {
    return this.frontdesk.transfer(auth, id, dto, meta);
  }

  @Post(':id/transfer-branch')
  @HttpCode(200)
  @RequirePermissions('reservations.update')
  @ApiOperation({ summary: 'نقل حجز (غير مسجّل الدخول) إلى فرع آخر مع وحداته وكشف حسابه' })
  async transferBranch(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: TransferBranchDto, @Meta() meta: MetaType) {
    return this.frontdesk.transferBranch(auth, id, dto, meta);
  }

  @Post(':id/extend')
  @HttpCode(200)
  @RequirePermissions('reservations.update')
  @ApiOperation({ summary: 'تمديد الإقامة (تاريخ جديد أو ليالٍ إضافية) مع سجل stay_extensions وتحديث الكشف' })
  async extend(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: ExtendDto, @Meta() meta: MetaType) {
    return this.frontdesk.extend(auth, id, dto, meta);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions('reservations.cancel')
  @ApiOperation({ summary: 'إلغاء الحجز (سبب إلزامي)' })
  async cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CancelDto, @Meta() meta: MetaType) {
    return this.frontdesk.cancel(auth, id, dto, meta);
  }

  @Post(':id/no-show')
  @HttpCode(200)
  @RequirePermissions('reservations.update')
  @ApiOperation({ summary: 'تسجيل عدم حضور (Ignore/No-show)' })
  async noShow(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CancelDto, @Meta() meta: MetaType) {
    return this.frontdesk.noShow(auth, id, dto, meta);
  }

  @Get(':id/statement')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'كشف حساب الحجز (بنود + سندات + فواتير + تأمينات + الملخص)' })
  async statement(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.frontdesk.statement(auth, id);
  }

  @Get(':id/contract')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'بيانات عقد الإقامة للطباعة' })
  async contract(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.frontdesk.contract(auth, id);
  }

  @Get(':id/timeline')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'الجدول الزمني لوحدات الحجز' })
  async timeline(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.frontdesk.timeline(auth, id);
  }

  @Get(':id/portal-link')
  @RequirePermissions('reservations.view')
  @ApiOperation({ summary: 'رابط التسجيل الذاتي للنزيل (بوابة العملاء)' })
  async portalLink(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.frontdesk.portalLink(auth, id);
  }

  @Post(':id/companions')
  @RequirePermissions('reservations.update')
  async addCompanion(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CompanionAddDto, @Meta() meta: MetaType) {
    return this.frontdesk.addCompanion(auth, id, dto, meta);
  }

  @Delete(':id/companions/:guestId')
  @RequirePermissions('reservations.update')
  async removeCompanion(@Auth() auth: AuthContext, @Param('id') id: string, @Param('guestId') guestId: string, @Meta() meta: MetaType) {
    return this.frontdesk.removeCompanion(auth, id, guestId, meta);
  }
}

class PublicRegisterDto {
  @IsString() firstNameAr!: string;
  @IsString() familyNameAr!: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() idType?: string;
  @IsOptional() @IsString() idNumber?: string;
  @IsOptional() @IsString() nationality?: string;
  @IsOptional() @IsString() birthDate?: string;
}

@ApiTags('Public — Guest self registration')
@Controller('public/registration')
export class PublicRegistrationController {
  constructor(private readonly frontdesk: FrontdeskService) {}

  @Post(':token')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'تسجيل بيانات النزيل ذاتياً عبر رابط موقّع (بدون مصادقة)' })
  async register(@Param('token') token: string, @Body() dto: PublicRegisterDto) {
    return this.frontdesk.publicRegister(token, dto as unknown as Record<string, unknown>);
  }

  @Post(':token/request-checkin')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'طلب النزيل تسجيل الدخول ذاتياً (يُؤكَّد من الاستقبال)' })
  async requestCheckin(@Param('token') token: string, @Body() body: { notes?: string }) {
    return this.frontdesk.publicRequestCheckinOut(token, 'check_in', body);
  }

  @Post(':token/request-checkout')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'طلب النزيل تسجيل الخروج ذاتياً (يُؤكَّد من الاستقبال)' })
  async requestCheckout(@Param('token') token: string, @Body() body: { notes?: string }) {
    return this.frontdesk.publicRequestCheckinOut(token, 'check_out', body);
  }
}
