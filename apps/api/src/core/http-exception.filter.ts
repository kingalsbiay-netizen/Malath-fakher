/**
 * الفلتر الموحّد للأخطاء: { error: { code, message, details, requestId } }
 * يعالج AppError وHttpException والأخطاء غير المتوقعة بأسلوب واحد.
 */
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppError } from './errors';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    if (exception instanceof AppError) {
      const status = exception.getStatus();
      const body = exception.getResponse() as { code: string; message: string; details?: Record<string, unknown> };
      res.status(status).json({
        error: { code: body.code, message: body.message, details: body.details, requestId: (req.headers['x-request-id'] as string) ?? null },
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const r = exception.getResponse();
      const payload = typeof r === 'string' ? { message: r } : (r as Record<string, unknown>);
      const code = status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : status === 401 ? 'UNAUTHENTICATED' : status === 422 || status === 400 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
      res.status(status).json({
        error: {
          code,
          message: (payload.message as string | string[] | undefined) ?? exception.message,
          details: Array.isArray(payload.message) ? { validation: payload.message } : undefined,
          requestId: (req.headers['x-request-id'] as string) ?? null,
        },
      });
      return;
    }

    const err = exception as { code?: string; message?: string; stack?: string };
    this.logger.error(`Unhandled ${req.method} ${req.url}: ${err?.message ?? exception}`);
    if (err?.code === '23505') {
      res.status(409).json({ error: { code: 'CONFLICT', message: 'قيمة مكررة', details: { constraint: (err as { constraint?: string }).constraint }, requestId: null } });
      return;
    }
    if (err?.code === '23P01') {
      res.status(409).json({ error: { code: 'CONFLICT', message: 'تعارض في الفترة الزمنية (تداخل مع حجز آخر)', details: { constraint: (err as { constraint?: string }).constraint }, requestId: null } });
      return;
    }
    if (err?.code === '23514') {
      res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: err.message ?? 'قيمة غير صالحة', details: { constraint: (err as { constraint?: string }).constraint }, requestId: null } });
      return;
    }
    if (err?.code === '22P02') {
      res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'قيمة غير صالحة للمدخل', requestId: null } });
      return;
    }
    if (err?.code === '42501' || err?.code === 'P0001') {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: err.message ?? 'العملية ممنوعة', requestId: null } });
      return;
    }
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'خطأ داخلي غير متوقع', requestId: (req.headers['x-request-id'] as string) ?? null } });
  }
}
