import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AppModule } from './app.module';
import { env } from './core/env';
import { AllExceptionsFilter } from './core/http-exception.filter';
import { AppError } from './core/errors';
import { shutdownDb } from './core/db';
import { shutdownMigratorPool } from './core/db-migrator';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { cors: true, logger: ['error', 'warn', 'log'] });
  app.setGlobalPrefix(env.API_PREFIX);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      exceptionFactory: (errors) => {
        const validation: string[] = [];
        for (const e of errors) validation.push(...Object.values(e.constraints ?? {}));
        return new AppError('VALIDATION_ERROR', 'بيانات المدخلات غير صالحة', { validation });
      },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());

  // طلب request-id موحّد لكل استجابة (للربط مع السجلات والتدقيق)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const rid = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
    req.headers['x-request-id'] = rid;
    res.setHeader('x-request-id', rid);
    next();
  });

  const config = new DocumentBuilder()
    .setTitle('Malaz Fakher API')
    .setDescription('واجهة برمجة نظام ملاذ فاخر — إدارة المنشآت الفندقية (نسخة المرحلة 3: الوحدات وأنواعها والتسعير ولوحة الحالة)')
    .setVersion('0.3.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'bearer')
    .addGlobalParameters({
      name: 'X-Branch-Id',
      in: 'header',
      required: false,
      schema: { type: 'string', format: 'uuid' },
      description: 'الفرع النشط (اختياري) — يقيّد الطلب على الفرع المحدد ويكتشف صلاحية الوصول إليه',
    })
    .build();
  const doc = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup(`${env.API_PREFIX}/docs`, app, doc);

  // HOST hosts (e.g. Render) inject PORT; local dev uses API_PORT
  const port = Number(process.env.PORT ?? process.env.API_PORT ?? env.API_PORT);
  await app.listen(port);
  Logger.log(`Malaz Fakher API listening on http://localhost:${port}/${env.API_PREFIX}`, 'Bootstrap');
  Logger.log(`OpenAPI docs at http://localhost:${port}/${env.API_PREFIX}/docs`, 'Bootstrap');

  const shutdown = async (signal: string) => {
    Logger.log(`Received ${signal}, shutting down...`, 'Bootstrap');
    await app.close();
    await shutdownDb().catch(() => undefined);
    await shutdownMigratorPool().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal bootstrap error', err);
  process.exit(1);
});
