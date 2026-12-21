import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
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
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, Meta, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { BillingService } from './billing.service';

type MetaType = { ip: string | null; userAgent: string | null; requestId: string | null };

class PaymentMethodDto {
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() kind?: string;
  @IsOptional() @IsBoolean() requires_reference?: boolean;
  @IsOptional() @IsBoolean() is_credit?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class UpdatePaymentMethodDto {
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @IsString() kind?: string;
  @IsOptional() @IsBoolean() requires_reference?: boolean;
  @IsOptional() @IsBoolean() is_credit?: boolean;
  @IsOptional() @Type(() => Number) @IsNumber() sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

class ReceiptVoucherDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsUUID('all') branchId?: string;
  @IsUUID('all') payment_method_id!: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
  @IsOptional() @IsUUID('all') reservation_id?: string;
  @IsOptional() @IsUUID('all') folio_id?: string;
  @IsOptional() @IsUUID('all') invoice_id?: string;
  @IsOptional() @IsUUID('all') deposit_id?: string;
  @IsString() payer_name!: string;
  @IsOptional() @IsString() purpose?: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsString() payment_time?: string;
  @IsOptional() @IsString() reference_no?: string;
  @IsOptional() @IsString() notes?: string;
}

class UpdateReceiptVoucherDto {
  @IsOptional() @IsString() payer_name?: string;
  @IsOptional() @IsString() purpose?: string;
  @IsOptional() @IsString() reference_no?: string;
  @IsOptional() @IsString() notes?: string;
}

class PaymentVoucherDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsUUID('all') payment_method_id!: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
  @IsOptional() @IsUUID('all') reservation_id?: string;
  @IsOptional() @IsUUID('all') folio_id?: string;
  @IsOptional() @IsUUID('all') expense_id?: string;
  @IsString() payee_name!: string;
  @IsOptional() @IsString() purpose?: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsString() payment_time?: string;
  @IsOptional() @IsString() reference_no?: string;
  @IsOptional() @IsString() notes?: string;
}

class OrderVoucherDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsIn(['bank_deposit', 'transfer', 'other']) order_type?: 'bank_deposit' | 'transfer' | 'other';
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
  @IsOptional() @IsUUID('all') payment_method_id?: string;
  @IsString() beneficiary_name!: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsString() order_time?: string;
  @IsOptional() @IsString() reference_no?: string;
  @IsOptional() @IsString() notes?: string;
}

class SettlementVoucherDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
  @IsOptional() @IsUUID('all') payment_method_id?: string;
  @IsOptional() @IsString() beneficiary_name?: string;
  /** اتجاه التسوية: out = سحب/تحويل من الصندوق (افتراضي)، in = إيداع/تسوية زيادة في الصندوق */
  @IsOptional() @IsIn(['in', 'out']) direction?: 'in' | 'out';
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsString() order_time?: string;
  @IsOptional() @IsString() reference_no?: string;
  @IsOptional() @IsString() notes?: string;
}

class ExpenseDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsString() category?: string;
  @IsString() description!: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsUUID('all') payment_method_id?: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
  @IsOptional() @IsString() expense_date?: string;
  @IsOptional() @IsString() payee_name?: string;
  @IsOptional() @IsString() notes?: string;
}

class DepositReceiveDto {
  @IsUUID('all') reservation_id!: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsUUID('all') payment_method_id?: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
  @IsOptional() @IsIn(['cash', 'card', 'bank_transfer', 'online', 'cheque', 'other']) deposit_type?: string;
  @IsOptional() @IsString() payer_name?: string;
  @IsOptional() @IsString() reference_no?: string;
  @IsOptional() @IsString() notes?: string;
}

class DepositActionDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0.01) amount?: number;
  @IsOptional() @IsUUID('all') payment_method_id?: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @IsUUID('all') shift_id?: string;
}

class InvoiceLineDto {
  @IsString() description!: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) quantity?: number;
  @Type(() => Number) @IsNumber() @Min(0) unit_price!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) discount_amount?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) tax_rate?: number;
}

class CreateInvoiceDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsIn(['standard', 'simplified']) invoice_type?: 'standard' | 'simplified';
  @IsOptional() @IsUUID('all') reservation_id?: string;
  @IsOptional() @IsUUID('all') folio_id?: string;
  @IsOptional() @IsUUID('all') guest_id?: string;
  @IsOptional() @IsUUID('all') company_id?: string;
  @IsOptional() @IsString() supply_date?: string;
  @IsOptional() @IsString() due_date?: string;
  @IsOptional() @IsArray() @IsObject({ each: true }) @Type(() => InvoiceLineDto) lines?: InvoiceLineDto[];
  @IsOptional() @IsString() notes?: string;
}

