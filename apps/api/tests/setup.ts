// تجهيز اختبارات الـ API: يوجّه الاتصال إلى قاعدة الاختبارات (TEST_*) ويعرّف دالة HTTP عميقة بمفتاح جلسة
// ملاحظة: هذا الملف يُستورد عبر script تسلسل (انظر tests/access-flows.test.ts) لأن الشيم لا ينفّذ import 'reflect-metadata'.
import 'reflect-metadata';
process.env.NODE_ENV = 'test';
process.env.API_TEST_MODE = '1';
process.env.API_PORT = process.env.API_PORT ?? '0';
process.env.API_PREFIX = process.env.API_PREFIX ?? 'api/v1';
process.env.TEST_APP_DATABASE_URL =
  process.env.TEST_APP_DATABASE_URL ?? 'postgresql://app_rw:change-me-app-rw@localhost:5432/malaz_fakher_test';
process.env.TEST_MIGRATOR_DATABASE_URL =
  process.env.TEST_MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher_test';

// نُعطي متغيرات الاتصال قيمة افتراضية مطابقة للبيئة إن كانت السكربتات لم تمرّرها
process.env.APP_DATABASE_URL = process.env.TEST_APP_DATABASE_URL;
process.env.MIGRATOR_DATABASE_URL = process.env.TEST_MIGRATOR_DATABASE_URL;
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET ?? 'test-access-secret-0123456789abcdef0123456789abcdef';
process.env.JWT_ACCESS_TTL = process.env.JWT_ACCESS_TTL ?? '15m';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'test-encryption-key-32-bytes-0000';
process.env.BLIND_INDEX_KEY = process.env.BLIND_INDEX_KEY ?? 'test-blind-index-key';

import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/core/http-exception.filter';
import { AppError } from '../src/core/errors';
import { shutdownDb } from '../src/core/db';
import { shutdownMigratorPool } from '../src/core/db-migrator';

export interface ApiTestClient {
  app: INestApplication;
  close(): Promise<void>;
  fetch(method: string, path: string, opts?: { token?: string; body?: unknown; branchId?: string; headers?: Record<string, string> }): Promise<{ status: number; body: any; headers: Headers }>;
}

let cached: Promise<ApiTestClient> | null = null;

export function startTestApi(): Promise<ApiTestClient> {
  if (!cached) cached = boot();
  return cached;
}

async function boot(): Promise<ApiTestClient> {
  const app = await NestFactory.create(AppModule, { logger: false, cors: true });
  app.setGlobalPrefix(process.env.API_PREFIX ?? 'api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      exceptionFactory: (errors) => {
        const validation = errors.flatMap((e) => Object.values(e.constraints ?? {}));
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
  await app.listen(0);
  const server = await app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}/${process.env.API_PREFIX ?? 'api/v1'}`;

  return {
    app,
    async close() {
      await app.close();
      await shutdownDb();
      await shutdownMigratorPool();
      cached = null;
    },
    async fetch(method, path, opts = {}) {
      const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json', ...(opts.headers ?? {}) };
      if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
      if (opts.branchId) headers['x-branch-id'] = opts.branchId;
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const text = await res.text();
      let body: any = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        /* keep text */
      }
      return { status: res.status, body, headers: res.headers };
    },
  };
}

export const DEMO = { email: 'owner@malaz.local', gmEmail: 'gm@malaz.local', password: 'Malaz@1234' };
export const TENANT_IDS = {
  TENANT: '00000000-0000-7000-8000-000000000001',
  BRANCH_RUH: '00000000-0000-7000-8000-000000000002',
  BRANCH_JED: '00000000-0000-7000-8000-000000000003',
};
