import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { syncDirectoryDurablySync } from '../capabilities/filesystem/durableDirectorySync';
import { requireCasObjectIdentity, type CasObjectIdentity } from './casObjectAccess';
import { RUNTIME_KERNEL_EPOCH, type RootBinding } from './contracts';
import type { HistoricalRootBinding } from './rootAuthority';
import { fileDescriptorMatchesPathState, fileStateIdentity } from './fileTargetBoundary';
import { looseCasObjectLocation, verifyCasObjectBytes } from './looseCasObjectAccess';
import {
  PACKED_CAS_FILE, PACKED_CAS_MAX_BODY_BYTES, PACKED_CAS_MAX_QUEUED_BYTES,
  packedCasRequestCharge, type PackedCasIdentity, type PackedCasOpenOptions, type PackedCasPlacement, type PackedCasPublication
} from './packedCasWorkerProtocol';
import { toSqliteFilePath } from './sqliteFilePath';

const METADATA_SQL = 'CREATE TABLE cas_metadata (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), data_set_id TEXT NOT NULL, root_instance_id TEXT NOT NULL, root_generation INTEGER NOT NULL CHECK (root_generation > 0))';
const BODY_SQL = `CREATE TABLE cas_body (digest BLOB NOT NULL CHECK (typeof(digest) = 'blob' AND length(digest) = 32), body BLOB NOT NULL CHECK (typeof(body) = 'blob' AND length(body) <= ${PACKED_CAS_MAX_BODY_BYTES}))`;
const INDEX_SQL = 'CREATE UNIQUE INDEX cas_body_digest ON cas_body (digest)';
// A corrupt oversized value must be rejected before SQLite materializes it into a JS Buffer.
const READ_BODY_SQL = `SELECT CASE WHEN typeof(body) = 'blob' AND length(body) <= ${PACKED_CAS_MAX_BODY_BYTES} THEN body ELSE NULL END AS body FROM cas_body WHERE digest = ?`;
const EXPECTED_SCHEMA = [
  ['index', 'cas_body_digest', 'cas_body', INDEX_SQL],
  ['table', 'cas_body', 'cas_body', BODY_SQL],
  ['table', 'cas_metadata', 'cas_metadata', METADATA_SQL]
];
const SQLITE_BUSY_OR_LOCKED_RE = /^(SQLITE_BUSY|SQLITE_LOCKED)(?:_|$)/;
interface BusyRetryBudget {
  readonly busyTimeoutMs: number;
  readonly delaysMs: readonly number[];
  readonly maxElapsedMs: number;
}
const READONLY_BUSY_TIMEOUT_MS = 500;
const READONLY_BUSY_BUDGET: BusyRetryBudget = {
  busyTimeoutMs: READONLY_BUSY_TIMEOUT_MS,
  delaysMs: [25, 75, 150],
  maxElapsedMs: 2000
};
const WRITER_BUSY_TIMEOUT_MS = 800;
const WRITER_BUSY_BUDGET: BusyRetryBudget = {
  busyTimeoutMs: WRITER_BUSY_TIMEOUT_MS,
  delaysMs: [50, 100, 250, 500],
  maxElapsedMs: 5000
};
const SNAPSHOT_BUSY_DELAYS_MS = [25, 50, 100, 200, 350, 500, 500, 500];
const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const TRANSIENT_FS_DELAYS_MS = [10, 25, 50, 100];
const WAL_PUBLICATION_PAUSE_BYTES = 32 * 1024 * 1024;
const busyWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * The physical small-body backend. Every SQLite call runs in a worker. The owner supplies the
 * authoritative root fence; snapshots use their recorded source identity with private paths.
 * Opening an old loose-only root is read-only with respect to its filesystem.
 */
export class PackedCasStore {
  public readonly databasePath: string;
  private readonly binding: HistoricalRootBinding;
  private readonly readOnly: boolean;
  private readonly busyTimeoutMs: number;
  private readonly busyBudget: BusyRetryBudget;
  private database?: Database.Database;
  private readBodyStatement?: Database.Statement;
  private inspectByteLengthStatement?: Database.Statement;
  private existsBodyStatement?: Database.Statement;
  private insertBodyStatement?: Database.Statement;
  private identity?: fs.BigIntStats;
  private rootIdentity?: fs.BigIntStats;
  private lastObservedWal?: fs.BigIntStats;
  private verifiedAbsentOnOpen = false;
  private closed = false;