class UpdateInvoiceDto {
  @IsOptional() @IsArray() @IsObject({ each: true }) @Type(() => InvoiceLineDto) lines?: InvoiceLineDto[];
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsString() due_date?: string;
  @IsOptional() @IsString() supply_date?: string;
}

class SendInvoiceDto {
  @IsOptional() @IsIn(['email', 'sms']) channel?: 'email' | 'sms';
  @IsOptional() @IsString() recipient?: string;
}

class CreditNoteDto {
  @IsOptional() @IsIn(['credit', 'debit']) note_type?: 'credit' | 'debit';
  @IsString() reason!: string;
  @Type(() => Number) @IsNumber() @Min(0.01) amount!: number;
}

class CashBoxDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsString() code!: string;
  @IsString() name_ar!: string;
  @IsOptional() @IsString() name_en?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) opening_balance?: number;
}

class OpenShiftDto {
  @IsOptional() @IsUUID('all') branch_id?: string;
  @IsOptional() @IsUUID('all') cash_box_id?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) opening_balance?: number;
  @IsOptional() @IsString() notes?: string;
}

class CloseShiftDto {
  @IsUUID('all') shift_id!: string;
  @Type(() => Number) @IsNumber() @Min(0) counted_cash!: number;
  @IsOptional() @IsObject() denominations?: Record<string, unknown>;
  @IsOptional() @IsString() notes?: string;
}

