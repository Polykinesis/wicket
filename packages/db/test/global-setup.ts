// URL from node:url rather than the global: this package's types include
// @cloudflare/workers-types, whose global URL node's fileURLToPath rejects.
import { fileURLToPath, URL } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** This run's database, or null when TEST_DATABASE_URL is unset and the tests skip. */
    testDatabaseUrl: string | null;
  }
}

/**
 * One throwaway database per run, migrated with the same files drizzle-kit
 * applies to Neon, and dropped afterwards.
 *
 * TEST_DATABASE_URL must point at a disposable Postgres as a superuser: the CI
 * service container, or locally
 * `docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:18`.
 *
 * Nothing here changes a password or any other cluster-wide setting. Roles are
 * cluster-wide in Postgres, so giving `app_user` a password to log in with
 * would, against the wrong URL, change the credential production connects
 * with. The tests `SET ROLE app_user` instead. The only cluster-level effects
 * are this run's database, dropped in teardown, and the NOLOGIN `app_user` role
 * that migration 0001 creates if it is missing.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) {
    project.provide("testDatabaseUrl", null);
    return async () => undefined;
  }

  const name = `cf_wicket_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = postgres(adminUrl, { max: 1 });
  await admin`create database ${admin(name)}`;

  const dropDatabase = async (): Promise<void> => {
    await admin`drop database if exists ${admin(name)} with (force)`;
    await admin.end();
  };

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const testUrl = url.toString();

  const migrator = postgres(testUrl, { max: 1 });
  try {
    await migrate(drizzle(migrator), {
      migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    });
  } catch (error) {
    await migrator.end();
    await dropDatabase();
    throw error;
  }
  await migrator.end();

  project.provide("testDatabaseUrl", testUrl);
  return dropDatabase;
}
