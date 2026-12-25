import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import * as vscode from 'vscode';
import { RECORDS_DIR, STORAGE_VERSION } from './constants';
import { SettingsRevisionConflictError } from '../settingsRevisionConflict';
import { readJson, readJsonStrict, writeJson } from './json';
import { sortableName } from './naming';
import { createMissingStorageRevision, createStorageRevision, sameStorageContent } from './storageRevision';
import {
  comparableFilesystemPath,
  isRetryableWindowsLockGenerationRenameError,
  isRetryableWindowsLockPublicationRenameError,
  sameComparablePath
} from './lockRenameErrors';
import { isNodeFsStorageUri, nodeFsStoragePath } from './localStorageUri';
import { recordStorageFileRemoval } from './storageFilePublications';
import {
  inspectRecordedProcess,
  ownProcessStartIdentityAsync
} from '../../reliableKernel/runtimeClaimPrimitives';

interface RecordsIndexFile {
  schemaVersion: typeof STORAGE_VERSION;
  savedAt: string;
  records: RecordIndexRecord[];
}

interface RecordIndexRecord {
  id: string;
  file: string;
  updatedAt: string;
}

export interface RecordStoreDiagnosticsResult<TRecord> {
  records: TRecord[];
  indexCount: number;
  recordFileCount: number;
  indexedIds: string[];
  orphanIds: string[];
}

type RecordFile<TKey extends string, TRecord> = {
  schemaVersion: typeof STORAGE_VERSION;
  savedAt: string;
} & Record<TKey, TRecord>;

export interface SaveRecordStoreOptions {
  pruneMissing?: boolean;
  /** Force directory enumeration for orphan cleanup even on pure updates of existing ids. */
  forcePrune?: boolean;
}

export interface LoadRecordStoreSnapshotOptions {
  /** Defaults to true. Internal read-only callers that do not check revision may pass false to skip SHA256. */
  computeRevision?: boolean;
}

export interface RecordStoreSnapshot<TRecord> {
  records: TRecord[];
  revision: string;
}

interface LoadedRecordStore<TRecord> {
  index: RecordsIndexFile;
  records: TRecord[];
  revision?: string;
}

interface IndexStatStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface CachedRecordEntry {
  file: string;
  updatedAt: string;
  record: { id: string };
}

interface CachedRecordStore {
  recordKey: string;
  indexStat: IndexStatStamp;
  index: RecordsIndexFile;
  entriesById: Map<string, CachedRecordEntry>;
  complete: boolean;
  revision?: string;
}

export interface RecordStoreCommitResult<TRecord> extends RecordStoreSnapshot<TRecord> {
  previousRecords: TRecord[];
}

export interface CommitRecordStoreSnapshotOptions extends SaveRecordStoreOptions {
  expectedRevision: string;
  section: string;
  /**
   * The records a read writes as defaults once the settings directory exists: a missing store and
   * one holding exactly them are the same state, so a save expecting the missing store is accepted.
   */
  isDefaultRecords?: (records: readonly unknown[]) => boolean;
}

export interface UpsertRecordOptions {
  /** 记录的显示名称，用于生成可读文件名。 */
  labelForRecord: (record: { id: string }) => string;
  /** 保存时预期当前 revision；若不匹配则拒绝写入。 */
  expectedRevision: string;
  /** 冲突时报错用的 section 名称。 */
  section: string;
}

const LOAD_RECORD_BATCH_SIZE = 32;
const WRITE_RECORD_BATCH_SIZE = 16;
const RECORD_STORE_CACHE_MAX_STORES = 64;
// A full-store generation save can legitimately exceed a couple of seconds on remote or busy
// filesystems. Keep the wait bounded for UI feedback, but do not misclassify an ordinary live
// writer as a failed configuration mutation merely because its atomic save is still in flight.
const RECORD_STORE_LOCK_WAIT_MS = 30_000;
const RECORD_STORE_LOCK_INVALID_WAIT_MS = 100;
const RECORD_STORE_LOCK_OWNER_FILE = 'owner.json';
const RECORD_STORE_LOCK_FS_ATTEMPTS = 100;
const RECORD_STORE_LOCK_FS_DELAY_MS = 10;
const RECORD_STORE_ALIVE_REVERIFY_MS = 10_000;
const RECORD_STORE_PENDING_RELEASE_INITIAL_RETRY_MS = 1_000;
const RECORD_STORE_PENDING_RELEASE_MAX_RETRY_MS = 30_000;
const RECORD_STORE_PENDING_RELEASE_MAX_ATTEMPTS = 12;
const RECORD_STORE_PENDING_RELEASE_MAX_AGE_MS = 5 * 60_000;
const RECORD_STORE_LOCK_HANDOFF_REREAD_LIMIT = 4;
const RECORD_STORE_QUARANTINE_SEQUENTIAL_LIMIT = 16;
const RECORD_STORE_QUARANTINE_RANDOM_RETRIES = 4;
const RETRYABLE_RECORD_STORE_PENDING_RELEASE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EMFILE', 'ENFILE']);
const recordStoreMutationQueues = new Map<string, Promise<void>>();

interface PendingRecordStoreRelease {
  readonly lockPath: string;
  readonly pathKey: string;
  readonly expected: RecordStoreLockMetadata;
  attempts: number;
  nextRetryAt: number;
  readonly createdAt: number;
}

interface InFlightRecordStoreRelease {
  readonly ownerToken: string;
  readonly promise: Promise<void>;
}

// Only actions that have settled can enter this map. The next queued operation or bounded
// background timer may finish releasing that exact owner through the single-flight in-flight
// release map; a live PID or an old timestamp alone never grants this right.
const recordStorePendingReleases = new Map<string, PendingRecordStoreRelease>();
const recordStoreInFlightReleases = new Map<string, InFlightRecordStoreRelease>();
let recordStorePendingReleaseTimer: ReturnType<typeof setTimeout> | undefined;
let recordStorePendingReleaseTimerDueAt = Number.POSITIVE_INFINITY;
/** Stat-validated (dev/ino/size/mtimeNs/ctimeNs) store cache; zero TTL, always cross-Host fresh. */
const recordStoreCache = new Map<string, CachedRecordStore>();

interface RecordStoreLockMetadata {
  ownerToken: string;
  pid: number;
  processStartIdentity?: string;
  createdAt: number;
  indexPath: string;
}

export async function loadRecordStore<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey
): Promise<TRecord[] | undefined> {
  try {
    const loaded = await loadRecordStoreCached<TRecord, TKey>(root, indexUri, recordKey, false, false, false);
    return loaded?.records;
  } catch (error) {
    if (!isRecordStoreLockFallbackError(error)) throw error;
    invalidateRecordStoreCache(indexUri);
    if (isNodeFsStorageUri(indexUri) && !await directoryExists(path.dirname(nodeFsStoragePath(indexUri)))) return undefined;
    const loaded = await withRecordStoreMutationLock(
      indexUri,
      () => loadRecordStoreCached<TRecord, TKey>(root, indexUri, recordKey, false, false, true)
    );
    return loaded?.records;
  }
}

export async function loadRecordStoreWithDiagnostics<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey
): Promise<RecordStoreDiagnosticsResult<TRecord>> {
  const index = await loadRecordsIndex(indexUri, false);
  const indexRecords = index?.records ?? [];
  const indexedIds = indexRecords.map((record) => record.id);
  const indexedFiles = new Set(indexRecords.map((record) => record.file));
  const indexed = await loadRecordFilesInBatches<TRecord, TKey>(root, indexRecords, recordKey);
  const records: TRecord[] = [];
  const seenIds = new Set<string>();
  for (const record of indexed) {
    if (!record || seenIds.has(record.id)) continue;
    records.push(record);
    seenIds.add(record.id);
  }

  const recordFiles = await listRecordFiles(root);
  const orphanIds: string[] = [];
  for (const file of recordFiles) {
    if (indexedFiles.has(file)) continue;
    const loaded = await loadRecordFile<TRecord, TKey>(root, file, recordKey);
    if (!loaded || seenIds.has(loaded.id)) continue;
    records.push(loaded);
    seenIds.add(loaded.id);
    orphanIds.push(loaded.id);
  }

  return {
    records,
    indexCount: indexRecords.length,
    recordFileCount: recordFiles.length,
    indexedIds,
    orphanIds
  };
}

export async function loadRecordStoreByIds<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  ids: Iterable<string>
): Promise<TRecord[]> {
  const wanted = new Set(ids);
  if (wanted.size === 0) return [];
  return loadRecordStoreMatchingIndexIds<TRecord, TKey>(root, indexUri, recordKey, (id) => wanted.has(id));
}

/** Reads only records whose index id matches `predicate`, using the stat-validated index/record cache. */
export async function loadRecordStoreMatchingIndexIds<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  predicate: (id: string) => boolean
): Promise<TRecord[]> {
  try {
    return await loadRecordStoreSubsetCached<TRecord, TKey>(root, indexUri, recordKey, predicate, false);
  } catch (error) {
    if (!isRecordStoreLockFallbackError(error)) throw error;
    invalidateRecordStoreCache(indexUri);
    if (isNodeFsStorageUri(indexUri) && !await directoryExists(path.dirname(nodeFsStoragePath(indexUri)))) return [];
    return withRecordStoreMutationLock(
      indexUri,
      () => loadRecordStoreSubsetCached<TRecord, TKey>(root, indexUri, recordKey, predicate, true)
    );
  }
}