@ApiTags('Finance — Billing & Cash')
@ApiBearerAuth()
@Controller('finance')
@UseGuards(AuthGuard, PermissionsGuard)
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  // ───────── طرق الدفع ─────────
  @Get('payment-methods')
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'طرق الدفع (نقد، شبكة/مدى، تحويل بنكي، دفع إلكتروني، آجل)' })
  paymentMethods(@Auth() auth: AuthContext) {
    return this.billing.paymentMethods(auth);
  }

  @Post('payment-methods')
  @RequirePermissions('finance.cashbox.manage')
  @ApiOperation({ summary: 'إضافة طريقة دفع' })
  createPaymentMethod(@Auth() auth: AuthContext, @Body() dto: PaymentMethodDto, @Meta() meta: MetaType) {
    return this.billing.createPaymentMethod(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Patch('payment-methods/:id')
  @RequirePermissions('finance.cashbox.manage')
  @ApiOperation({ summary: 'تعديل طريقة دفع' })
  updatePaymentMethod(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdatePaymentMethodDto, @Meta() meta: MetaType) {
    return this.billing.updatePaymentMethod(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  // ───────── سندات القبض ─────────
  @Get('receipt-vouchers')
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'قائمة سندات القبض' })
  listReceipts(
    @Auth() auth: AuthContext,
    @Query('branchId') branchId?: string,
    @Query('reservationId') reservationId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.billing.listReceiptVouchers(auth, { branchId, reservationId, from, to, search, page, pageSize });
  }

  @Post('receipt-vouchers')
  @RequirePermissions('finance.vouchers.create')
  @ApiOperation({ summary: 'إصدار سند قبض (طريقة الدفع، المستلم منه، الغرض، المبلغ، الوقت، ملاحظة) وتحديث الصندوق والحجز' })
  createReceipt(@Auth() auth: AuthContext, @Body() dto: ReceiptVoucherDto, @Meta() meta: MetaType) {
    const input = dto as unknown as Record<string, unknown>;
    if (!input.branch_id && dto.branchId) input.branch_id = dto.branchId;
    return this.billing.createReceiptVoucher(auth, input, meta);
  }

  @Get('receipt-vouchers/:id')
  @RequirePermissions('finance.view')
  getReceipt(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.billing.getReceiptVoucher(auth, id);
  }

  @Post('receipt-vouchers/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('finance.vouchers.cancel')
  @ApiOperation({ summary: 'إلغاء سند قبض (قيد عكسي على الصندوق والحجز)' })
  cancelReceipt(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.billing.cancelReceiptVoucher(auth, id, meta);
  }

  @Patch('receipt-vouchers/:id')
  @RequirePermissions('finance.vouchers.update')
  @ApiOperation({ summary: 'تعديل بيانات سند قبض غير ملغى (المستلم منه، الغرض، المرجع، الملاحظات) — المبلغ لا يُعدّل' })
  updateReceipt(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateReceiptVoucherDto, @Meta() meta: MetaType) {
    return this.billing.updateReceiptVoucher(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('receipt-vouchers/:id/refund')
  @HttpCode(200)
  @RequirePermissions('finance.vouchers.refund')
  @ApiOperation({ summary: 'سند استرداد: إرجاع مبلغ من سند قبض مُصدر (قيد صرف من الصندوق + تخفيض المدفوع)' })
  refundReceipt(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.billing.refundReceiptVoucher(auth, id, meta);
  }

  // ───────── سندات الصرف ─────────
  @Get('payment-vouchers')
  @RequirePermissions('finance.view')
  listPayments(
    @Auth() auth: AuthContext,
    @Query('branchId') branchId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.billing.listPaymentVouchers(auth, { branchId, from, to, page, pageSize });
  }

  @Post('payment-vouchers')
  @RequirePermissions('finance.vouchers.create')
  @ApiOperation({ summary: 'إصدار سند صرف (المستفيد، الغرض، طريقة الدفع، المبلغ) وخصمه من الصندوق' })
  createPayment(@Auth() auth: AuthContext, @Body() dto: PaymentVoucherDto, @Meta() meta: MetaType) {
    return this.billing.createPaymentVoucher(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('payment-vouchers/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('finance.vouchers.cancel')
  cancelPayment(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.billing.cancelPaymentVoucher(auth, id, meta);
  }

  // ───────── سندات الأمر + تسوية الصندوق ─────────
  @Get('order-vouchers')
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'سندات الأمر (إيداع بنكي/تحويل) وسندات تسوية الصندوق' })
  listOrders(@Auth() auth: AuthContext, @Query('branchId') branchId?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.billing.listOrderVouchers(auth, { branchId, page, pageSize });
  }

  @Post('order-vouchers')
  @RequirePermissions('finance.vouchers.create')
  orderVoucher(@Auth() auth: AuthContext, @Body() dto: OrderVoucherDto, @Meta() meta: MetaType) {
    return this.billing.createOrderVoucher(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('settlement-vouchers')
  @RequirePermissions('finance.vouchers.create')
  @ApiOperation({ summary: 'سند تسوية الصندوق (تسليم نقدية/تسوية)' })
  settlementVoucher(@Auth() auth: AuthContext, @Body() dto: SettlementVoucherDto, @Meta() meta: MetaType) {
    return this.billing.createSettlementVoucher(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('order-vouchers/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('finance.vouchers.cancel')
  cancelOrder(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.billing.cancelOrderVoucher(auth, id, meta);
  }

  // ───────── المصروفات ─────────
  @Get('expenses')
  @RequirePermissions('finance.view')
  listExpenses(
    @Auth() auth: AuthContext,
    @Query('branchId') branchId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.billing.listExpenses(auth, { branchId, from, to, page, pageSize });
  }

  @Post('expenses')
  @RequirePermissions('finance.expenses.create')
  @ApiOperation({ summary: 'تسجيل مصروف (ينشئ سند صرف + حركة صندوق تلقائياً)' })
  createExpense(@Auth() auth: AuthContext, @Body() dto: ExpenseDto, @Meta() meta: MetaType) {
    return this.billing.createExpense(auth, dto as unknown as Record<string, unknown>, meta);
  }

  // ───────── التأمينات ─────────
  @Get('deposits')
  @RequirePermissions('finance.view')
  listDeposits(
    @Auth() auth: AuthContext,
    @Query('reservationId') reservationId?: string,
    @Query('status') status?: string,
    @Query('branchId') branchId?: string,
  ) {
    return this.billing.listDeposits(auth, { reservationId, status, branchId });
  }

  @Post('deposits')
  @RequirePermissions('finance.deposits.manage')
  @ApiOperation({ summary: 'استلام تأمين مرتبط بحجز (ينشئ سند قبض + حركة صندوق)' })
  receiveDeposit(@Auth() auth: AuthContext, @Body() dto: DepositReceiveDto, @Meta() meta: MetaType) {
    return this.billing.receiveDeposit(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('deposits/:id/refund')
  @HttpCode(200)
  @RequirePermissions('finance.deposits.manage')
  @ApiOperation({ summary: 'استرداد تأمين (كلي/جزئي)' })
  refundDeposit(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: DepositActionDto, @Meta() meta: MetaType) {
    return this.billing.refundDeposit(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('deposits/:id/apply')
  @HttpCode(200)
  @RequirePermissions('finance.deposits.manage')
  @ApiOperation({ summary: 'تطبيق تأمين على حساب الحجز (كلي/جزئي)' })
  applyDeposit(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: DepositActionDto, @Meta() meta: MetaType) {
    return this.billing.applyDeposit(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  // ───────── الفواتير الضريبية ─────────
  @Get('invoices')
  @RequirePermissions('finance.view')
  listInvoices(
    @Auth() auth: AuthContext,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('reservationId') reservationId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.billing.listInvoices(auth, { branchId, status, reservationId, search, page, pageSize });
  }

  @Post('invoices')
  @RequirePermissions('finance.invoices.create')
  @ApiOperation({ summary: 'إنشاء مسودة فاتورة ضريبية (من حجز/كشف حساب أو بنود يدوية)' })
  createInvoice(@Auth() auth: AuthContext, @Body() dto: CreateInvoiceDto, @Meta() meta: MetaType) {
    return this.billing.createInvoice(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Get('invoices/:id')
  @RequirePermissions('finance.view')
  getInvoice(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.billing.getInvoice(auth, id);
  }

  @Patch('invoices/:id')
  @RequirePermissions('finance.invoices.create')
  @ApiOperation({ summary: 'تعديل مسودة الفاتورة (غير مسموح بعد الإصدار)' })
  updateInvoice(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateInvoiceDto, @Meta() meta: MetaType) {
    return this.billing.updateInvoice(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('invoices/:id/issue')
  @HttpCode(200)
  @RequirePermissions('finance.invoices.issue')
  @ApiOperation({ summary: 'إصدار الفاتورة: رقم متسلسل + QR ZATCA (المرحلة الأولى) + قفل التعديل' })
  issueInvoice(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.billing.issueInvoice(auth, id, meta);
  }

  @Get('invoices/:id/preview')
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'معاينة الفاتورة ثنائية اللغة (عربي/إنجليزي) للطباعة/PDF مع QR' })
  previewInvoice(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.billing.previewInvoice(auth, id);
  }

  @Post('invoices/:id/print')
  @HttpCode(200)
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'تسجيل طباعة الفاتورة' })
  printInvoice(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: MetaType) {
    return this.billing.printInvoice(auth, id, meta);
  }

  @Post('invoices/:id/send')
  @HttpCode(200)
  @RequirePermissions('finance.invoices.issue')
  @ApiOperation({ summary: 'إرسال الفاتورة (بريد/رسالة نصية) وتسجيلها في الإشعارات وسجل التكامل' })
  sendInvoice(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: SendInvoiceDto, @Meta() meta: MetaType) {
    return this.billing.sendInvoice(auth, id, dto, meta);
  }

  @Get('invoices/:id/credit-notes')
  @RequirePermissions('finance.view')
  listCreditNotes(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.billing.listCreditNotes(auth, id);
  }

  @Post('invoices/:id/credit-notes')
  @RequirePermissions('finance.invoices.credit_note')
  @ApiOperation({ summary: 'إصدار إشعار دائن/مدين على فاتورة صادرة (بديل تعديل الفاتورة)' })
  createCreditNote(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: CreditNoteDto, @Meta() meta: MetaType) {
    return this.billing.createCreditNote(auth, id, dto as unknown as Record<string, unknown>, meta);
  }

  // ───────── الصناديق ─────────
  @Get('cash-boxes')
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'أرصدة الصناديق: مبدئي، وارد، صادر، تأمينات مستلمة/مصروفة، إجمالي النقد، الرصيد الحالي' })
  listCashBoxes(@Auth() auth: AuthContext) {
    return this.billing.listCashBoxes(auth);
  }

  @Post('cash-boxes')
  @RequirePermissions('finance.cashbox.manage')
  createCashBox(@Auth() auth: AuthContext, @Body() dto: CashBoxDto, @Meta() meta: MetaType) {
    return this.billing.createCashBox(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Get('cash-boxes/:id/statement')
  @RequirePermissions('finance.view')
  cashBoxStatement(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.billing.cashBoxStatement(auth, id);
  }

  // ───────── الورديات ─────────
  @Get('shifts')
  @RequirePermissions('finance.view')
  listShifts(@Auth() auth: AuthContext, @Query('branchId') branchId?: string, @Query('status') status?: string) {
    return this.billing.listShifts(auth, { branchId, status });
  }

  @Get('shifts/:id')
  @RequirePermissions('finance.view')
  @ApiOperation({ summary: 'ملخص الوردية: المتوقع من الحركات + الفعلي + الفرق' })
  getShift(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.billing.getShift(auth, id);
  }

  @Post('shifts/open')
  @RequirePermissions('finance.shifts.open')
  @ApiOperation({ summary: 'فتح وردية صندوق' })
  openShift(@Auth() auth: AuthContext, @Body() dto: OpenShiftDto, @Meta() meta: MetaType) {
    return this.billing.openShift(auth, dto as unknown as Record<string, unknown>, meta);
  }

  @Post('shifts/close')
  @HttpCode(200)
  @RequirePermissions('finance.shifts.close')
  @ApiOperation({ summary: 'إقفال الوردية بجرد فعلي (المتوقع = افتتاحي + مقبوضات + تأمينات - مدفوعات - استرداد - أوامر - تسويات)' })
  closeShift(@Auth() auth: AuthContext, @Body() dto: CloseShiftDto, @Meta() meta: MetaType) {
    return this.billing.closeShift(auth, dto as unknown as Record<string, unknown>, meta);
  }
}