  public constructor(binding: HistoricalRootBinding, options: PackedCasOpenOptions = {}) {
    if (isMainThread) throw new Error('Packed CAS SQLite connections belong to worker threads.');
    if (binding.runtimeKernelEpoch !== RUNTIME_KERNEL_EPOCH
      && !(binding.runtimeKernelEpoch === 6 && options.readOnly === true)) {
      throw corrupt('Packed CAS requires current Runtime admission or the exact published epoch-6 read-only admission.');
    }
    this.binding = binding;
    this.readOnly = options.readOnly === true;
    this.busyTimeoutMs = this.readOnly ? READONLY_BUSY_TIMEOUT_MS : WRITER_BUSY_TIMEOUT_MS;
    this.busyBudget = this.readOnly ? READONLY_BUSY_BUDGET : WRITER_BUSY_BUDGET;
    this.databasePath = path.join(binding.paths.casRootPath, PACKED_CAS_FILE);
    withBusyRetry(() => this.openExisting(true), this.busyBudget);
  }

  public readBytes(object: CasObjectIdentity): Buffer | undefined {
    this.assertOpen();
    const identity = requireCasObjectIdentity(object);
    if (identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES)) return undefined;
    return withBusyRetry(() => {
      const database = this.openExisting();
      if (!database) return undefined;
      const select = this.readBodyStatement ??= database.prepare(READ_BODY_SQL);
      const row = select.get(Buffer.from(identity.sha256, 'hex')) as { body: unknown } | undefined;
      this.assertFileIdentity();
      if (!row) return undefined;
      if (!Buffer.isBuffer(row.body) || row.body.length > PACKED_CAS_MAX_BODY_BYTES) throw corrupt('Invalid packed CAS body.');
      // Per-key proof only. This never hashes another body or the mutable SQLite file.
      return Buffer.from(verifyCasObjectBytes(identity, row.body));
    }, this.busyBudget);
  }

  /** Batched read with one pre/post file-identity fence and one read transaction for the whole batch. */
  public readBytesBatch(objects: readonly CasObjectIdentity[]): Array<Buffer | undefined> {
    this.assertOpen();
    const identities = objects.map(requireCasObjectIdentity);
    if (identities.length === 0) return [];
    if (identities.every(identity => identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES))) {
      return identities.map(() => undefined);
    }
    return withBusyRetry(() => {
      const database = this.openExisting();
      if (!database) return identities.map(() => undefined);
      const select = this.readBodyStatement ??= database.prepare(READ_BODY_SQL);
      const rawByDigest = new Map<string, { body: unknown } | undefined>();
      const readAll = database.transaction(() => {
        for (const identity of identities) {
          if (identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES) || rawByDigest.has(identity.sha256)) continue;
          rawByDigest.set(identity.sha256, select.get(Buffer.from(identity.sha256, 'hex')) as { body: unknown } | undefined);
        }
      });
      readAll();
      this.assertFileIdentity();
      const verifiedByDigest = new Map<string, Buffer>();
      return identities.map(identity => {
        if (identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES)) return undefined;
        const row = rawByDigest.get(identity.sha256);
        if (!row) return undefined;
        const cached = verifiedByDigest.get(identity.sha256);
        if (cached !== undefined) {
          if (BigInt(cached.length) !== identity.byte_length) throw new Error('CAS object byte length mismatch.');
          return Buffer.from(cached);
        }
        if (!Buffer.isBuffer(row.body) || row.body.length > PACKED_CAS_MAX_BODY_BYTES) throw corrupt('Invalid packed CAS body.');
        const verified = verifyCasObjectBytes(identity, row.body);
        verifiedByDigest.set(identity.sha256, verified);
        return Buffer.from(verified);
      });
    }, this.busyBudget);
  }

  /** Presence/length only, preserving Runtime admission and backup coverage proof strength. */
  public inspectByteLength(object: CasObjectIdentity): bigint | undefined {
    this.assertOpen();
    const identity = requireCasObjectIdentity(object);
    if (identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES)) return undefined;
    return withBusyRetry(() => {
      const database = this.openExisting();
      if (!database) return undefined;
      const inspect = this.inspectByteLengthStatement
        ??= database.prepare('SELECT typeof(body) AS body_type, length(body) AS byte_length FROM cas_body WHERE digest = ?');
      const row = inspect.get(Buffer.from(identity.sha256, 'hex')) as { body_type: unknown; byte_length: unknown } | undefined;
      this.assertFileIdentity();
      if (!row) return undefined;
      if (row.body_type !== 'blob' || typeof row.byte_length !== 'number' || !Number.isSafeInteger(row.byte_length)
        || row.byte_length < 0 || row.byte_length > PACKED_CAS_MAX_BODY_BYTES) throw corrupt('Invalid packed CAS body length.');
      return BigInt(row.byte_length);
    }, this.busyBudget);
  }

  /** Batched presence/length proof with one pre/post file-identity fence and one read transaction. */
  public inspectByteLengthBatch(objects: readonly CasObjectIdentity[]): Array<bigint | undefined> {
    this.assertOpen();
    const identities = objects.map(requireCasObjectIdentity);
    if (identities.length === 0) return [];
    if (identities.every(identity => identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES))) {
      return identities.map(() => undefined);
    }
    return withBusyRetry(() => {
      const database = this.openExisting();
      if (!database) return identities.map(() => undefined);
      const inspect = this.inspectByteLengthStatement
        ??= database.prepare('SELECT typeof(body) AS body_type, length(body) AS byte_length FROM cas_body WHERE digest = ?');
      const rawByDigest = new Map<string, { body_type: unknown; byte_length: unknown } | undefined>();
      const inspectAll = database.transaction(() => {
        for (const identity of identities) {
          if (identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES) || rawByDigest.has(identity.sha256)) continue;
          rawByDigest.set(identity.sha256, inspect.get(Buffer.from(identity.sha256, 'hex')) as { body_type: unknown; byte_length: unknown } | undefined);
        }
      });
      inspectAll();
      this.assertFileIdentity();
      return identities.map(identity => {
        if (identity.byte_length > BigInt(PACKED_CAS_MAX_BODY_BYTES)) return undefined;
        const row = rawByDigest.get(identity.sha256);
        if (!row) return undefined;
        if (row.body_type !== 'blob' || typeof row.byte_length !== 'number' || !Number.isSafeInteger(row.byte_length)
          || row.byte_length < 0 || row.byte_length > PACKED_CAS_MAX_BODY_BYTES) throw corrupt('Invalid packed CAS body length.');
        return BigInt(row.byte_length);
      });
    }, this.busyBudget);
  }

  public publishBatch(entries: readonly PackedCasPublication[]): PackedCasPlacement[] {
    this.assertOpen();
    if (this.readOnly) throw new Error('A read-only packed CAS owner cannot publish.');
    if (packedCasRequestCharge({ kind: 'publishBatch', entries: [...entries] }) > PACKED_CAS_MAX_QUEUED_BYTES) {
      throw new RangeError('Packed CAS publication batch exceeds its byte budget.');
    }
    const inputs = entries.map(entry => {
      const object = requireCasObjectIdentity(entry.object);
      const bytes = Buffer.from(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);
      if (bytes.length > PACKED_CAS_MAX_BODY_BYTES || BigInt(bytes.length) !== object.byte_length) {
        throw new RangeError('Packed CAS publication requires an exact body of at most 8192 bytes.');
      }
      return { object, bytes, digest: Buffer.from(object.sha256, 'hex') };
    });
    if (!inputs.length) return [];
    return withBusyRetry(() => {
      // Validate a present store even when every requested key is still stored loose.
      let database = this.openExisting(true);
      const looseChecked = new Map<string, boolean>();
      const sha256RootPresent = inputs.length <= 1
        || statOrUndefined(path.join(this.binding.paths.casRootPath, 'sha256'), false) !== undefined;
      const loose = inputs.map(entry => {
        if (database && (this.existsBodyStatement ??= database.prepare('SELECT 1 FROM cas_body WHERE digest = ?')).get(entry.digest)) {
          return false;
        }
        if (!sha256RootPresent) return false;
        let matched = looseChecked.get(entry.object.sha256);
        if (matched === undefined) {
          matched = existingLooseMatches(this.binding.paths.casRootPath, entry.object, entry.bytes);
          looseChecked.set(entry.object.sha256, matched);
        }
        return matched;
      });
      if (!database && loose.every(Boolean)) {
        syncReusedLooseDirectories(this.binding.paths.casRootPath, inputs.map(entry => entry.object));
        return loose.map(() => 'loose');
      }
      database ??= this.createAndOpen();
      this.assertWalBudget(database);
      const select = this.readBodyStatement ??= database.prepare(READ_BODY_SQL);
      const insert = this.insertBodyStatement ??= database.prepare('INSERT INTO cas_body (digest, body) VALUES (?, ?)');
      const publish = database.transaction(() => {
        return inputs.map((entry, index): PackedCasPlacement => {
          const row = select.get(entry.digest) as { body: unknown } | undefined;
          if (row) {
            if (!Buffer.isBuffer(row.body) || row.body.length > PACKED_CAS_MAX_BODY_BYTES || !row.body.equals(entry.bytes)) {
              throw corrupt('Existing packed CAS object does not match its published bytes.');
            }
            return 'packed';
          }
          // A committed packed row wins. Existing loose digests were checked above and are reused without moving bytes.
          if (loose[index]) return 'loose';
          insert.run(entry.digest, entry.bytes);
          return 'packed';
        });
      });
      const result = publish.immediate();
      this.assertFileIdentity();
      syncReusedLooseDirectories(this.binding.paths.casRootPath,
        inputs.filter((_entry, index) => result[index] === 'loose').map(entry => entry.object));
      // FULL commits precede this acknowledgement and every Runtime ContentObject transaction.
      return result;
    }, this.busyBudget);
  }

  /** The caller snapshots Runtime metadata first; later immutable/orphan body rows are harmless. */
  public async snapshot(destination: string): Promise<boolean> {
    const database = withBusyRetry(() => this.openExisting(true), this.busyBudget);
    if (!database) return false;
    const target = path.resolve(destination);
    if (target === path.resolve(this.databasePath)) throw new Error('Packed CAS snapshot must have an independent destination.');
    // Exclusive reservation avoids overwriting an existing mutable container or backup.
    const descriptor = fs.openSync(target, 'wx', 0o600);
    fs.closeSync(descriptor);
    try {
      let remaining: number | undefined;
      let stalls = 0;
      let restarts = 0;
      await database.backup(toSqliteFilePath(target), { progress: progress => {
        if (remaining !== undefined && progress.remainingPages >= remaining) {
          if (progress.remainingPages > remaining) restarts += 1;
          else stalls += 1;
          if (stalls > SNAPSHOT_BUSY_DELAYS_MS.length || restarts > SNAPSHOT_BUSY_DELAYS_MS.length) {
            throw Object.assign(new Error('Packed CAS snapshot could not make bounded progress; retry the same snapshot.'), { code: 'SQLITE_BUSY' });
          }
          const delayIndex = Math.min(Math.max(stalls, restarts), SNAPSHOT_BUSY_DELAYS_MS.length) - 1;
          Atomics.wait(busyWait, 0, 0, SNAPSHOT_BUSY_DELAYS_MS[delayIndex] ?? SNAPSHOT_BUSY_DELAYS_MS[0]);
        } else stalls = 0;
        remaining = progress.remainingPages;
        return 256;
      } });
      this.assertFileIdentity();
      const destinationDatabase = new Database(toSqliteFilePath(target), { fileMustExist: true, timeout: WRITER_BUSY_TIMEOUT_MS });
      try {
        configure(destinationDatabase, false, true, WRITER_BUSY_TIMEOUT_MS);
        assertSchemaAndBinding(destinationDatabase, this.binding);
        const checkpoint = destinationDatabase.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>;
        if (checkpoint[0]?.busy !== 0 || checkpoint[0].log !== checkpoint[0].checkpointed) {
          throw new Error('Packed CAS snapshot checkpoint did not finish.');
        }
      } finally { destinationDatabase.close(); }
      // backup() has closed its destination connection. Only this newly reserved copy is opened
      // for fsync, never a live source database/WAL/SHM descriptor in the process.
      // Windows FlushFileBuffers requires a writable handle.
      const copy = fs.openSync(target, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
      try { fs.fsyncSync(copy); } finally { fs.closeSync(copy); }
      syncDirectoryDurablySync(path.dirname(target));
      return true;
    } catch (error) {
      // The Backup API has settled and owns no destination handle here.
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSyncBestEffort(`${target}${suffix}`);
      try { syncDirectoryDurablySync(path.dirname(target)); } catch { /* Best-effort sync after cleanup. */ }
      throw error;
    }
  }

  public close(): void {
    if (this.closed) return;
    // Leave the owner fenced and retryable if SQLite refuses to close an outstanding handle.
    this.database?.close();
    this.database = undefined;
    this.readBodyStatement = undefined;
    this.inspectByteLengthStatement = undefined;
    this.existsBodyStatement = undefined;
    this.insertBodyStatement = undefined;
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Packed CAS owner is closed.');
  }

  private assertFileIdentity(): void {
    const root = statOrUndefined(this.binding.paths.casRootPath, false);
    if (this.rootIdentity && (!root?.isDirectory() || !sameFile(root, this.rootIdentity))) {
      throw corrupt('Packed CAS root changed while its owner was open.');
    }
    if (!root?.isDirectory()) throw corrupt('Packed CAS root is missing or is not a directory.');
    const current = statOrUndefined(this.databasePath, true);
    if (!current?.isFile() || (this.identity && !sameFile(current, this.identity))) {
      throw corrupt('Packed CAS database changed while its owner was open.');
    }
    this.lastObservedWal = this.assertCompanionFiles();
  }

  private assertCompanionFiles(): fs.BigIntStats | undefined {
    let wal: fs.BigIntStats | undefined;
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const info = statOrUndefined(`${this.databasePath}${suffix}`, true);
      if (info && !info.isFile()) throw corrupt('Packed CAS companion must be a regular file.');
      if (suffix === '-wal') wal = info;
    }
    return wal;
  }

  private openExisting(verifyCompanionsWhenAbsent = false): Database.Database | undefined {
    this.assertOpen();
    if (this.database) {
      this.assertFileIdentity();
      return this.database;
    }
    let info = statOrUndefined(this.databasePath, true);
    if (!info) {
      if (!verifyCompanionsWhenAbsent && this.verifiedAbsentOnOpen) return undefined;
      const companion = ['-wal', '-shm', '-journal'].some(suffix => statOrUndefined(`${this.databasePath}${suffix}`, true));
      if (!companion) {
        this.verifiedAbsentOnOpen = true;
        return undefined;
      }
      // A competing creator publishes the initialized main before opening its WAL. Recheck the
      // main after observing a companion so that legitimate first-publication race is admitted.
      info = statOrUndefined(this.databasePath, true);
      if (!info) throw corrupt('Packed CAS companion exists without its database.');
    }
    this.verifiedAbsentOnOpen = false;
    if (!info.isFile()) throw corrupt('Packed CAS database must be a regular file.');
    this.assertCompanionFiles();
    const root = fs.statSync(this.binding.paths.casRootPath, { bigint: true });
    if (!root.isDirectory()) throw corrupt('Packed CAS root must be a directory.');
    const database = new Database(toSqliteFilePath(this.databasePath), {
      readonly: this.readOnly, fileMustExist: true, timeout: this.busyTimeoutMs
    });
    try {
      configure(database, this.readOnly, false, this.busyTimeoutMs);
      assertSchemaAndBinding(database, this.binding);
      this.identity = info;
      this.rootIdentity = root;
      this.assertFileIdentity();
      this.database = database;
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private createAndOpen(): Database.Database {
    const root = this.binding.paths.casRootPath;
    try { fs.mkdirSync(root); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!fs.statSync(root).isDirectory()) throw corrupt('Packed CAS root is not a directory.');
    }
    syncDirectoryDurablySync(root);
    syncDirectoryDurablySync(path.dirname(root));
    const temporary = path.join(root, `limcode.cas-small.${process.pid}.${randomUUID()}.sqlite`);
    let staging: Database.Database | undefined;
    try {
      staging = new Database(toSqliteFilePath(temporary), { timeout: WRITER_BUSY_TIMEOUT_MS });
      configure(staging, false, true, WRITER_BUSY_TIMEOUT_MS);
      const initialize = staging.transaction(() => {
        staging!.exec(`${METADATA_SQL}; ${BODY_SQL}; ${INDEX_SQL};`);
        staging!.prepare('INSERT INTO cas_metadata (singleton, data_set_id, root_instance_id, root_generation) VALUES (1, ?, ?, ?)')
          .run(this.binding.dataSetId, this.binding.rootInstanceId, this.binding.rootGeneration);
      });
      initialize.immediate();
      assertSchemaAndBinding(staging, this.binding);
      const checkpoint = staging.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>;
      if (checkpoint[0]?.busy !== 0 || checkpoint[0].log !== checkpoint[0].checkpointed) throw new Error('Packed CAS initialization checkpoint did not finish.');
      staging.close();
      staging = undefined;
      // Only the closed, checkpointed file is published. Competing creators never see an empty
      // or partly initialized store, and an existing unknown/corrupt store is never replaced.
      try { fs.linkSync(temporary, this.databasePath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      syncDirectoryDurablySync(root);
    } finally {
      try { staging?.close(); } catch { /* Best-effort staging handle close. */ }
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSyncBestEffort(`${temporary}${suffix}`);
      try { syncDirectoryDurablySync(root); } catch { /* Best-effort directory sync after cleanup. */ }
    }
    const database = this.openExisting();
    if (!database) throw corrupt('Packed CAS database disappeared during publication.');
    return database;
  }

  private assertWalBudget(database: Database.Database): void {
    const wal = this.lastObservedWal;
    if (!wal || wal.size < BigInt(WAL_PUBLICATION_PAUSE_BYTES)) return;
    const checkpoint = database.pragma('wal_checkpoint(PASSIVE)') as Array<{ busy: number; log: number; checkpointed: number }>;
    if (checkpoint[0]?.busy !== 0 || checkpoint[0].log !== checkpoint[0].checkpointed) {
      // Autocheckpoint is not a size cap. Stop append growth while another reader pins WAL frames.
      // The threshold may be exceeded by one bounded caller batch; no exact byte cap is claimed.
      throw Object.assign(new Error('Packed CAS WAL is pinned by a reader; retry the same publication after it closes.'), { code: 'SQLITE_BUSY' });
    }
  }
}

function configure(database: Database.Database, readOnly: boolean, creating = false, busyTimeoutMs = WRITER_BUSY_TIMEOUT_MS): void {
  database.pragma(`busy_timeout = ${busyTimeoutMs}`);
  database.pragma('cache_size = -2048');
  database.pragma('mmap_size = 0');
  if (creating) database.pragma('journal_mode = WAL');
  if (database.pragma('journal_mode', { simple: true }) !== 'wal') throw corrupt('Packed CAS database is not in WAL mode.');
  if (readOnly) database.pragma('query_only = ON');
  else {
    database.pragma('synchronous = FULL');
    if (database.pragma('synchronous', { simple: true }) !== 2) throw new Error('Packed CAS requires synchronous=FULL.');
    database.pragma('wal_autocheckpoint = 1000');
    database.pragma('journal_size_limit = 8388608');
  }
}

function assertSchema(database: Database.Database): void {
  const schema = database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .raw().all() as unknown[][];
  if (JSON.stringify(schema) !== JSON.stringify(EXPECTED_SCHEMA)) throw corrupt('Packed CAS schema does not match its exact physical contract.');
}

function assertSchemaAndBinding(database: Database.Database, binding: HistoricalRootBinding): void {
  assertSchema(database);
  assertBinding(database, binding);
}

function readBindingIdentity(database: Database.Database): PackedCasIdentity {
  const rows = database.prepare('SELECT singleton, data_set_id, root_instance_id, root_generation FROM cas_metadata LIMIT 2').all() as Array<Record<string, unknown>>;
  const row = rows[0];
  if (rows.length !== 1 || row.singleton !== 1 || typeof row.data_set_id !== 'string' || !row.data_set_id
    || typeof row.root_instance_id !== 'string' || !row.root_instance_id
    || typeof row.root_generation !== 'number' || !Number.isSafeInteger(row.root_generation) || row.root_generation <= 0) {
    throw corrupt('Packed CAS metadata does not contain one valid root identity.');
  }
  return { dataSetId: row.data_set_id, rootInstanceId: row.root_instance_id, rootGeneration: row.root_generation };
}

function identityMatches(identity: PackedCasIdentity, binding: HistoricalRootBinding): boolean {
  return identity.dataSetId === binding.dataSetId && identity.rootInstanceId === binding.rootInstanceId
    && identity.rootGeneration === binding.rootGeneration;
}

function assertBinding(database: Database.Database, binding: HistoricalRootBinding): void {
  if (!identityMatches(readBindingIdentity(database), binding)) {
    throw corrupt('Packed CAS identity does not match the authoritative RootBinding.');
  }
}

/** Returns only the exact physical store identity; callers retain the authoritative binding check. */
export function inspectPackedCasIdentity(binding: HistoricalRootBinding): PackedCasIdentity | undefined {
  return withBusyRetry(() => withMaintenanceDatabase(binding, true, database => readBindingIdentity(database)), WRITER_BUSY_BUDGET);
}

/** The caller owns the offline root and an authenticated epoch-6 to epoch-7 journal. */
export function migratePackedCasEpochIdentity(previous: HistoricalRootBinding, next: RootBinding, allowPrevious: boolean): void {
  if (previous.runtimeKernelEpoch !== 6 || next.runtimeKernelEpoch !== RUNTIME_KERNEL_EPOCH
    || previous.dataSetId !== next.dataSetId || previous.rootInstanceId !== next.rootInstanceId
    || next.rootGeneration !== previous.rootGeneration + 1 || next.pointerRevision !== previous.pointerRevision + 1
    || Object.keys(previous.paths).some(key => previous.paths[key as keyof typeof previous.paths] !== next.paths[key as keyof typeof next.paths])) {
    throw corrupt('Packed CAS identity migration requires the exact published epoch-6 to epoch-7 binding chain.');
  }
  withBusyRetry(() => withMaintenanceDatabase(next, false, database => {
    const migrate = database.transaction(() => {
      const identity = readBindingIdentity(database);
      if (identityMatches(identity, next)) return;
      if (!allowPrevious || !identityMatches(identity, previous)) {
        throw corrupt('Packed CAS identity matches neither authorized side of its epoch migration.');
      }
      const updated = database.prepare(`UPDATE cas_metadata SET root_generation = ?
        WHERE singleton = 1 AND data_set_id = ? AND root_instance_id = ? AND root_generation = ?`)
        .run(next.rootGeneration, previous.dataSetId, previous.rootInstanceId, previous.rootGeneration);
      if (updated.changes !== 1) throw corrupt('Packed CAS identity migration compare-and-swap failed.');
      assertBinding(database, next);
    });
    migrate.immediate();
    const checkpoint = database.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>;
    if (checkpoint.length !== 1 || checkpoint[0].busy !== 0 || checkpoint[0].log !== checkpoint[0].checkpointed) {
      throw new Error('Packed CAS identity migration checkpoint did not finish.');
    }
  }, true), WRITER_BUSY_BUDGET);
}

/** Metadata-only maintenance: exact schema and physical root/file fences, without reading cas_body. */
function withMaintenanceDatabase<T>(binding: HistoricalRootBinding, readOnly: boolean, run: (database: Database.Database) => T, durable = false): T | undefined {
  if (isMainThread) throw new Error('Packed CAS SQLite connections belong to worker threads.');
  if (binding.runtimeKernelEpoch !== 6 && binding.runtimeKernelEpoch !== RUNTIME_KERNEL_EPOCH) {
    throw corrupt('Packed CAS maintenance requires the published epoch-6 or current epoch admission.');
  }
  const file = path.join(binding.paths.casRootPath, PACKED_CAS_FILE);
  let identity = statOrUndefined(file, true);
  const assertCompanions = (): void => {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const info = statOrUndefined(`${file}${suffix}`, true);
      if (info && !info.isFile()) throw corrupt('Packed CAS companion must be a regular file.');
    }
  };
  if (!identity) {
    const companion = ['-wal', '-shm', '-journal'].some(suffix => statOrUndefined(`${file}${suffix}`, true));
    if (!companion) return undefined;
    identity = statOrUndefined(file, true);
    if (!identity) throw corrupt('Packed CAS companion exists without its database.');
  }
  if (!identity.isFile()) throw corrupt('Packed CAS database must be a regular file.');
  assertCompanions();
  const root = fs.statSync(binding.paths.casRootPath, { bigint: true });
  if (!root.isDirectory()) throw corrupt('Packed CAS root must be a directory.');
  const assertFiles = (): void => {
    const currentRoot = statOrUndefined(binding.paths.casRootPath, false);
    const current = statOrUndefined(file, true);
    if (!currentRoot?.isDirectory() || !sameFile(currentRoot, root)
      || !current?.isFile() || !sameFile(current, identity!)) throw corrupt('Packed CAS root or database changed during maintenance.');
    assertCompanions();
  };
  const database = new Database(toSqliteFilePath(file), { readonly: readOnly, fileMustExist: true, timeout: WRITER_BUSY_TIMEOUT_MS });
  let result: T;
  try {
    configure(database, readOnly, false, WRITER_BUSY_TIMEOUT_MS);
    assertSchema(database);
    assertFiles();
    result = run(database);
    assertFiles();
  } finally { database.close(); }
  if (durable) {
    // The offline owner waits for SQLite close before opening its durability descriptor.
    assertFiles();
    const descriptor = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!sameFile(fs.fstatSync(descriptor, { bigint: true }), identity)) throw corrupt('Packed CAS database changed before durable sync.');
      fs.fsyncSync(descriptor);
      assertFiles();
    } finally { fs.closeSync(descriptor); }
    syncDirectoryDurablySync(binding.paths.casRootPath);
  }
  return result;
}

