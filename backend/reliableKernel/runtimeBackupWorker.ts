import * as fs from 'node:fs';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import type { RootBinding } from './contracts';
import { assertDatabaseBinding, configureReaderConnection } from './databaseSchema';
import type { SerializedWorkerError } from './databaseWorkerProtocol';
import { requireBackupDestination } from './runtimeBackupDestination';
import { toSqliteFilePath } from './sqliteFilePath';

export interface RuntimeBackupWorkerData {
  binding: RootBinding;
  destinationPath: string;
}

export type RuntimeBackupWorkerResponse =
  | { ok: true }
  | { ok: false; error: SerializedWorkerError };

function serializeBackupError(error: unknown): SerializedWorkerError {
  const value = error as {
    name?: unknown;
    message?: unknown;
    stack?: unknown;
    code?: unknown;
    domain?: unknown;
    recordId?: unknown;
  };
  return {
    name: typeof value?.name === 'string' ? value.name : 'Error',
    message: typeof value?.message === 'string' ? value.message : String(error),
    ...(typeof value?.stack === 'string' ? { stack: value.stack } : {}),
    ...(typeof value?.code === 'string' ? { code: value.code } : {}),
    ...(typeof value?.domain === 'string' ? { domain: value.domain } : {}),
    ...(typeof value?.recordId === 'string' ? { recordId: value.recordId } : {})
  };
}

const BACKUP_STEP_PAGES = 4096;
const BACKUP_COMPLETE_REMAINING_PAGES = 0x7fffffff;
const BACKUP_FINISH_RESTART_THRESHOLD = 2;
const BACKUP_MAX_RESTARTS = 6;
const BACKUP_MAX_STALLS = 8;
const BACKUP_BUSY_DELAYS_MS = [10, 25, 50, 100, 150, 200, 250, 250];
const BACKUP_MAX_ELAPSED_MS = 60_000;
const backupBusyWait = new Int32Array(new SharedArrayBuffer(4));

function busyBackupError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'SQLITE_BUSY' });
}

function rmSyncBestEffort(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup of incomplete backup artifacts.
  }
}

async function runBackupWorker(data: RuntimeBackupWorkerData): Promise<void> {
  const destination = requireBackupDestination(data.destinationPath, data.binding.paths.dataRootPath);
  // Dedicated short-lived read-only connection so online backups never block databaseWorker's
  // request queue. Copy in bounded page batches without forcing unconditional sleeps on smooth
  // progress, and escalate to a single remaining-pages pass if cross-process WAL writes restart
  // the backup so backups and RuntimeDatabase.close() always terminate in bounded time.
  const source = new Database(toSqliteFilePath(data.binding.paths.databasePath), {
    readonly: true,
    fileMustExist: true,
    timeout: 5000
  });
  let backupStarted = false;
  let completed = false;
  try {
    configureReaderConnection(source);
    assertDatabaseBinding(source, data.binding);
    const startedAt = Date.now();
    let previousRemaining: number | undefined;
    let stalls = 0;
    let restarts = 0;
    backupStarted = true;
    await source.backup(toSqliteFilePath(destination), {
      progress: ({ remainingPages }) => {
        if (remainingPages === 0) return BACKUP_STEP_PAGES;
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= BACKUP_MAX_ELAPSED_MS) {
          throw busyBackupError('Runtime SQLite online backup exceeded its time budget; retry the backup.');
        }
        if (previousRemaining !== undefined && remainingPages >= previousRemaining) {
          if (remainingPages > previousRemaining) {
            restarts += 1;
            stalls = 0;
          } else {
            stalls += 1;
          }
          if (restarts > BACKUP_MAX_RESTARTS || stalls > BACKUP_MAX_STALLS) {
            throw busyBackupError(
              'Runtime SQLite online backup could not make bounded progress under concurrent writes; retry the backup.'
            );
          }
          const delayIndex = Math.min(Math.max(stalls, restarts), BACKUP_BUSY_DELAYS_MS.length) - 1;
          const remainingBudgetMs = BACKUP_MAX_ELAPSED_MS - elapsedMs;
          const delayMs = Math.min(BACKUP_BUSY_DELAYS_MS[delayIndex] ?? BACKUP_BUSY_DELAYS_MS[0], remainingBudgetMs);
          if (delayMs > 0) Atomics.wait(backupBusyWait, 0, 0, delayMs);
        } else {
          stalls = 0;
        }
        previousRemaining = remainingPages;
        return restarts >= BACKUP_FINISH_RESTART_THRESHOLD || stalls >= BACKUP_FINISH_RESTART_THRESHOLD
          ? BACKUP_COMPLETE_REMAINING_PAGES
          : BACKUP_STEP_PAGES;
      }
    });
    completed = true;
  } finally {
    try {
      source.close();
    } finally {
      if (backupStarted && !completed) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          rmSyncBestEffort(`${destination}${suffix}`);
        }
      }
    }
  }
}

if (!isMainThread && parentPort && require.main === module) {
  const port = parentPort;
  const data = workerData as RuntimeBackupWorkerData;
  void runBackupWorker(data)
    .then(
      () => {
        port.postMessage({ ok: true } satisfies RuntimeBackupWorkerResponse);
      },
      (error: unknown) => {
        port.postMessage({ ok: false, error: serializeBackupError(error) } satisfies RuntimeBackupWorkerResponse);
      }
    )
    .finally(() => {
      port.close();
    });
}