export async function withRecordStoreTransaction<T>(lockUri: vscode.Uri, action: () => Promise<T>): Promise<T> {
  return withRecordStoreMutationLock(lockUri, action);
}

/** True when a mutation queue or cross-process lock directory is currently active for `lockUri`. */
export async function isRecordStoreLockHeld(lockUri: vscode.Uri): Promise<boolean> {
  if (recordStoreMutationQueues.has(recordStoreMutationQueueKey(lockUri))) return true;
  if (!isNodeFsStorageUri(lockUri)) return false;
  return recordStoreLockExists(`${nodeFsStoragePath(lockUri)}.lock`);
}

/** Returns the current file-stat identity of `indexUri`, or undefined if missing/non-local. */
export async function statRecordStoreIndex(indexUri: vscode.Uri): Promise<IndexStatStamp | undefined> {
  const key = cacheKeyForIndexUri(indexUri);
  return key ? statFileStamp(key) : undefined;
}

export function sameRecordStoreIndexStat(
  left: IndexStatStamp | undefined,
  right: IndexStatStamp | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameIndexStat(left, right);
}

/**
 * 读取完整记录集合及其内容指纹。
 * 热命中直接通过 index.json 的 stat 指纹无锁返回；冷读或增量补读在确认无活跃写锁且读前后
 * index.json stat 未变化时无锁完成，遇到并发写锁、stat 翻转、索引修复或并发 prune 竞态时回退到资源锁重试一次。
 */
export async function loadRecordStoreSnapshot<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  options: LoadRecordStoreSnapshotOptions = {}
): Promise<RecordStoreSnapshot<TRecord> | undefined> {
  const computeRevision = options.computeRevision !== false;
  try {
    return await loadRecordStoreSnapshotUnlocked<TRecord, TKey>(root, indexUri, recordKey, computeRevision, false);
  } catch (error) {
    if (!isRecordStoreLockFallbackError(error)) throw error;
    invalidateRecordStoreCache(indexUri);
    // A store that does not exist reads as missing without taking its lock: the lock would create
    // the store's directory, and a read must never create directories.
    if (isNodeFsStorageUri(indexUri) && !await directoryExists(path.dirname(nodeFsStoragePath(indexUri)))) return undefined;
    return withRecordStoreMutationLock(
      indexUri,
      () => loadRecordStoreSnapshotUnlocked<TRecord, TKey>(root, indexUri, recordKey, computeRevision, true)
    );
  }
}

export function missingRecordStoreRevision(indexUri: vscode.Uri): string {
  return createMissingStorageRevision(`record-store:${indexUri.toString()}`);
}

/**
 * 在同一把锁内完成“读取当前版本、拒绝旧版本、发布新索引”，避免多窗口静默覆盖。
 */
export async function commitRecordStoreSnapshot<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  records: TRecord[],
  recordKey: TKey,
  labelForRecord: (record: TRecord) => string,
  options: CommitRecordStoreSnapshotOptions
): Promise<RecordStoreCommitResult<TRecord>> {
  return withRecordStoreMutationLock(indexUri, async () => {
    const current = await loadRecordStoreUnlocked<TRecord, TKey>(root, indexUri, recordKey, true);
    const actualRevision = current ? (current.revision ?? createStorageRevision(current.records)) : missingRecordStoreRevision(indexUri);
    const defaultsForMissing = actualRevision !== options.expectedRevision && !!current
      && options.isDefaultRecords?.(current.records) === true
      && options.expectedRevision === missingRecordStoreRevision(indexUri);
    if (actualRevision !== options.expectedRevision && !defaultsForMissing) {
      throw new SettingsRevisionConflictError(options.section, options.expectedRevision, actualRevision);
    }

    const changed = await saveRecordStoreUnlocked(root, indexUri, records, recordKey, labelForRecord, options, current ?? null);
    const revision = current && !changed ? actualRevision : createStorageRevision(records);
    cacheRevisionIfIndexUnchanged(indexUri, recordKey, revision);
    return {
      records: cloneRecords(records),
      revision,
      previousRecords: current?.records ?? []
    };
  });
}

/**
 * 增量更新单条记录：只写变更的 record 文件，更新 index 中的 updatedAt，递增 revision。
 *
 * 使用场景：用户在设置页修改单个 model-profile，不需要全量重写 847 条记录。
 */
export async function upsertRecord<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  record: TRecord,
  recordKey: TKey,
  options: UpsertRecordOptions
): Promise<RecordStoreSnapshot<TRecord>> {
  return withRecordStoreMutationLock(indexUri, async () => {
    const current = await loadRecordStoreUnlocked<TRecord, TKey>(root, indexUri, recordKey, true);
    const actualRevision = current ? (current.revision ?? createStorageRevision(current.records)) : missingRecordStoreRevision(indexUri);
    if (actualRevision !== options.expectedRevision) {
      throw new SettingsRevisionConflictError(options.section, options.expectedRevision, actualRevision);
    }

    const savedAt = new Date().toISOString();
    const previousIndex = current?.index;
    const previousRecords = previousIndex?.records ?? [];
    const previousById = new Map(previousRecords.map((r) => [r.id, r]));

    // 只写这一条记录的文件
    const file = previousById.get(record.id)?.file ??
      `${RECORDS_DIR}/${sortableName(record.id, options.labelForRecord(record))}.json`;

    try {
      const recordsRoot = vscode.Uri.joinPath(root, RECORDS_DIR);
      await vscode.workspace.fs.createDirectory(recordsRoot);
      await writeJson(vscode.Uri.joinPath(root, ...file.split('/')), {
        schemaVersion: STORAGE_VERSION,
        savedAt,
        [recordKey]: record
      } as RecordFile<TKey, TRecord>);

      // 更新 index：替换或新增该记录的 updatedAt
      const nextIndexRecords = previousRecords
        .filter((r) => r.id !== record.id)
        .concat([{ id: record.id, file, updatedAt: savedAt }]);
      const nextIndex: RecordsIndexFile = {
        schemaVersion: STORAGE_VERSION,
        savedAt,
        records: nextIndexRecords
      };

      await writeJson(indexUri, nextIndex);

      const nextRecords = [...(current?.records ?? []).filter((r) => r.id !== record.id), record];
      const revision = createStorageRevision(nextRecords);
      await updateRecordStoreCacheAfterWrite(indexUri, recordKey, nextIndex, nextRecords, revision);
      return {
        records: cloneRecords(nextRecords),
        revision
      };
    } catch (error) {
      invalidateRecordStoreCache(indexUri);
      throw error;
    }
  });
}

async function loadRecordStoreSnapshotUnlocked<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  computeRevision = true,
  locked = true
): Promise<RecordStoreSnapshot<TRecord> | undefined> {
  const loaded = await loadRecordStoreUnlocked<TRecord, TKey>(root, indexUri, recordKey, computeRevision, locked);
  if (!loaded) return undefined;
  return {
    records: loaded.records,
    revision: computeRevision ? (loaded.revision ?? createStorageRevision(loaded.records)) : ''
  };
}

async function loadRecordStoreUnlocked<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  computeRevision = false,
  locked = true
): Promise<LoadedRecordStore<TRecord> | undefined> {
  return loadRecordStoreCached<TRecord, TKey>(root, indexUri, recordKey, true, computeRevision, locked);
}

export async function saveRecordStore<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  records: TRecord[],
  recordKey: TKey,
  labelForRecord: (record: TRecord) => string = (record) => record.id,
  options: SaveRecordStoreOptions = {}
): Promise<void> {
  return withRecordStoreMutationLock(indexUri, async () => {
    await saveRecordStoreUnlocked(root, indexUri, records, recordKey, labelForRecord, options);
  });
}

