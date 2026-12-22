import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { env } from './core/env';
import { AllExceptionsFilter } from './core/http-exception.filter';
import { AppError } from './core/errors';

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    cors: true,
    logger: ['error', 'warn', 'log'],
  });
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

  return app;
}
