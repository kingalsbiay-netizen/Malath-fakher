import 'reflect-metadata';
// Vercel's NestJS preset detects the entrypoint by a direct import of @nestjs/core in src/main.ts
import '@nestjs/core';
import { Logger } from '@nestjs/common';
import { createApp } from './app.factory';
import { env } from './core/env';
import { shutdownDb } from './core/db';
import { shutdownMigratorPool } from './core/db-migrator';

async function bootstrap(): Promise<void> {
  const app = await createApp();
  // Hosts such as Render inject PORT; local development uses API_PORT.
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