async function saveRecordStoreUnlocked<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  records: TRecord[],
  recordKey: TKey,
  labelForRecord: (record: TRecord) => string,
  options: SaveRecordStoreOptions,
  current?: LoadedRecordStore<TRecord> | null
): Promise<boolean> {
  const savedAt = new Date().toISOString();
  const recordsRoot = vscode.Uri.joinPath(root, RECORDS_DIR);
  // Compare stored content, not just ids or timestamps. Existing callers may submit a full
  // catalog; unchanged files and index entries must not generate writes or watcher events.
  // Missing/invalid files still get rebuilt by this explicit full-catalog save.
  let cachedCurrent: CachedRecordStore | undefined;
  if (current === undefined) {
    cachedCurrent = await loadFreshCompleteCache(indexUri, recordKey);
  }
  const previousIndex = current !== undefined
    ? current?.index
    : cachedCurrent
      ? cachedCurrent.index
      : await loadRecordsIndex(indexUri, false);
  const previousRecords = previousIndex?.records ?? [];
  const previousById = new Map(previousRecords.map((record) => [record.id, record]));
  const unchanged = new Set<string>();
  if (current !== undefined) {
    const storedById = new Map(current?.records.map(record => [record.id, record]));
    for (let offset = 0; offset < records.length; offset += LOAD_RECORD_BATCH_SIZE) {
      for (const record of records.slice(offset, offset + LOAD_RECORD_BATCH_SIZE)) {
        const stored = storedById.get(record.id);
        if (stored && sameStorageContent(stored, record)) unchanged.add(record.id);
      }
      if (offset + LOAD_RECORD_BATCH_SIZE < records.length) await yieldToExtensionHost();
    }
  } else if (cachedCurrent) {
    for (let offset = 0; offset < records.length; offset += LOAD_RECORD_BATCH_SIZE) {
      for (const record of records.slice(offset, offset + LOAD_RECORD_BATCH_SIZE)) {
        const stored = cachedCurrent.entriesById.get(record.id)?.record;
        if (stored && sameStorageContent(stored, record)) unchanged.add(record.id);
      }
      if (offset + LOAD_RECORD_BATCH_SIZE < records.length) await yieldToExtensionHost();
    }
  } else {
    const cacheKey = cacheKeyForIndexUri(indexUri);
    const staleCache = cacheKey ? recordStoreCache.get(cacheKey) : undefined;
    const reusableEntries = staleCache?.recordKey === recordKey ? staleCache.entriesById : undefined;
    for (let offset = 0; offset < records.length; offset += LOAD_RECORD_BATCH_SIZE) {
      await Promise.all(records.slice(offset, offset + LOAD_RECORD_BATCH_SIZE).map(async record => {
        const previous = previousById.get(record.id);
        if (!previous) return;
        const cachedEntry = reusableEntries?.get(record.id);
        if (
          cachedEntry
          && previousIndex
          && staleCache
          && cachedEntry.file === previous.file
          && cachedEntry.updatedAt === previous.updatedAt
          && previous.updatedAt !== previousIndex.savedAt
          && cachedEntry.updatedAt !== staleCache.index.savedAt
        ) {
          if (sameStorageContent(cachedEntry.record, record)) unchanged.add(record.id);
          return;
        }
        const stored = await readJsonStrict<RecordFile<TKey, TRecord>>(vscode.Uri.joinPath(root, ...previous.file.split('/')));
        if (stored.status === 'ioError') throw stored.error;
        if (stored.status === 'ok' && stored.value?.schemaVersion === STORAGE_VERSION && stored.value?.[recordKey]
          && sameStorageContent(stored.value[recordKey], record)) unchanged.add(record.id);
      }));
    }
  }

  try {
    if (!previousIndex || unchanged.size < records.length) {
      await vscode.workspace.fs.createDirectory(recordsRoot);
    }
    const nextIndexRecords: RecordIndexRecord[] = [];
    const writes: Array<{ file: string; record: TRecord }> = [];
    for (const record of records) {
      if (unchanged.has(record.id)) {
        nextIndexRecords.push(previousById.get(record.id)!);
        continue;
      }
      const file = previousById.get(record.id)?.file ?? `${RECORDS_DIR}/${sortableName(record.id, labelForRecord(record))}.json`;
      writes.push({ file, record });
      nextIndexRecords.push({ id: record.id, file, updatedAt: savedAt });
    }

    let writeBatch: Array<{ file: string; record: TRecord }> = [];
    let writeBatchFiles = new Set<string>();
    const flushWriteBatch = async (): Promise<void> => {
      if (writeBatch.length === 0) return;
      const batch = writeBatch;
      writeBatch = [];
      writeBatchFiles = new Set<string>();
      await Promise.all(batch.map(({ file, record }) =>
        writeJson(vscode.Uri.joinPath(root, ...file.split('/')), {
          schemaVersion: STORAGE_VERSION,
          savedAt,
          [recordKey]: record
        } as RecordFile<TKey, TRecord>)
      ));
    };
    for (const write of writes) {
      const normalizedFile = write.file.toLowerCase();
      if (writeBatch.length >= WRITE_RECORD_BATCH_SIZE || writeBatchFiles.has(normalizedFile)) {
        await flushWriteBatch();
      }
      writeBatch.push(write);
      writeBatchFiles.add(normalizedFile);
    }
    await flushWriteBatch();

    const indexChanged = !previousIndex || previousRecords.length !== nextIndexRecords.length || previousRecords.some((record, index) => {
      const next = nextIndexRecords[index];
      return record.id !== next.id || record.file !== next.file || record.updatedAt !== next.updatedAt;
    });
    const nextIndex: RecordsIndexFile = indexChanged
      ? {
          schemaVersion: STORAGE_VERSION,
          savedAt,
          records: nextIndexRecords
        }
      : previousIndex;

    // 先发布新索引，再清理旧文件；并发读取者只会看到“旧索引 + 完整旧文件”或新索引。
    if (indexChanged) {
      await writeJson(indexUri, nextIndex);
    }

    if (options.pruneMissing) {
      const nextFiles = new Set(nextIndexRecords.map((record) => record.file));
      const isPureExistingUpdate = !options.forcePrune
        && previousIndex !== undefined
        && previousRecords.length === nextIndexRecords.length
        && nextFiles.size === previousRecords.length
        && nextIndexRecords.every((next) => previousById.get(next.id)?.file === next.file);
      if (!isPureExistingUpdate) {
        const existingFiles = await listRecordFiles(root);
        await Promise.all(existingFiles
          .filter((file) => !nextFiles.has(file))
          .map((file) => deleteRecordFile(root, file)));
      }
    }

    const changed = !previousIndex || unchanged.size !== records.length || previousRecords.length !== records.length
      || previousRecords.some((record, index) => record.id !== records[index].id);
    if (indexChanged || !cachedCurrent) {
      await updateRecordStoreCacheAfterWrite(indexUri, recordKey, nextIndex, records, changed ? undefined : cachedCurrent?.revision);
    }
    return changed;
  } catch (error) {
    invalidateRecordStoreCache(indexUri);
    throw error;
  }
}


export async function removeRecordStoreRecord(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  id: string,
  recordKey: string
): Promise<void> {
  return withRecordStoreMutationLock(indexUri, () => removeRecordStoreRecordUnlocked(root, indexUri, id, recordKey));
}

async function removeRecordStoreRecordUnlocked(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  id: string,
  recordKey: string
): Promise<void> {
  const savedAt = new Date().toISOString();
  const previousIndex = await loadRecordsIndex(indexUri, false);
  const readableRecords = previousIndex
    ? await readableIndexRecords(root, previousIndex.records, recordKey)
    : [];

  const removed = readableRecords.find((record) => record.id === id);
  const nextRecords = readableRecords.filter((record) => record.id !== id);
  invalidateRecordStoreCache(indexUri);
  if (previousIndex && (removed || nextRecords.length !== previousIndex.records.length)) {
    // 删除也先提交索引，避免旧索引在短窗口内指向已删除文件。
    await writeJson(indexUri, {
      schemaVersion: STORAGE_VERSION,
      savedAt,
      records: nextRecords
    } satisfies RecordsIndexFile);
  }

  // 全量骨架保存可能已经先从 index 移除了记录，但未 prune 对应文件；按 id
  // 扫描并清理这些 orphan，保证显式删除不会留下可被直接读取的记录文件。
  const filesToDelete = new Set<string>();
  if (removed) filesToDelete.add(removed.file);
  for (const file of await listRecordFiles(root)) {
    if (filesToDelete.has(file)) continue;
    const record = await loadRecordFile<{ id: string }, string>(root, file, recordKey);
    if (record?.id === id) filesToDelete.add(file);
  }
  await Promise.all([...filesToDelete].map((file) => deleteRecordFile(root, file)));
}

async function loadRecordFilesInBatches<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  records: RecordIndexRecord[],
  recordKey: TKey,
  strict = false
): Promise<Array<TRecord | undefined>> {
  const result: Array<TRecord | undefined> = [];
  for (let index = 0; index < records.length; index += LOAD_RECORD_BATCH_SIZE) {
    const batch = records.slice(index, index + LOAD_RECORD_BATCH_SIZE);
    const files = await Promise.all(batch.map(async (record) => {
      return loadRecordFile<TRecord, TKey>(root, record.file, recordKey, strict, record.id);
    }));
    result.push(...files);
    if (index + batch.length < records.length) {
      await yieldToExtensionHost();
    }
  }
  return result;
}

async function loadRecordFile<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  file: string,
  recordKey: TKey,
  strict = false,
  expectedId?: string
): Promise<TRecord | undefined> {
  const fileUri = vscode.Uri.joinPath(root, ...file.split('/'));
  const recordFile = await readJson<RecordFile<TKey, TRecord>>(fileUri, { throwOnError: strict });
  const candidate = recordFile?.schemaVersion === STORAGE_VERSION ? recordFile[recordKey] : undefined;
  const record = isStoreRecord(candidate) ? candidate : undefined;
  if (strict && (!record || expectedId !== undefined && record.id !== expectedId)) {
    const error = new Error(`Indexed record file is missing or invalid: ${fileUri.fsPath}`);
    if (recordFile === undefined) Object.assign(error, { recordStoreMissingIndexedRecord: true });
    throw error;
  }
  return record;
}

function cacheKeyForIndexUri(indexUri: vscode.Uri): string | undefined {
  return isNodeFsStorageUri(indexUri) ? path.resolve(nodeFsStoragePath(indexUri)) : undefined;
}

function invalidateRecordStoreCache(indexUri: vscode.Uri): void {
  const key = cacheKeyForIndexUri(indexUri);
  if (key) recordStoreCache.delete(key);
}

