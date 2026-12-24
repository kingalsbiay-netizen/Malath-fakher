import 'reflect-metadata';
// Vercel's NestJS preset detects the entrypoint by a direct import of @nestjs/core in src/main.ts
import '@nestjs/core';
import { Logger } from '@nestjs/common';
import { createApp } from './app.factory';
import { env } from './core/env';
import { shutdownDb } from './core/db';
import { shutdownMigratorPool } from './core/db-migrator';
import pg from 'pg';

async function ensureApplicationRole(): Promise<void> {
  if (
    !env.APP_DATABASE_URL.includes('.supabase.') &&
    !env.MIGRATOR_DATABASE_URL.includes('.supabase.')
  ) return;
  try {
    const appUrl = new URL(env.APP_DATABASE_URL);
    const poolerUser = decodeURIComponent(appUrl.username);
    const roleName = poolerUser.includes('.') ? poolerUser.slice(0, poolerUser.indexOf('.')) : poolerUser;
    const password = decodeURIComponent(appUrl.password);
    if (!roleName || !password) return;

    const migratorUrl = new URL(env.MIGRATOR_DATABASE_URL);
    migratorUrl.searchParams.delete('sslmode');
    migratorUrl.searchParams.delete('uselibpqcompat');
    const quoteIdentifier = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const client = new pg.Client({
      connectionString: migratorUrl.toString(),
      ssl: { rejectUnauthorized: false },
    });
    await client.connect();
    try {
      const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
      const formatResult = await client.query(
        exists.rowCount
          ? 'SELECT format($1, $2, $3) AS sql'
          : "SELECT format('CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', $1, $2) AS sql",
        exists.rowCount
          ? ['ALTER ROLE %I WITH LOGIN PASSWORD %L', roleName, password]
          : [roleName, password],
      );
      await client.query(formatResult.rows[0].sql);
      const quotedRole = quoteIdentifier(roleName);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${quotedRole}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${quotedRole}`);
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${quotedRole}`);
    } finally {
      await client.end();
    }
  } catch (error) {
    Logger.warn(`Application role bootstrap skipped: ${error instanceof Error ? error.message : 'unknown error'}`, 'Bootstrap');
  }
}

async function bootstrap(): Promise<void> {
  await ensureApplicationRole();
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
