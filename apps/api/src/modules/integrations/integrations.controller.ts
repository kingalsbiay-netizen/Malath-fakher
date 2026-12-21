import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MinLength } from 'class-validator';
import { Auth, AuthGuard, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { IntegrationsService, type IntegrationUpdate } from './integrations.service';

class UpdateIntegrationDto implements IntegrationUpdate {
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsIn(['connected', 'disconnected', 'error', 'disabled']) status?: 'connected' | 'disconnected' | 'error' | 'disabled';
  @IsOptional() @IsObject() config?: Record<string, unknown>;
  @IsOptional() @IsString() name_ar?: string;
  @IsOptional() @IsIn([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) sort_order?: number;
}

class CreateTemplateDto {
  @IsString() @MinLength(2) code!: string;
  @IsIn(['sms', 'whatsapp', 'email', 'in_app', 'push']) channel!: string;
  @IsString() @MinLength(2) name!: string;
  @IsOptional() @IsString() subject?: string;
  @IsString() @MinLength(2) body!: string;
}

class UpdateTemplateDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() subject?: string;
  @IsOptional() @IsString() body?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

@ApiTags('Integrations')
@ApiBearerAuth()
@Controller('integrations')
@UseGuards(AuthGuard, PermissionsGuard)
export class IntegrationsController {
  constructor(private readonly svc: IntegrationsService) {}

  @Get()
  @RequirePermissions('integrations.view')
  @ApiOperation({ summary: 'سوق التكاملات: قائمة التكاملات وحالتها' })
  async list(@Auth() auth: AuthContext) {
    return this.svc.list(auth);
  }

  @Patch(':id')
  @RequirePermissions('integrations.manage')
  @ApiOperation({ summary: 'تفعيل/تعطيل تكامل أو تعديل إعداداته' })
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateIntegrationDto) {
    return this.svc.update(auth, id, dto);
  }

  @Get('message-templates')
  @RequirePermissions('integrations.view')
  @ApiOperation({ summary: 'قوالب الرسائل (SMS/WhatsApp/Email)' })
  async templates(@Auth() auth: AuthContext) {
    return this.svc.templates(auth);
  }

  @Post('message-templates')
  @RequirePermissions('integrations.manage')
  @ApiOperation({ summary: 'إنشاء قالب رسالة' })
  async createTemplate(@Auth() auth: AuthContext, @Body() dto: CreateTemplateDto) {
    return this.svc.createTemplate(auth, dto);
  }

  @Patch('message-templates/:id')
  @RequirePermissions('integrations.manage')
  @ApiOperation({ summary: 'تعديل قالب رسالة' })
  async updateTemplate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() dto: UpdateTemplateDto) {
    return this.svc.updateTemplate(auth, id, dto);
  }
}
