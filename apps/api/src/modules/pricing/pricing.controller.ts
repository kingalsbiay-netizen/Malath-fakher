import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, IsUUID, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { PricingService } from './pricing.service';

class QuoteDto {
  @IsUUID() unitTypeId!: string;
  @IsString() checkIn!: string;
  @IsString() checkOut!: string;
  @IsOptional() @IsIn(['daily', 'monthly', 'yearly']) rentalMode?: 'daily' | 'monthly' | 'yearly';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(50) guests?: number;
  @IsOptional() @IsUUID() companyId?: string;
  @IsOptional() @IsString() promoCode?: string;
  @IsOptional() @IsUUID() ratePlanId?: string;
}

class RatePlanDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsUUID() unit_type_id!: string;
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsIn(['daily', 'monthly', 'yearly']) rental_mode?: 'daily' | 'monthly' | 'yearly';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weekly_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) monthly_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) yearly_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weekend_price?: number;
  @IsOptional() @IsArray() @IsNumber({}, { each: true }) weekend_days?: number[];
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_guest_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) min_nights?: number;
  @IsOptional() @IsString() valid_from?: string;
  @IsOptional() @IsString() valid_to?: string;
  @IsOptional() @IsUUID() company_id?: string;
  @IsOptional() @IsUUID() company_contract_id?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}
class RatePlanPatchDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsOptional() @IsUUID() unit_type_id?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsIn(['daily', 'monthly', 'yearly']) rental_mode?: 'daily' | 'monthly' | 'yearly';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) base_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weekly_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) monthly_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) yearly_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weekend_price?: number;
  @IsOptional() @IsArray() @IsNumber({}, { each: true }) weekend_days?: number[];
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_guest_price?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) min_nights?: number;
  @IsOptional() @IsString() valid_from?: string;
  @IsOptional() @IsString() valid_to?: string;
  @IsOptional() @IsUUID() company_id?: string;
  @IsOptional() @IsUUID() company_contract_id?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class SeasonDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsString() name!: string;
  @IsString() start_date!: string;
  @IsString() end_date!: string;
  @IsOptional() @IsIn(['percent', 'amount']) adjustment_type?: 'percent' | 'amount';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) adjustment_value?: number;
  @IsOptional() @IsBoolean() adjustment_amount_type?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weekend_adjustment_value?: number;
  @IsOptional() @IsArray() @IsNumber({}, { each: true }) weekend_days?: number[];
  @IsOptional() @IsUUID() unit_type_id?: string;
  @IsOptional() @Type(() => Number) @IsNumber() priority?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}
class SeasonPatchDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() start_date?: string;
  @IsOptional() @IsString() end_date?: string;
  @IsOptional() @IsIn(['percent', 'amount']) adjustment_type?: 'percent' | 'amount';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) adjustment_value?: number;
  @IsOptional() @IsBoolean() adjustment_amount_type?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) weekend_adjustment_value?: number;
  @IsOptional() @IsArray() @IsNumber({}, { each: true }) weekend_days?: number[];
  @IsOptional() @IsUUID() unit_type_id?: string;
  @IsOptional() @Type(() => Number) @IsNumber() priority?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class PromoDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsIn(['percent', 'amount']) discount_type?: 'percent' | 'amount';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) discount_value?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) min_nights?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) max_discount?: number;
  @IsOptional() @IsString() starts_at?: string;
  @IsOptional() @IsString() ends_at?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}