function isSqliteBusyOrLocked(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SQLITE_BUSY_OR_LOCKED_RE.test(code);
}

function withBusyRetry<T>(operation: () => T, budget: BusyRetryBudget = WRITER_BUSY_BUDGET): T {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    try { return operation(); } catch (error) {
      const delayMs = budget.delaysMs[attempt];
      const elapsedMs = Date.now() - startedAt;
      if (
        !isSqliteBusyOrLocked(error)
        || delayMs === undefined
        || elapsedMs + delayMs + budget.busyTimeoutMs > budget.maxElapsedMs
      ) {
        throw error;
      }
      Atomics.wait(busyWait, 0, 0, delayMs);
    }
  }
}

function existingLooseMatches(root: string, object: CasObjectIdentity, expected: Buffer): boolean {
  const file = looseCasObjectLocation(root, object).absolutePath;
  const existing = statOrUndefined(file, false);
  if (!existing) return false;
  if (!existing.isFile() || existing.size !== object.byte_length) throw corrupt('Existing loose CAS object has the wrong length.');
  // Portable realpath preserves supported virtual-disk roots and local symbolic CAS paths.
  const canonical = fs.realpathSync(file);
  const info = fs.lstatSync(canonical, { bigint: true });
  if (!info.isFile() || info.size !== object.byte_length) throw corrupt('Existing loose CAS object has the wrong length.');
  const pathnameIdentity = fileStateIdentity(info);
  const descriptor = fs.openSync(canonical, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!fileDescriptorMatchesPathState(info, opened) || fs.realpathSync(file) !== canonical) {
      throw corrupt('Existing loose CAS object changed during publication.');
    }
    const descriptorIdentity = fileStateIdentity(opened);
    const bytes = Buffer.alloc(expected.length + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(descriptor, bytes, read, bytes.length - read, read);
      if (count === 0) break;
      read += count;
    }
    if (read !== expected.length || !bytes.subarray(0, read).equals(expected)) throw corrupt('Existing loose CAS object does not match its published bytes.');
    const afterRead = fs.fstatSync(descriptor, { bigint: true });
    const current = statOrUndefined(canonical, true);
    if (!afterRead.isFile() || fileStateIdentity(afterRead) !== descriptorIdentity
      || !current?.isFile() || fileStateIdentity(current) !== pathnameIdentity
      || fs.realpathSync(file) !== canonical) {
      throw corrupt('Existing loose CAS object changed during publication.');
    }
    return true;
  } finally { fs.closeSync(descriptor); }
}

