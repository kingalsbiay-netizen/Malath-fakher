import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, AuthGuard, AllowPending2fa, Meta, Public, type RequestWithContext } from '../../core/guards';
import type { AuthContext } from './access.types';
import { AuthService } from './auth.service';
import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';

export class LoginDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(1) password!: string;
  @IsOptional() @IsString() tenantSlug?: string;
  @IsOptional() @IsString() deviceName?: string;
}

export class RefreshDto {
  @IsString() refreshToken!: string;
}

export class Verify2faDto {
  @IsString() code!: string;
}

export class ChangePasswordDto {
  @IsString() currentPassword!: string;
  @IsString() newPassword!: string;
}

export class Enable2faDto {
  @IsString() code!: string;
}

export class Disable2faDto {
  @IsString() password!: string;
  @IsString() code!: string;
}

@ApiTags('Auth')
@Controller('auth')
@UseGuards(AuthGuard)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOperation({ summary: 'تسجيل الدخول (بريد وكلمة مرور) — يعيد رموز الجلسة أو pending2fa' })
  async login(@Body() dto: LoginDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.auth.login(
      { email: dto.email, password: dto.password, tenantSlug: dto.tenantSlug, deviceName: dto.deviceName },
      meta,
    );
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ summary: 'تدوير رمز التحديث (Refresh Token Rotation)' })
  async refresh(@Body() dto: RefreshDto) {
    return this.auth.refresh(dto.refreshToken);
  }

  @Post('logout')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'تسجيل الخروج — إبطال عائلة الجلسة' })
  async logout(@Auth() auth: AuthContext, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    await this.auth.logout(
      { tenantId: auth.user.tenantId, userId: auth.user.id, sessionId: auth.sessionId, familyId: auth.familyId },
      meta,
    );
    return { ok: true };
  }

  @AllowPending2fa()
  @Post('2fa/verify')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'التحقق بخطوتين (TOTP) للجلسة المعلّقة' })
  async verify2fa(@Auth() auth: AuthContext, @Body() dto: Verify2faDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.auth.verify2fa(
      { tenantId: auth.user.tenantId, userId: auth.user.id, sessionId: auth.sessionId, familyId: auth.familyId },
      dto.code,
      meta,
    );
  }

  @AllowPending2fa()
  @Post('2fa/setup')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'إعداد المصادقة الثنائية (سر + رموز استرجاع)' })
  async setup2fa(@Auth() auth: AuthContext) {
    return this.auth.setup2fa(auth.user.tenantId, auth.user.id);
  }

  @AllowPending2fa()
  @Post('2fa/enable')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'تفعيل المصادقة الثنائية بعد تأكيد الرمز' })
  async enable2fa(@Auth() auth: AuthContext, @Body() dto: Enable2faDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.auth.enable2fa(auth.user.tenantId, auth.user.id, dto.code, meta);
  }

  @Post('2fa/disable')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'تعطيل المصادقة الثنائية (كلمة مرور + رمز)' })
  async disable2fa(@Auth() auth: AuthContext, @Body() dto: Disable2faDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return this.auth.disable2fa(auth.user.tenantId, auth.user.id, dto.password, dto.code, meta);
  }

  @Post('change-password')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'تغيير كلمة المرور (يلزم إعادة الدخول بعدها)' })
  async changePassword(@Auth() auth: AuthContext, @Body() dto: ChangePasswordDto, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    await this.auth.changePassword(auth.user.tenantId, auth.user.id, dto, meta);
    return { ok: true };
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'ملف المستخدم الحالي + أدواره وفروعه وصلاحياته' })
  async me(@Auth() auth: AuthContext) {
    const profile = await this.auth.me(auth);
    return { ...profile, permissions: [...auth.permissions].sort(), all_branches: auth.allBranches };
  }

  @Get('sessions')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'جلسات المستخدم الحالي' })
  async sessions(@Auth() auth: AuthContext) {
    return this.auth.listSessions(auth.user.tenantId, auth.user.id);
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'إبطال جلسة محددة' })
  async revokeSession(@Auth() auth: AuthContext, @Param('id') id: string, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    await this.auth.revokeSession(auth.user.tenantId, auth.user.id, id, meta);
    return { ok: true };
  }

  @Post('sessions/revoke-all')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'إبطال جميع جلسات المستخدم' })
  async revokeAll(@Auth() auth: AuthContext, @Meta() meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    const count = await this.auth.revokeAllSessions(auth.user.tenantId, auth.user.id, meta);
    return { ok: true, revoked: count };
  }
}
