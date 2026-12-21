import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsObject, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Auth, AuthGuard, PermissionsGuard, RequirePermissions } from '../../core/guards';
import type { AuthContext } from '../access/access.types';
import { SyncService, type QueuedOperation } from './sync.service';

class QueuedOperationDto implements QueuedOperation {
  @IsString() clientId!: string;
  @IsIn(['check_in', 'check_out', 'reservation_create', 'transfer', 'extend', 'cancel']) operation!: QueuedOperation['operation'];
  @IsObject() payload!: Record<string, unknown>;
}

class SyncBatchDto {
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => QueuedOperationDto) operations!: QueuedOperationDto[];
}

@ApiTags('Offline sync')
@ApiBearerAuth()
@Controller('sync')
@UseGuards(AuthGuard, PermissionsGuard)
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Post('batch')
  @HttpCode(200)
  @RequirePermissions('reservations.update')
  @ApiOperation({ summary: 'مزامنة قائمة انتظار عمليات الاستقبال (Idempotent عبر clientId)' })
  async batch(@Auth() auth: AuthContext, @Body() dto: SyncBatchDto) {
    return this.sync.syncBatch(auth, dto.operations);
  }
}