/** A competing merge may have linked the body before syncing its new ancestor directories. */
function syncReusedLooseDirectories(root: string, objects: readonly CasObjectIdentity[]): void {
  if (!objects.length) return;
  const prefixes = new Set(objects.map(object => path.dirname(looseCasObjectLocation(root, object).absolutePath)));
  for (const prefix of prefixes) syncDirectoryDurablySync(prefix);
  syncDirectoryDurablySync(path.join(root, 'sha256'));
  syncDirectoryDurablySync(root);
}

function statOrUndefined(file: string, noFollow: boolean): fs.BigIntStats | undefined {
  for (let attempt = 0; ; attempt += 1) {
    try { return noFollow ? fs.lstatSync(file, { bigint: true }) : fs.statSync(file, { bigint: true }); }
    catch (error) {
      const code = String((error as NodeJS.ErrnoException | null)?.code ?? '');
      if (code === 'ENOENT') return undefined;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < TRANSIENT_FS_DELAYS_MS.length) {
        Atomics.wait(busyWait, 0, 0, TRANSIENT_FS_DELAYS_MS[attempt]!);
        continue;
      }
      throw error;
    }
  }
}

function rmSyncBestEffort(target: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(target, { force: true });
      return;
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException | null)?.code ?? '');
      if (!TRANSIENT_FS_ERROR_CODES.has(code) || attempt >= TRANSIENT_FS_DELAYS_MS.length) {
        return;
      }
      Atomics.wait(busyWait, 0, 0, TRANSIENT_FS_DELAYS_MS[attempt]!);
    }
  }
}

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function corrupt(message: string): Error {
  return Object.assign(new Error(message), { code: 'packed-cas-corrupt' });
}
