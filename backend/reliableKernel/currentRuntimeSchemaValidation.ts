import Database from 'better-sqlite3';
import type { RootBinding } from './contracts';
import { assertCurrentSchema, configureReaderConnection } from './databaseSchema';
import { RUNTIME_DOMAIN_SCHEMAS } from './schema/domainManifest';
import { assertRuntimePhysicalSchemaFingerprint } from './runtimePhysicalSchemaFingerprint';
import { toSqliteFilePath } from './sqliteFilePath';

const SQLITE_BUSY_OR_LOCKED_RE = /^(SQLITE_BUSY|SQLITE_LOCKED)(?:_|$)/;
const VALIDATION_BUSY_TIMEOUT_MS = 500;
const VALIDATION_BUSY_RETRY_DELAYS_MS = [50, 150, 300, 500, 750];
const VALIDATION_BUSY_MAX_ELAPSED_MS = 4_000;

function isSqliteBusyOrLocked(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SQLITE_BUSY_OR_LOCKED_RE.test(code);
}

/** Current-epoch startup is strictly read-only: unknown drift is never repaired in place. */
export async function validateCurrentRuntimeSchema(binding: RootBinding): Promise<void> {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    let database: Database.Database | undefined;
    try {
      database = new Database(toSqliteFilePath(binding.paths.databasePath), {
        readonly: true,
        fileMustExist: true,
        timeout: VALIDATION_BUSY_TIMEOUT_MS
      });
      configureReaderConnection(database);
      database.pragma(`busy_timeout = ${VALIDATION_BUSY_TIMEOUT_MS}`);
      database.exec('BEGIN');
      try {
        assertCurrentSchema(database, binding);
        assertRuntimePhysicalSchemaFingerprint(database, RUNTIME_DOMAIN_SCHEMAS);
        database.exec('COMMIT');
      } catch (error) {
        if (database.inTransaction) {
          try {
            database.exec('ROLLBACK');
          } catch {
            // Preserve the original validation or busy error.
          }
        }
        throw error;
      }
      return;
    } catch (error) {
      const delayMs = VALIDATION_BUSY_RETRY_DELAYS_MS[attempt];
      const elapsedMs = Date.now() - startedAt;
      if (
        !isSqliteBusyOrLocked(error)
        || delayMs === undefined
        || elapsedMs + delayMs + VALIDATION_BUSY_TIMEOUT_MS > VALIDATION_BUSY_MAX_ELAPSED_MS
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } finally {
      database?.close();
    }
  }
}