class PromoPatchDto {
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsIn(['percent', 'amount']) discount_type?: 'percent' | 'amount';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) discount_value?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) min_nights?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) max_discount?: number;
  @IsOptional() @IsString() starts_at?: string;
  @IsOptional() @IsString() ends_at?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class TaxProfileDto {
  @IsOptional() @IsUUID() branch_id?: string;
  @IsString() name!: string;
  @IsOptional() @IsString() vat_number?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100) vat_rate?: number;
  @IsOptional() @IsBoolean() prices_include_vat?: boolean;
  @IsOptional() @IsIn(['half_up', 'bankers']) rounding_mode?: 'half_up' | 'bankers';
  @IsOptional() @IsString() extra_fee_name?: string;
  @IsOptional() @IsIn(['none', 'percent', 'per_night']) extra_fee_type?: 'none' | 'percent' | 'per_night';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_fee_value?: number;
  @IsOptional() @IsBoolean() extra_fee_taxable?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_fee_min_nights?: number;
  @IsOptional() @IsBoolean() is_default?: boolean;
  @IsOptional() @IsBoolean() is_active?: boolean;
}
class TaxProfilePatchDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() vat_number?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100) vat_rate?: number;
  @IsOptional() @IsBoolean() prices_include_vat?: boolean;
  @IsOptional() @IsIn(['half_up', 'bankers']) rounding_mode?: 'half_up' | 'bankers';
  @IsOptional() @IsString() extra_fee_name?: string;
  @IsOptional() @IsIn(['none', 'percent', 'per_night']) extra_fee_type?: 'none' | 'percent' | 'per_night';
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_fee_value?: number;
  @IsOptional() @IsBoolean() extra_fee_taxable?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) extra_fee_min_nights?: number;
  @IsOptional() @IsBoolean() is_default?: boolean;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

@ApiTags('Pricing')
@ApiBearerAuth()
@Controller('pricing')
@UseGuards(AuthGuard, PermissionsGuard)
export class PricingController {
  constructor(private readonly pricing: PricingService) {}

  @Post('quote')
  @HttpCode(200)
  @RequirePermissions('rates.view')
  @ApiOperation({ summary: 'حاسبة السعر: تفصيل ليلي + مواسم + خصومات + ضريبة' })
  async quote(@Auth() auth: AuthContext, @Body() dto: QuoteDto) {
    return this.pricing.quote(auth, dto);
  }

  @Get('rate-plans')
  @RequirePermissions('rates.view')
  async listRatePlans(@Auth() auth: AuthContext, @Query('unitTypeId') unitTypeId?: string) {
    return this.pricing.listRatePlans(auth, unitTypeId);
  }

  @Post('rate-plans')
  @RequirePermissions('rates.manage')
  async createRatePlan(@Auth() auth: AuthContext, @Body() dto: RatePlanDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.createRatePlan(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('rate-plans/:id')
  @RequirePermissions('rates.manage')
  async updateRatePlan(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: RatePlanPatchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.updateRatePlan(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete('rate-plans/:id')
  @RequirePermissions('rates.manage')
  async deleteRatePlan(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.deleteRatePlan(auth, id, meta);
  }

  @Get('seasons')
  @RequirePermissions('rates.view')
  async listSeasons(@Auth() auth: AuthContext) {
    return this.pricing.listSeasons(auth);
  }

  @Post('seasons')
  @RequirePermissions('rates.manage')
  async createSeason(@Auth() auth: AuthContext, @Body() dto: SeasonDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.createSeason(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('seasons/:id')
  @RequirePermissions('rates.manage')
  async updateSeason(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: SeasonPatchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.updateSeason(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete('seasons/:id')
  @RequirePermissions('rates.manage')
  async deleteSeason(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.deleteSeason(auth, id, meta);
  }

  @Get('promotions')
  @RequirePermissions('promotions.view')
  async listPromos(@Auth() auth: AuthContext) {
    return this.pricing.listPromotions(auth);
  }

  @Post('promotions')
  @RequirePermissions('promotions.create')
  async createPromo(@Auth() auth: AuthContext, @Body() dto: PromoDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.createPromotion(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('promotions/:id')
  @RequirePermissions('promotions.update')
  async updatePromo(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: PromoPatchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.updatePromotion(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Delete('promotions/:id')
  @RequirePermissions('promotions.delete')
  async deletePromo(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.deletePromotion(auth, id, meta);
  }

  @Get('tax-profiles')
  @RequirePermissions('tax_profiles.view')
  async listTax(@Auth() auth: AuthContext) {
    return this.pricing.listTaxProfiles(auth);
  }

  @Post('tax-profiles')
  @RequirePermissions('tax_profiles.manage')
  async createTax(@Auth() auth: AuthContext, @Body() dto: TaxProfileDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.createTaxProfile(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('tax-profiles/:id')
  @RequirePermissions('tax_profiles.manage')
  async updateTax(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: TaxProfilePatchDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.pricing.updateTaxProfile(auth, id, dto as unknown as Record<string, unknown>, meta);
  }
}
