
import { Controller, Post, Body, Param, UseGuards, Request } from '@nestjs/common';
import { AccountingService } from './accounting.service';

@Controller('accounting')
export class AccountingController {
  constructor(private readonly accountingService: AccountingService) {}

  @Post('entries')
  async createEntry(@Body() body: any, @Request() req: any) {
    // Assuming tenantId and userId can be passed or extracted from auth context
    return this.accountingService.createJournalEntry({
      tenantId: body.tenantId,
      branchId: body.branchId,
      docType: body.docType || 'JV',
      docDate: body.docDate || new Date().toISOString(),
      description: body.description,
      lines: body.lines,
      userId: body.userId || '00000000-0000-0000-0000-000000000000',
    });
  }

  @Post('entries/:id/post')
  async postEntry(@Param('id') id: string, @Body() body: any) {
    return this.accountingService.postJournalEntry(id, body.userId || '00000000-0000-0000-0000-000000000000');
  }

  @Post('entries/:id/reverse')
  async reverseEntry(@Param('id') id: string, @Body() body: any) {
    return this.accountingService.reverseJournalEntry(id, body.userId || '00000000-0000-0000-0000-000000000000', body.reason);
  }
}
