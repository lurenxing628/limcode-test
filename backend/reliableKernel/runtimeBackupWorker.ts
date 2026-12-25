import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { isPathBelow } from '../capabilities/filesystem/pathContainment';
import type { RootBinding } from './contracts';
import { assertDatabaseBinding, configureReaderConnection } from './databaseSchema';
import type { SerializedWorkerError } from './databaseWorkerProtocol';
import { toSqliteFilePath } from './sqliteFilePath';

export interface RuntimeBackupWorkerData {
  binding: RootBinding;
  destinationPath: string;
}

export type RuntimeBackupWorkerResponse =
  | { ok: true }
  | { ok: false; error: SerializedWorkerError };

export function requireBackupDestination(value: unknown, dataRootPath: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new TypeError('Backup destination must be an absolute path.');
  }
  const destination = path.resolve(value);
  const controlRoot = path.dirname(path.resolve(dataRootPath));
  if (
    !isPathBelow(controlRoot, destination)
    || isPathBelow(path.resolve(dataRootPath), destination)
    || destination === path.resolve(dataRootPath)
  ) {
    throw new Error('Backup destination must stay inside the control root, outside the active data root.');
  }
  if (fs.existsSync(destination)) throw new Error('Backup destination already exists.');
  return destination;
}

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

async function runBackupWorker(data: RuntimeBackupWorkerData): Promise<void> {
  const destination = requireBackupDestination(data.destinationPath, data.binding.paths.dataRootPath);
  // Dedicated short-lived read-only connection so online backups never block databaseWorker's
  // request queue. Asking for 0x7fffffff pages on the first progress callback copies the whole
  // database in a single consistent snapshot step.
  const source = new Database(toSqliteFilePath(data.binding.paths.databasePath), {
    readonly: true,
    fileMustExist: true
  });
  try {
    configureReaderConnection(source);
    assertDatabaseBinding(source, data.binding);
    await source.backup(toSqliteFilePath(destination), { progress: () => 0x7fffffff });
  } finally {
    source.close();
  }
}

if (!isMainThread && parentPort) {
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