function setRecordStoreCache(key: string, entry: CachedRecordStore): void {
  recordStoreCache.delete(key);
  recordStoreCache.set(key, entry);
  while (recordStoreCache.size > RECORD_STORE_CACHE_MAX_STORES) {
    const oldest = recordStoreCache.keys().next().value;
    if (oldest === undefined) break;
    recordStoreCache.delete(oldest);
  }
}

function touchRecordStoreCache(key: string, entry: CachedRecordStore): void {
  recordStoreCache.delete(key);
  recordStoreCache.set(key, entry);
}

function sameIndexStat(left: IndexStatStamp, right: IndexStatStamp): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

async function statFileStamp(filePath: string): Promise<IndexStatStamp | undefined> {
  try {
    const stat = await fs.stat(filePath, { bigint: true });
    if (!stat.isFile()) return undefined;
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function cloneRecord<TRecord>(record: TRecord): TRecord {
  return structuredClone(record);
}

function cloneRecords<TRecord>(records: readonly TRecord[]): TRecord[] {
  return records.map((record) => cloneRecord(record));
}

function orderedCachedRecords<TRecord extends { id: string }>(cached: CachedRecordStore): TRecord[] {
  const records: TRecord[] = [];
  for (const entry of cached.index.records) {
    const loaded = cached.entriesById.get(entry.id);
    if (loaded) records.push(cloneRecord(loaded.record as TRecord));
  }
  return records;
}

async function loadFreshCompleteCache(indexUri: vscode.Uri, recordKey: string): Promise<CachedRecordStore | undefined> {
  const key = cacheKeyForIndexUri(indexUri);
  if (!key) return undefined;
  const cached = recordStoreCache.get(key);
  if (!cached || !cached.complete || cached.recordKey !== recordKey) return undefined;
  const stat = await statFileStamp(key);
  if (!stat) {
    recordStoreCache.delete(key);
    return undefined;
  }
  if (!sameIndexStat(cached.indexStat, stat)) return undefined;
  touchRecordStoreCache(key, cached);
  return cached;
}

function cacheRevisionIfIndexUnchanged(indexUri: vscode.Uri, recordKey: string, revision: string): void {
  const key = cacheKeyForIndexUri(indexUri);
  if (!key) return;
  const cached = recordStoreCache.get(key);
  if (cached && cached.complete && cached.recordKey === recordKey) {
    cached.revision = revision;
  }
}

async function updateRecordStoreCacheAfterWrite<TRecord extends { id: string }>(
  indexUri: vscode.Uri,
  recordKey: string,
  index: RecordsIndexFile,
  records: readonly TRecord[],
  revision?: string
): Promise<void> {
  const key = cacheKeyForIndexUri(indexUri);
  if (!key) return;
  const stat = await statFileStamp(key);
  if (!stat) {
    recordStoreCache.delete(key);
    return;
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  const entriesById = new Map<string, CachedRecordEntry>();
  for (const entry of index.records) {
    const record = byId.get(entry.id);
    if (record) {
      entriesById.set(entry.id, {
        file: entry.file,
        updatedAt: entry.updatedAt,
        record: cloneRecord(record)
      });
    }
  }
  setRecordStoreCache(key, {
    recordKey,
    indexStat: stat,
    index: cloneRecord(index),
    entriesById,
    complete: entriesById.size === index.records.length,
    ...(revision !== undefined ? { revision } : {})
  });
}

async function loadRecordStoreCached<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  checkOrphans: boolean,
  computeRevision = false,
  locked = true
): Promise<LoadedRecordStore<TRecord> | undefined> {
  const cacheKey = cacheKeyForIndexUri(indexUri);
  if (!cacheKey) {
    const index = await loadRecordsIndex(indexUri, true, locked);
    if (!index) {
      if (checkOrphans) {
        const orphanFiles = await listRecordFiles(root);
        if (orphanFiles.length > 0) {
          throw new Error(`Record store index is missing while record files still exist: ${indexUri.fsPath}`);
        }
      }
      return undefined;
    }
    const files = await loadRecordFilesInBatches<TRecord, TKey>(root, index.records, recordKey, true);
    const records = files.filter((record): record is TRecord => record !== undefined);
    return {
      index,
      records,
      ...(computeRevision ? { revision: createStorageRevision(records) } : {})
    };
  }

  const statBefore = await statFileStamp(cacheKey);
  if (!statBefore) {
    recordStoreCache.delete(cacheKey);
    if (checkOrphans && await directoryExists(path.dirname(cacheKey))) {
      const orphanFiles = await listRecordFiles(root);
      if (orphanFiles.length > 0) {
        if (!locked) throw createLockFallbackError('Record store index absent during unlocked read while record files exist');
        throw new Error(`Record store index is missing while record files still exist: ${indexUri.fsPath}`);
      }
    }
    return undefined;
  }

  // Warm complete hit is linearizable before any concurrent writer commits index.json.
  const existing = recordStoreCache.get(cacheKey);
  if (existing && existing.recordKey === recordKey && existing.complete && sameIndexStat(existing.indexStat, statBefore)) {
    touchRecordStoreCache(cacheKey, existing);
    const records = orderedCachedRecords<TRecord>(existing);
    let revision = existing.revision;
    if (computeRevision && revision === undefined) {
      revision = createStorageRevision(records);
      existing.revision = revision;
    }
    return {
      index: cloneRecord(existing.index),
      records,
      ...(computeRevision ? { revision } : {})
    };
  }

  // Unlocked cache miss / partial fill must never observe an in-place writer mid-commit.
  if (!locked && await isRecordStoreLockHeld(indexUri)) {
    throw createLockFallbackError('Record store lock active before unlocked read');
  }

  const sameIndexPartial = existing && existing.recordKey === recordKey && sameIndexStat(existing.indexStat, statBefore)
    ? existing
    : undefined;
  const index = sameIndexPartial ? sameIndexPartial.index : await loadRecordsIndex(indexUri, true, locked);
  if (!index) {
    recordStoreCache.delete(cacheKey);
    if (!locked) throw createLockFallbackError('Record store index disappeared during unlocked read');
    if (checkOrphans && await directoryExists(path.dirname(cacheKey))) {
      const orphanFiles = await listRecordFiles(root);
      if (orphanFiles.length > 0) {
        throw new Error(`Record store index is missing while record files still exist: ${indexUri.fsPath}`);
      }
    }
    return undefined;
  }

  const reusableSource = existing && existing.recordKey === recordKey ? existing.entriesById : undefined;
  const existingSavedAt = existing && existing.recordKey === recordKey ? existing.index.savedAt : undefined;
  const entriesById = new Map<string, CachedRecordEntry>();
  const toLoad: RecordIndexRecord[] = [];
  for (const entry of index.records) {
    const prev = reusableSource?.get(entry.id);
    const canReuse = prev !== undefined
      && prev.file === entry.file
      && prev.updatedAt === entry.updatedAt
      && (
        sameIndexPartial !== undefined
        || (entry.updatedAt !== index.savedAt && prev.updatedAt !== existingSavedAt)
      );
    if (canReuse) {
      entriesById.set(entry.id, prev);
    } else {
      toLoad.push(entry);
    }
  }

  if (toLoad.length > 0) {
    const loaded = await loadRecordFilesInBatches<TRecord, TKey>(root, toLoad, recordKey, true);
    for (let indexPos = 0; indexPos < toLoad.length; indexPos++) {
      const meta = toLoad[indexPos];
      const record = loaded[indexPos];
      if (record) {
        entriesById.set(meta.id, { file: meta.file, updatedAt: meta.updatedAt, record });
      }
    }
  }

  const statAfter = await statFileStamp(cacheKey);
  if (!locked) {
    if (!statAfter || !sameIndexStat(statBefore, statAfter) || await isRecordStoreLockHeld(indexUri)) {
      throw createLockFallbackError('Record store changed or locked during unlocked read');
    }
  }

  const orderedRaw: TRecord[] = [];
  for (const entry of index.records) {
    const loaded = entriesById.get(entry.id);
    if (loaded) orderedRaw.push(loaded.record as TRecord);
  }
  const revision = computeRevision ? createStorageRevision(orderedRaw) : undefined;

  if (statAfter && sameIndexStat(statBefore, statAfter)) {
    setRecordStoreCache(cacheKey, {
      recordKey,
      indexStat: statBefore,
      index: cloneRecord(index),
      entriesById,
      complete: entriesById.size === index.records.length,
      ...(revision !== undefined ? { revision } : {})
    });
  }

  return {
    index: cloneRecord(index),
    records: cloneRecords(orderedRaw),
    ...(revision !== undefined ? { revision } : {})
  };
}

async function loadRecordStoreSubsetCached<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  indexUri: vscode.Uri,
  recordKey: TKey,
  predicate: (id: string) => boolean,
  locked = true
): Promise<TRecord[]> {
  const cacheKey = cacheKeyForIndexUri(indexUri);
  if (!cacheKey) {
    const index = await loadRecordsIndex(indexUri, true, locked);
    if (!index) return [];
    const wantedRecords = index.records.filter((record) => predicate(record.id));
    if (wantedRecords.length === 0) return [];
    const files = await loadRecordFilesInBatches<TRecord, TKey>(root, wantedRecords, recordKey, true);
    return files.filter((record): record is TRecord => record !== undefined);
  }

  const statBefore = await statFileStamp(cacheKey);
  if (!statBefore) {
    recordStoreCache.delete(cacheKey);
    return [];
  }

  const existing = recordStoreCache.get(cacheKey);
  const sameStat = existing && existing.recordKey === recordKey && sameIndexStat(existing.indexStat, statBefore)
    ? existing
    : undefined;

  if (sameStat) {
    touchRecordStoreCache(cacheKey, sameStat);
    const wantedRecords = sameStat.index.records.filter((record) => predicate(record.id));
    if (wantedRecords.length === 0) return [];
    const missing: RecordIndexRecord[] = [];
    for (const entry of wantedRecords) {
      if (!sameStat.entriesById.has(entry.id)) missing.push(entry);
    }
    if (missing.length === 0) {
      const result: TRecord[] = [];
      for (const entry of wantedRecords) {
        const loaded = sameStat.entriesById.get(entry.id);
        if (loaded) result.push(cloneRecord(loaded.record as TRecord));
      }
      return result;
    }

    if (!locked && await isRecordStoreLockHeld(indexUri)) {
      throw createLockFallbackError('Record store lock active before unlocked subset read');
    }
    const loaded = await loadRecordFilesInBatches<TRecord, TKey>(root, missing, recordKey, true);
    const statAfter = await statFileStamp(cacheKey);
    if (!locked) {
      if (!statAfter || !sameIndexStat(statBefore, statAfter) || await isRecordStoreLockHeld(indexUri)) {
        throw createLockFallbackError('Record store changed or locked during unlocked subset read');
      }
    }
    const canUpdateCache = statAfter !== undefined && sameIndexStat(statBefore, statAfter);
    const loadedMap = new Map<string, TRecord>();
    for (let i = 0; i < missing.length; i++) {
      const meta = missing[i];
      const record = loaded[i];
      if (!record) continue;
      loadedMap.set(meta.id, record);
      if (canUpdateCache) {
        sameStat.entriesById.set(meta.id, { file: meta.file, updatedAt: meta.updatedAt, record });
      }
    }
    if (canUpdateCache && sameStat.entriesById.size === sameStat.index.records.length) {
      sameStat.complete = true;
    }
    const result: TRecord[] = [];
    for (const entry of wantedRecords) {
      const record = loadedMap.get(entry.id) ?? (sameStat.entriesById.get(entry.id)?.record as TRecord | undefined);
      if (record) result.push(cloneRecord(record));
    }
    return result;
  }

  if (!locked && await isRecordStoreLockHeld(indexUri)) {
    throw createLockFallbackError('Record store lock active before unlocked index read');
  }

  const index = await loadRecordsIndex(indexUri, true, locked);
  if (!index) {
    recordStoreCache.delete(cacheKey);
    if (!locked) throw createLockFallbackError('Record store index disappeared during unlocked subset read');
    return [];
  }

  const reusableSource = existing && existing.recordKey === recordKey ? existing.entriesById : undefined;
  const existingSavedAt = existing && existing.recordKey === recordKey ? existing.index.savedAt : undefined;
  const entriesById = new Map<string, CachedRecordEntry>();
  // Preserve unchanged entries from previous cache so we do not lose warm records on a 1-record write.
  if (reusableSource) {
    for (const entry of index.records) {
      const prev = reusableSource.get(entry.id);
      if (
        prev
        && prev.file === entry.file
        && prev.updatedAt === entry.updatedAt
        && entry.updatedAt !== index.savedAt
        && prev.updatedAt !== existingSavedAt
      ) {
        entriesById.set(entry.id, prev);
      }
    }
  }

  const wantedRecords = index.records.filter((record) => predicate(record.id));
  const toLoad = wantedRecords.filter((entry) => !entriesById.has(entry.id));
  if (toLoad.length > 0) {
    const loaded = await loadRecordFilesInBatches<TRecord, TKey>(root, toLoad, recordKey, true);
    for (let i = 0; i < toLoad.length; i++) {
      const meta = toLoad[i];
      const record = loaded[i];
      if (record) {
        entriesById.set(meta.id, { file: meta.file, updatedAt: meta.updatedAt, record });
      }
    }
  }

  const statAfter = await statFileStamp(cacheKey);
  if (!locked) {
    if (!statAfter || !sameIndexStat(statBefore, statAfter) || await isRecordStoreLockHeld(indexUri)) {
      throw createLockFallbackError('Record store changed or locked during unlocked subset read');
    }
  }

  if (statAfter && sameIndexStat(statBefore, statAfter)) {
    setRecordStoreCache(cacheKey, {
      recordKey,
      indexStat: statBefore,
      index: cloneRecord(index),
      entriesById,
      complete: entriesById.size === index.records.length
    });
  }

  const result: TRecord[] = [];
  for (const entry of wantedRecords) {
    const loaded = entriesById.get(entry.id);
    if (loaded) result.push(cloneRecord(loaded.record as TRecord));
  }
  return result;
}

function createLockFallbackError(message: string): Error {
  return Object.assign(new Error(message), { recordStoreLockFallback: true });
}

function isRecordStoreLockFallbackError(error: unknown): boolean {
  const candidate = error as { recordStoreLockFallback?: unknown; recordStoreMissingIndexedRecord?: unknown };
  return candidate?.recordStoreLockFallback === true
    || candidate?.recordStoreMissingIndexedRecord === true
    || isFileNotFound(error);
}

async function recordStoreLockExists(lockPath: string): Promise<boolean> {
  try {
    await fs.lstat(lockPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

async function listRecordFiles(root: vscode.Uri): Promise<string[]> {
  const recordsRoot = vscode.Uri.joinPath(root, RECORDS_DIR);
  try {
    if (isNodeFsStorageUri(recordsRoot)) {
      const entries = await fs.readdir(nodeFsStoragePath(recordsRoot), { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => `${RECORDS_DIR}/${entry.name}`)
        .filter((file) => file.toLowerCase().endsWith('.json'))
        .sort();
    }
    const entries = await vscode.workspace.fs.readDirectory(recordsRoot);
    return entries
      .filter(([, type]) => type === vscode.FileType.File)
      .map(([name]) => `${RECORDS_DIR}/${name}`)
      .filter((file) => file.toLowerCase().endsWith('.json'))
      .sort();
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw error;
  }
}

async function deleteRecordFile(root: vscode.Uri, file: string): Promise<void> {
  try {
    const uri = vscode.Uri.joinPath(root, ...file.split('/'));
    if (isNodeFsStorageUri(uri)) {
      const filePath = nodeFsStoragePath(uri);
      await fs.rm(filePath, { force: true });
      recordStorageFileRemoval(filePath);
    }
    else await vscode.workspace.fs.delete(uri);
  } catch (error) {
    if (!isFileNotFound(error)) console.warn(`[LimCode] Failed to prune record file: ${file}`, error);
  }
}


function recordStoreMutationQueueKey(uri: vscode.Uri): string {
  return isNodeFsStorageUri(uri) ? comparableFilesystemPath(nodeFsStoragePath(uri)) : uri.toString(true);
}

async function withRecordStoreMutationLock<T>(indexUri: vscode.Uri, action: () => Promise<T>): Promise<T> {
  const key = recordStoreMutationQueueKey(indexUri);
  const previous = recordStoreMutationQueues.get(key) ?? Promise.resolve();
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => { releaseTurn = resolve; });
  const queue = previous.catch(() => undefined).then(() => turn);
  recordStoreMutationQueues.set(key, queue);

  await previous.catch(() => undefined);
  try {
    return await withCrossProcessRecordStoreLock(indexUri, action);
  } finally {
    releaseTurn();
    if (recordStoreMutationQueues.get(key) === queue) recordStoreMutationQueues.delete(key);
  }
}

interface RecordStoreLockProbeCache {
  key: string | undefined;
  pid: number;
  verifiedAt: number;
  verifiedWithEperm: boolean;
}

async function withCrossProcessRecordStoreLock<T>(indexUri: vscode.Uri, action: () => Promise<T>): Promise<T> {
  if (!isNodeFsStorageUri(indexUri)) return action();

  const indexPath = nodeFsStoragePath(indexUri);
  const lockPath = `${indexPath}.lock`;
  const lockPathKey = comparableFilesystemPath(lockPath);
  const pendingRelease = recordStorePendingReleases.get(lockPathKey);
  if (pendingRelease) {
    await attemptPendingRecordStoreRelease(pendingRelease, true);
  }
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + RECORD_STORE_LOCK_WAIT_MS;
  const processStartIdentity = await ownProcessStartIdentityAsync();
  const metadata: RecordStoreLockMetadata = {
    ownerToken: randomUUID(),
    pid: process.pid,
    ...(processStartIdentity !== undefined ? { processStartIdentity } : {}),
    createdAt: Date.now(),
    indexPath: path.resolve(indexPath)
  };
  const probeCache: RecordStoreLockProbeCache = {
    key: undefined,
    pid: 0,
    verifiedAt: 0,
    verifiedWithEperm: false
  };

  let filesystemFailures = 0;
  for (;;) {
    try {
      await createRecordStoreLockDirectory(lockPath, metadata);
      break;
    } catch (error) {
      if (!isRecordStoreLockPublicationError(error, lockPath)) {
        throw recordStoreLockFsError('create', lockPath, error);
      }
      let recovery: ExistingRecordStoreLockRecovery;
      try {
        recovery = await recoverExistingRecordStoreLock(lockPath, metadata.indexPath, probeCache);
      } catch (recoveryError) {
        if (++filesystemFailures >= RECORD_STORE_LOCK_FS_ATTEMPTS || !isRetryableRecordStoreLockFsError(recoveryError)) {
          throw recordStoreLockFsError('inspect or recover', lockPath, recoveryError);
        }
        await delay(RECORD_STORE_LOCK_FS_DELAY_MS);
        continue;
      }
      if (recovery === 'recovered') continue;
      if (recovery === 'missing') {
        // Windows can reject publication even with no canonical owner. That is a bounded
        // filesystem retry, not evidence of contention with a writer for the full wait period.
        if (++filesystemFailures >= RECORD_STORE_LOCK_FS_ATTEMPTS) {
          throw recordStoreLockFsError('publish without an existing owner', lockPath, error);
        }
        await delay(RECORD_STORE_LOCK_FS_DELAY_MS);
        continue;
      }
      filesystemFailures = 0;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Timed out waiting for record store lock: ${indexPath}`), { cause: error });
      }
      await delay(25);
    }
  }

  let result: T;
  try {
    result = await action();
  } catch (error) {
    try {
      await releaseCompletedRecordStoreLock(lockPath, metadata);
    } catch (releaseError) {
      throw Object.assign(
        new Error(`Record store action and lock release both failed: ${lockPath}`),
        { cause: error, actionError: error, releaseError }
      );
    }
    throw error;
  }
  await releaseCompletedRecordStoreLock(lockPath, metadata);
  return result;
}

type ExistingRecordStoreLockRecovery = 'missing' | 'recovered' | 'held';

type RecordStoreLockStat = Awaited<ReturnType<typeof statRecordStoreLock>>;

function statRecordStoreLock(lockPath: string) {
  return fs.stat(lockPath, { bigint: true });
}

function sameRecordStoreLockIdentity(
  left: RecordStoreLockStat,
  right: RecordStoreLockStat,
  options: { allowRename?: boolean } = {}
): boolean {
  if (left.dev !== right.dev || left.ino !== right.ino || left.isDirectory() !== right.isDirectory()) {
    return false;
  }
  if (left.ino === 0n) {
    if (!options.allowRename && left.ctimeNs !== right.ctimeNs) return false;
    if (left.birthtimeNs !== right.birthtimeNs) return false;
  }
  return true;
}

async function recoverExistingRecordStoreLock(
  lockPath: string,
  expectedIndexPath: string,
  probeCache: RecordStoreLockProbeCache
): Promise<ExistingRecordStoreLockRecovery> {
  const observedAt = Date.now();
  let stat: RecordStoreLockStat;
  try {
    stat = await statRecordStoreLock(lockPath);
  } catch (error) {
    if (isFileNotFound(error)) return 'missing';
    throw error;
  }

  let raw: string | undefined;
  for (let handoff = 0; ; handoff += 1) {
    try {
      raw = await fs.readFile(
        stat.isDirectory() ? path.join(lockPath, RECORD_STORE_LOCK_OWNER_FILE) : lockPath,
        'utf8'
      );
      break;
    } catch (error) {
      if (!isFileNotFound(error)) throw error;
      // Distinguish a completed release (lockPath vanished), a live generational handoff
      // (lockPath was atomically replaced with a new dev/ino), and an empty/orphan lock directory
      // without owner.json (same dev/ino, treated as invalid and isolated after INVALID_WAIT_MS).
      let recheckedStat: RecordStoreLockStat;
      try {
        recheckedStat = await statRecordStoreLock(lockPath);
      } catch (recheckError) {
        if (isFileNotFound(recheckError)) return 'missing';
        throw recheckError;
      }
      if (!sameRecordStoreLockIdentity(stat, recheckedStat)) {
        if (handoff >= RECORD_STORE_LOCK_HANDOFF_REREAD_LIMIT) return 'missing';
        stat = recheckedStat;
        continue;
      }
      stat = recheckedStat;
      raw = undefined;
      break;
    }
  }

  const parsed = raw !== undefined ? parseRecordStoreLockMetadata(raw) : undefined;
  const metadata = parsed && sameComparablePath(parsed.indexPath, expectedIndexPath) ? parsed : undefined;
  const legacy = metadata || raw === undefined ? undefined : parseLegacyRecordStoreLockMetadata(raw, expectedIndexPath);

  if (metadata || legacy) {
    // Check process death first using a per-wait-loop liveness cache so alive holders are tracked
    // with cheap kill(pid, 0) instead of spawning PowerShell/ps every 25ms, while proven dead
    // holders isolate immediately without waiting 30s.
    const recordedPid = (metadata ?? legacy)!.pid;
    const recordedIdentity = metadata?.processStartIdentity;
    const ownerKey = metadata ? `owner:${metadata.ownerToken}` : `legacy:${legacy!.pid}:${legacy!.createdAt}`;
    let dead: boolean;
    if (recordedIdentity === undefined) {
      dead = isProcessConfirmedDead(recordedPid);
      if (dead) probeCache.key = undefined;
    } else {
      const now = performance.now();
      let needsInspect = probeCache.key !== ownerKey || probeCache.pid !== recordedPid;
      dead = false;
      if (!needsInspect) {
        const signal = probeRecordStoreProcessSignal(recordedPid);
        if (signal === 'esrch') {
          probeCache.key = undefined;
          dead = true;
        } else if (signal === 'ok') {
          if (probeCache.verifiedWithEperm || now - probeCache.verifiedAt >= RECORD_STORE_ALIVE_REVERIFY_MS) {
            needsInspect = true;
          }
        } else if (signal === 'eperm') {
          if (!probeCache.verifiedWithEperm || now - probeCache.verifiedAt >= RECORD_STORE_ALIVE_REVERIFY_MS) {
            needsInspect = true;
          }
        } else {
          needsInspect = true;
        }
      }
      if (needsInspect) {
        const inspection = await inspectRecordedProcess(recordedPid, recordedIdentity);
        if (inspection.state === 'dead') {
          probeCache.key = undefined;
          dead = true;
        } else if (inspection.state === 'alive') {
          probeCache.key = ownerKey;
          probeCache.pid = recordedPid;
          probeCache.verifiedAt = performance.now();
          probeCache.verifiedWithEperm = probeRecordStoreProcessSignal(recordedPid) === 'eperm';
          dead = false;
        } else {
          probeCache.key = undefined;
          dead = false;
        }
      }
    }
    if (!dead) return 'held';
  } else {
    probeCache.key = undefined;
    const ageMs = Math.max(0, observedAt - Number(stat.mtimeMs));
    if (ageMs < RECORD_STORE_LOCK_INVALID_WAIT_MS) return 'held';
  }

  // Tombstone directories are never deleted (unlike normal release staging `.generation-released-*`),
  // so concurrent stale contenders collide instead of moving a replacement owner's lock.
  const generation = metadata ? `owner-${metadata.ownerToken}`
    : legacy ? `legacy-${legacy.pid}-${legacy.createdAt}`
    : `invalid-${stat.dev}-${stat.ino}-${stat.birthtimeMs > 0n ? stat.birthtimeMs : stat.ctimeMs}-${stat.size}`;
  let quarantinePath = recordStoreLockQuarantinePath(lockPath, generation);
  let collisionRetries = 0;
  let transientAttempts = 0;
  for (;;) {
    // Always re-read and confirm the exact dead/legacy/invalid generation immediately before
    // renaming (especially after async process inspection) so a replacement live owner is never moved.
    const stillSame = await isSameUnrecoveredRecordStoreLock(lockPath, expectedIndexPath, metadata, legacy, stat);
    if (!stillSame) {
      return (await recordStoreLockExists(lockPath)) ? 'held' : 'recovered';
    }
    try {
      await fs.rename(lockPath, quarantinePath);
      break;
    } catch (error) {
      if (isFileNotFound(error)) return 'missing';
      if (await isRecordStoreTombstoneCollisionError(error, quarantinePath)) {
        const remainingSame = await isSameUnrecoveredRecordStoreLock(lockPath, expectedIndexPath, metadata, legacy, stat);
        if (!remainingSame) {
          return (await recordStoreLockExists(lockPath)) ? 'held' : 'recovered';
        }
        collisionRetries += 1;
        if (collisionRetries <= RECORD_STORE_QUARANTINE_SEQUENTIAL_LIMIT - 1) {
          quarantinePath = recordStoreLockQuarantinePath(lockPath, `${generation}-${collisionRetries + 1}`);
        } else if (collisionRetries <= (RECORD_STORE_QUARANTINE_SEQUENTIAL_LIMIT - 1) + RECORD_STORE_QUARANTINE_RANDOM_RETRIES) {
          quarantinePath = recordStoreLockQuarantinePath(lockPath, `${generation}-${randomUUID().slice(0, 8)}`);
        } else {
          throw error;
        }
        transientAttempts = 0;
        continue;
      }
      if (
        ++transientAttempts < RECORD_STORE_LOCK_FS_ATTEMPTS
        && isRetryableWindowsLockGenerationRenameError(error, lockPath, quarantinePath, process.platform)
      ) {
        await delay(RECORD_STORE_LOCK_FS_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
  const movedMatches = await isSameUnrecoveredRecordStoreLock(
    quarantinePath,
    expectedIndexPath,
    metadata,
    legacy,
    stat
  );
  if (!movedMatches) {
    throw new Error(
      `Record store lock isolation moved an unexpected generation to ${quarantinePath}; refusing to continue.`
    );
  }
  return 'recovered';
}

async function isSameUnrecoveredRecordStoreLock(
  lockPath: string,
  expectedIndexPath: string,
  expectedMetadata: RecordStoreLockMetadata | undefined,
  expectedLegacy: Pick<RecordStoreLockMetadata, 'pid' | 'createdAt' | 'indexPath'> | undefined,
  expectedStat: RecordStoreLockStat
): Promise<boolean> {
  let currentStat: RecordStoreLockStat;
  try {
    currentStat = await statRecordStoreLock(lockPath);
  } catch {
    return false;
  }
  if (!expectedMetadata && !expectedLegacy) {
    if (!sameRecordStoreLockIdentity(currentStat, expectedStat, { allowRename: true })) return false;
    try {
      const raw = await fs.readFile(
        currentStat.isDirectory() ? path.join(lockPath, RECORD_STORE_LOCK_OWNER_FILE) : lockPath,
        'utf8'
      );
      const parsed = parseRecordStoreLockMetadata(raw);
      if (parsed && sameComparablePath(parsed.indexPath, expectedIndexPath)) return false;
      if (parseLegacyRecordStoreLockMetadata(raw, expectedIndexPath)) return false;
    } catch (error) {
      // Fail closed on any non-ENOENT I/O error (e.g. Windows EPERM/EACCES/EBUSY or EMFILE):
      // never quarantine a lock whose owner record could not be proven missing.
      if (!isFileNotFound(error)) return false;
      let recheckedStat: RecordStoreLockStat;
      try {
        recheckedStat = await statRecordStoreLock(lockPath);
      } catch {
        return false;
      }
      if (!sameRecordStoreLockIdentity(recheckedStat, expectedStat, { allowRename: true })) return false;
    }
    return true;
  }
  let raw: string;
  try {
    raw = await fs.readFile(
      currentStat.isDirectory() ? path.join(lockPath, RECORD_STORE_LOCK_OWNER_FILE) : lockPath,
      'utf8'
    );
  } catch {
    return false;
  }
  if (expectedMetadata) {
    const current = parseRecordStoreLockMetadata(raw);
    return current !== undefined
      && current.ownerToken === expectedMetadata.ownerToken
      && current.pid === expectedMetadata.pid
      && current.processStartIdentity === expectedMetadata.processStartIdentity
      && current.createdAt === expectedMetadata.createdAt
      && sameComparablePath(current.indexPath, expectedIndexPath);
  }
  const currentLegacy = parseLegacyRecordStoreLockMetadata(raw, expectedIndexPath);
  return currentLegacy !== undefined
    && currentLegacy.pid === expectedLegacy?.pid
    && currentLegacy.createdAt === expectedLegacy?.createdAt;
}

async function isRecordStoreTombstoneCollisionError(error: unknown, quarantinePath: string): Promise<boolean> {
  if (isAlreadyExistsError(error)) return true;
  if (process.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code !== 'EPERM' && code !== 'EACCES') return false;
  try {
    await fs.lstat(quarantinePath);
    return true;
  } catch {
    return false;
  }
}

async function createRecordStoreLockDirectory(
  lockPath: string,
  metadata: RecordStoreLockMetadata
): Promise<void> {
  const candidatePath = `${lockPath}.candidate-${metadata.ownerToken}`;
  await fs.rm(candidatePath, { recursive: true, force: true });
  await fs.mkdir(candidatePath);
  let acquired = false;
  try {
    await fs.writeFile(
      path.join(candidatePath, RECORD_STORE_LOCK_OWNER_FILE),
      `${JSON.stringify(metadata)}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' }
    );
    await fs.rename(candidatePath, lockPath);
    acquired = true;
  } finally {
    if (!acquired) await fs.rm(candidatePath, { recursive: true, force: true }).catch(() => undefined);
  }
}

function isRetryablePendingRecordStoreReleaseError(error: unknown): boolean {
  const cause = (error as { cause?: unknown })?.cause ?? error;
  if ((cause as { recordStoreLockOwnerMismatch?: unknown })?.recordStoreLockOwnerMismatch === true) return false;
  if (isFileNotFound(cause)) return false;
  const code = (cause as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' && RETRYABLE_RECORD_STORE_PENDING_RELEASE_CODES.has(code);
}

async function releaseCompletedRecordStoreLock(lockPath: string, expected: RecordStoreLockMetadata): Promise<void> {
  const pathKey = comparableFilesystemPath(lockPath);
  while (recordStoreInFlightReleases.has(pathKey)) {
    const existing = recordStoreInFlightReleases.get(pathKey)!;
    if (existing.ownerToken === expected.ownerToken) {
      return existing.promise;
    }
    await existing.promise.catch(() => undefined);
  }
  const promise = releaseRecordStoreLock(lockPath, expected, { retryCompletedRelease: false });
  const entry: InFlightRecordStoreRelease = { ownerToken: expected.ownerToken, promise };
  recordStoreInFlightReleases.set(pathKey, entry);
  try {
    await promise;
    const pending = recordStorePendingReleases.get(pathKey);
    if (pending?.expected.ownerToken === expected.ownerToken) {
      recordStorePendingReleases.delete(pathKey);
    }
  } catch (error) {
    if (isRetryablePendingRecordStoreReleaseError(error)) {
      const now = Date.now();
      recordStorePendingReleases.set(pathKey, {
        lockPath,
        pathKey,
        expected,
        attempts: 0,
        nextRetryAt: now + RECORD_STORE_PENDING_RELEASE_INITIAL_RETRY_MS,
        createdAt: now
      });
      scheduleRecordStorePendingReleaseRetry();
    }
    throw error;
  } finally {
    if (recordStoreInFlightReleases.get(pathKey) === entry) {
      recordStoreInFlightReleases.delete(pathKey);
    }
  }
}

function scheduleRecordStorePendingReleaseRetry(): void {
  if (recordStorePendingReleases.size === 0) {
    if (recordStorePendingReleaseTimer !== undefined) {
      clearTimeout(recordStorePendingReleaseTimer);
      recordStorePendingReleaseTimer = undefined;
      recordStorePendingReleaseTimerDueAt = Number.POSITIVE_INFINITY;
    }
    return;
  }
  let earliest = Number.POSITIVE_INFINITY;
  for (const pending of recordStorePendingReleases.values()) {
    if (pending.nextRetryAt < earliest) earliest = pending.nextRetryAt;
  }
  if (recordStorePendingReleaseTimer !== undefined && recordStorePendingReleaseTimerDueAt <= earliest) return;
  if (recordStorePendingReleaseTimer !== undefined) clearTimeout(recordStorePendingReleaseTimer);
  const waitMs = Math.max(50, earliest - Date.now());
  recordStorePendingReleaseTimerDueAt = earliest;
  recordStorePendingReleaseTimer = setTimeout(() => {
    recordStorePendingReleaseTimer = undefined;
    recordStorePendingReleaseTimerDueAt = Number.POSITIVE_INFINITY;
    void drainRecordStorePendingReleases();
  }, waitMs);
  recordStorePendingReleaseTimer.unref?.();
}

async function attemptPendingRecordStoreRelease(
  pending: PendingRecordStoreRelease,
  throwOnError: boolean
): Promise<void> {
  while (recordStoreInFlightReleases.has(pending.pathKey)) {
    const existing = recordStoreInFlightReleases.get(pending.pathKey)!;
    if (existing.ownerToken === pending.expected.ownerToken) {
      if (throwOnError) {
        await existing.promise;
      } else {
        await existing.promise.catch(() => undefined);
      }
      return;
    }
    await existing.promise.catch(() => undefined);
    if (recordStorePendingReleases.get(pending.pathKey) !== pending) return;
  }
  if (recordStorePendingReleases.get(pending.pathKey) !== pending) return;
  const promise = (async () => {
    try {
      await releaseRecordStoreLock(pending.lockPath, pending.expected, {
        retryCompletedRelease: true,
        maxAttempts: 1
      });
      if (recordStorePendingReleases.get(pending.pathKey) === pending) {
        recordStorePendingReleases.delete(pending.pathKey);
      }
    } catch (error) {
      if (recordStorePendingReleases.get(pending.pathKey) === pending) {
        const now = Date.now();
        const retryable = isRetryablePendingRecordStoreReleaseError(error);
        if (!retryable) {
          recordStorePendingReleases.delete(pending.pathKey);
        } else if (now >= pending.nextRetryAt) {
          pending.attempts += 1;
          const exhausted = pending.attempts >= RECORD_STORE_PENDING_RELEASE_MAX_ATTEMPTS
            || (now - pending.createdAt) >= RECORD_STORE_PENDING_RELEASE_MAX_AGE_MS;
          if (exhausted) {
            recordStorePendingReleases.delete(pending.pathKey);
            console.warn(
              `[LimCode] Stopped retrying record store lock release for ${pending.lockPath} after ${pending.attempts} attempt(s).`,
              error
            );
          } else {
            const backoffMs = Math.min(
              RECORD_STORE_PENDING_RELEASE_MAX_RETRY_MS,
              RECORD_STORE_PENDING_RELEASE_INITIAL_RETRY_MS * (2 ** Math.min(pending.attempts, 5))
            );
            pending.nextRetryAt = now + backoffMs;
          }
        }
      }
      throw error;
    }
  })();
  const entry: InFlightRecordStoreRelease = { ownerToken: pending.expected.ownerToken, promise };
  recordStoreInFlightReleases.set(pending.pathKey, entry);
  try {
    await promise;
  } catch (error) {
    if (throwOnError) throw error;
  } finally {
    if (recordStoreInFlightReleases.get(pending.pathKey) === entry) {
      recordStoreInFlightReleases.delete(pending.pathKey);
    }
    scheduleRecordStorePendingReleaseRetry();
  }
}

async function drainRecordStorePendingReleases(): Promise<void> {
  const now = Date.now();
  for (const pending of [...recordStorePendingReleases.values()]) {
    if (now < pending.nextRetryAt) continue;
    await attemptPendingRecordStoreRelease(pending, false);
  }
  scheduleRecordStorePendingReleaseRetry();
}

async function releaseRecordStoreLock(
  lockPath: string,
  expected: RecordStoreLockMetadata,
  options: { retryCompletedRelease?: boolean; maxAttempts?: number } = {}
): Promise<void> {
  const retryCompletedRelease = options.retryCompletedRelease === true;
  const maxAttempts = options.maxAttempts ?? RECORD_STORE_LOCK_FS_ATTEMPTS;
  const releasedPath = recordStoreLockQuarantinePath(lockPath, `released-${expected.ownerToken}`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const raw = await fs.readFile(path.join(lockPath, RECORD_STORE_LOCK_OWNER_FILE), 'utf8');
      const actual = parseRecordStoreLockMetadata(raw);
      if (
        !actual
        || actual.ownerToken !== expected.ownerToken
        || actual.pid !== expected.pid
        || actual.processStartIdentity !== expected.processStartIdentity
        || actual.createdAt !== expected.createdAt
        || !sameComparablePath(actual.indexPath, expected.indexPath)
      ) {
        if (retryCompletedRelease) return;
        throw Object.assign(
          new Error(`Record store lock owner changed; refusing to delete another writer's generation: ${lockPath}`),
          { recordStoreLockOwnerMismatch: true }
        );
      }
      // Re-read the owner on every retry; a failed rename does not authorize moving a replacement.
      await fs.rename(lockPath, releasedPath);
      break;
    } catch (error) {
      if (retryCompletedRelease && isFileNotFound(error)) return;
      if (attempt >= maxAttempts || !isRetryableRecordStoreLockFsError(error)) {
        throw recordStoreLockFsError('release', lockPath, error);
      }
      await delay(RECORD_STORE_LOCK_FS_DELAY_MS);
    }
  }
  try {
    await fs.rm(releasedPath, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: RECORD_STORE_LOCK_FS_DELAY_MS
    });
  } catch (error) {
    // The owner-fenced rename already released the canonical lock. Residue cannot turn a
    // completed configuration write into a failure and provoke an unnecessary business retry.
    console.warn(`[LimCode] Released record store lock; failed to clean generation: ${releasedPath}`, error);
  }
}

function recordStoreLockQuarantinePath(lockPath: string, generation: string): string {
  return `${lockPath}.generation-${generation.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
}

function parseRecordStoreLockMetadata(raw: string): RecordStoreLockMetadata | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<RecordStoreLockMetadata>;
    if (
      typeof value.ownerToken !== 'string' || !value.ownerToken.trim()
      || typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0
      || (value.processStartIdentity !== undefined
        && (typeof value.processStartIdentity !== 'string' || value.processStartIdentity.length === 0))
      || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || value.createdAt <= 0
      || typeof value.indexPath !== 'string' || !value.indexPath.trim()
    ) return undefined;
    return value as RecordStoreLockMetadata;
  } catch {
    return undefined;
  }
}

function parseLegacyRecordStoreLockMetadata(
  raw: string,
  expectedIndexPath: string
): Pick<RecordStoreLockMetadata, 'pid' | 'createdAt' | 'indexPath'> | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<RecordStoreLockMetadata>;
    if (
      typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0
      || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || value.createdAt <= 0
      || typeof value.indexPath !== 'string'
      || !sameComparablePath(value.indexPath, expectedIndexPath)
    ) return undefined;
    return { pid: value.pid, createdAt: value.createdAt, indexPath: value.indexPath };
  } catch {
    return undefined;
  }
}

function probeRecordStoreProcessSignal(pid: number): 'ok' | 'eperm' | 'esrch' | 'other' {
  try {
    process.kill(pid, 0);
    return 'ok';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ESRCH') return 'esrch';
    if (code === 'EPERM') return 'eperm';
    return 'other';
  }
}

function isProcessConfirmedDead(pid: number): boolean {
  return probeRecordStoreProcessSignal(pid) === 'esrch';
}

function isAlreadyExistsError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === 'EEXIST' || code === 'ENOTEMPTY';
}

function isRecordStoreLockPublicationError(error: unknown, lockPath: string): boolean {
  const candidate = error as { syscall?: unknown; dest?: unknown };
  return (isAlreadyExistsError(error)
    && candidate.syscall === 'rename'
    && typeof candidate.dest === 'string'
    && sameComparablePath(candidate.dest, lockPath))
    || isRetryableWindowsLockPublicationRenameError(error, lockPath, process.platform);
}

function isRetryableRecordStoreLockFsError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EBUSY';
}

function recordStoreLockFsError(operation: string, lockPath: string, cause: unknown): Error {
  return Object.assign(new Error(`Failed to ${operation} record store lock: ${lockPath}`), { cause });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readableIndexRecords<TRecord extends { id: string }, TKey extends string>(
  root: vscode.Uri,
  records: RecordIndexRecord[],
  recordKey: TKey
): Promise<RecordIndexRecord[]> {
  if (records.length === 0) return [];
  const loaded = await loadRecordFilesInBatches<TRecord, TKey>(root, records, recordKey);
  return records.filter((record, index) => loaded[index]?.id === record.id);
}

async function loadRecordsIndex(indexUri: vscode.Uri, strict: boolean, allowRepair = true): Promise<RecordsIndexFile | undefined> {
  const index = await readJson<RecordsIndexFile>(indexUri, { throwOnError: strict });
  if (index === undefined) return undefined;
  const normalized = normalizeRecordsIndexFile(index);
  if (normalized) {
    if (normalized.repaired) {
      if (!allowRepair) throw createLockFallbackError(`Record store index requires locked repair: ${indexUri.fsPath}`);
      await writeJson(indexUri, normalized.index);
    }
    return normalized.index;
  }
  if (strict) throw new Error(`Record store index is invalid: ${indexUri.fsPath}`);
  return undefined;
}

function yieldToExtensionHost(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
      return;
    }
    setTimeout(resolve, 0);
  });
}

interface NormalizedRecordsIndexResult {
  index: RecordsIndexFile;
  repaired: boolean;
}

function normalizeRecordsIndexFile(value: unknown): NormalizedRecordsIndexResult | undefined {
  const candidate = value as Partial<RecordsIndexFile> | undefined;
  if (!candidate || candidate.schemaVersion !== STORAGE_VERSION || typeof candidate.savedAt !== 'string' || !Array.isArray(candidate.records)) return undefined;

  const validRecords: RecordIndexRecord[] = [];
  for (const record of candidate.records) {
    if (isRecordIndexRecord(record)) validRecords.push({ id: record.id, file: record.file, updatedAt: record.updatedAt });
  }

  const byId = new Map<string, RecordIndexRecord>();
  for (const record of validRecords) {
    if (byId.has(record.id)) byId.delete(record.id);
    byId.set(record.id, record);
  }

  const byFile = new Map<string, RecordIndexRecord>();
  for (const record of byId.values()) {
    if (byFile.has(record.file)) byFile.delete(record.file);
    byFile.set(record.file, record);
  }

  const records = [...byFile.values()];
  return {
    index: { schemaVersion: STORAGE_VERSION, savedAt: candidate.savedAt, records },
    repaired: records.length !== candidate.records.length
  };
}

function isRecordIndexRecord(value: unknown): value is RecordIndexRecord {
  const record = value as Partial<RecordIndexRecord> | undefined;
  return !!record
    && typeof record.id === 'string'
    && !!record.id.trim()
    && typeof record.file === 'string'
    && isRecordFilePath(record.file)
    && typeof record.updatedAt === 'string'
    && !!record.updatedAt;
}

function isRecordFilePath(file: string): boolean {
  const parts = file.split('/');
  return parts.length === 2
    && parts[0] === RECORDS_DIR
    && !!parts[1]
    && parts[1].toLowerCase().endsWith('.json')
    && !parts[1].includes('\\');
}

function isStoreRecord(value: unknown): value is { id: string } {
  return !!value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string' && !!(value as { id: string }).id.trim();
}

function isFileNotFound(error: unknown): boolean {
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown; stack?: unknown };
  const text = [candidate.name, candidate.code, candidate.message, candidate.stack, String(error)]
    .filter((part): part is string => typeof part === 'string').join('\n');
  return /FileNotFound|EntryNotFound|ENOENT|ENOTDIR|not found|no such file|不存在|无法解析不存在的文件/i.test(text);
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    return (await fs.stat(directory)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
}
