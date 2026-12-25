import { executeSingleResponseMeasurement } from './singleResponseMeasurement';
import { CLIENT_STRUCTURAL_REMOVAL_DOMAINS, clientRemovalScopeSql, mergeClientChangeScopes } from './clientChangeScope';
import { readNativePendingWork, readNativeSteeringInFlightSnapshot, readNativeAdmittedProviderCallIds } from './nativeWorkSnapshot';
import { readActiveModelRequests, readModelRequestStopCandidates } from './modelRequestWorkSnapshot';
import { readCurrentConversationTurns, readNativeSteeringReceiptFacts } from './conversationCurrentWorkSnapshot';
import { readChildExecutionSnapshot, readChildExecutionList, readChildExecutionSubtreeFacts, readChildContinuationWaitFacts } from './childExecutionFactsSnapshot';
import {
  CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
  CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
  LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
} from './childSendLineage';
import { NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE } from './logicalMessageContent';
import { ConversationDeletionBlockedError } from './conversationDeletionErrors';
import { CurrentTurnTaskCardCache } from './currentTurnTaskSnapshot';
import { assertConversationContextHandleState, assertConversationContextHandleStateUpdate, assertContextRootHandleCatalog } from './conversationContextHandleStateInvariant';
import { visitForkMessageCopyAssertions, visitForkMessageCopyInserts } from './forkMessageCopy';
import { captureAnswerPresentation, assertAnswerPresentation, projectAnswerPresentation } from './answerPresentation';
import { projectTimelineLinkRecord } from './clientTimelineHistory';
import { allocateTimelinePosition, allocateHistoricalTimelineImport, timelineImportProvenanceRow, assertTimelinePosition, timelineInputAcknowledgementSteps } from './timelinePosition';
import { AttachmentProjectionScopeCache, readAttachmentScopeSnapshot } from './attachmentProjectionScopeCache';
import { readAttachmentProjectionSegments, readAttachmentProjectionLinks } from './attachmentProjectionSnapshot';
import { executeContextSequenceNodeBatch } from './contextSequenceNodeBatch';
import { originalNativeMessageRevisionId, nativeMessageRevisionItemKey } from './contextNativeMessageProvenance';
import { nativeItemRevisionId } from './turnOutput';
import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { toSqliteFilePath } from './sqliteFilePath';
import { initialExecutionLeaseRow } from './initialExecutionLease';
import { DatabaseWorkerRequestQueue } from './databaseWorkerRequestQueue';
import { decideExecutionLeaseRenewal, executionLeaseRenewalNow } from './executionLeaseRenewal';
import { readMergeModelAggregates } from './runtimeMergeAggregatePreflight';
import { RuntimeDataInvariantError } from './runtimeDataInvariant';
import { repairHistoryTransaction } from './runtimeHistoryRepairTransaction';
import {
  assertModelRequestAggregate,
  assertNativeResponseUsageTransition,
  decodeModelRequestAggregateRow,
  decodeModelStreamIdentity,
  optionalDecimalInteger,
  optionalPositiveInteger,
  type ModelStreamIdentity
} from './runtimeModelRequestAggregate';
import {
  assertClaimedOutboxInsert,
  assertRuntimeDeliveryAggregate,
  assertRuntimeDeliveryStateTransition,
  reconcileCorruptedRuntimeDeliveriesOnOpen,
  validateRuntimeDeliveryFields
} from './runtimeDeliveryAggregate';
import type { RuntimeAllocatedSequence, RuntimeChange, RuntimeCommitResult, SnapshotBarrier } from './contracts';
import type { ContentObjectMetadata } from './contentAddressedStore';
import { requireCasObjectIdentity, type CasObjectIdentity, type SynchronousCasByteAccess } from './casObjectAccess';
import { RuntimeSynchronousCasByteAccess } from './synchronousCasAccess';
import { preparedContentObjectSteps } from './contentObjectTransaction';
import { createConversationRuntimeWorkStatusProbe } from './conversationRuntimePendingWork';
import { executeConversationChildTaskSnapshot } from './childTaskFactsSnapshot';
import { readContextHandleEvidenceFrontier } from './contextHandleEvidenceFrontier';
import { readSelectedContextAuthoritySource } from './selectedContextAuthoritySource';
import { executeRuntimeContentUsage } from './runtimeContentUsage';
import { inventoryRelocatedWork } from './relocatedWorkInventory';
import {
  clearChildToolArgumentPreviewCache,
  ClientProjectionReadCaches,
  ConversationHistoryMessageCounts,
  deriveCommittedParentHandling,
  executeClientCollaborationHistoryPage,
  executeClientKeysetPage,
  executeClientProjectionSnapshot,
  executeClientVisibleMessageHistoryPage,
  executeConversationHistoryProjection,
  projectAnswerBridgeRecord,
  projectAnswerSubmissionRecord,
  projectChildExecutionActivityRecord,
  projectCollaborationMessageRecord,
  projectCompressionBlockRecord,
  projectConversationCommandReceiptRecord,
  projectConversationContextStatusRecord,
  projectConversationExecutionBoundaryRecord,
  projectConversationTaskListRecord,
  projectMessageWindowRecord,
  projectProcessRecord,
  projectQueuedTurnIntentRecord,
  projectTurnClientRecord,
  type ClientProjectionContentAccess
} from './clientProjection';
import {
  assertCurrentSchema,
  assertDatabaseBinding,
  configureReaderConnection,
  configureWriterConnection,
  initializeCurrentSchema,
  inspectDatabaseFoundation
} from './databaseSchema';
import {
  MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT,
  MODEL_STREAM_OUTPUT_DELTA_CHECKPOINT_LIMIT,
  MODEL_STREAM_TERMINAL_TAIL,
  type ChildConversationOriginCandidate,
  type ChildProcessCleanupMaterializationCandidate,
  type ColdRecoveryInventory,
  type ColdRecoveryInventoryInput,
  type ContextContentMaterializationSnapshot,
  type ContextMaterializationRecord,
  type ContextMaterializationSnapshot,
  type ContextModelSource,
  type ContextReminderAuthoritySource,
  type ConversationSubtreeInspectionSnapshot,
  type DatabaseWorkerData,
  type DatabaseWorkerDiagnostics,
  type DatabaseWorkerRequest,
  type DatabaseWorkerResponse,
  type DatabaseWorkerWriteLockTiming,
  type ExecutionLeaseFencePayload,
  type ExecutionLeaseRenewalInput,
  type ExecutionLeaseRenewalResult,
  type EffectReceiptReconciliationCandidate,
  type FinalOutputFenceReadBundle,
  type FinalOutputFenceReadInput,
  type ModelStreamActivityInput,
  type ModelStreamActivityResult,
  type ModelStreamEventCommitInput,
  type ModelStreamEventCommitResult,
  type ModelRequestCancelInput,
  type ModelRequestCancelResult,
  type ModelRequestOpenSocketGenerationInput,
  type ModelRequestOpenSocketGenerationResult,
  type ProcessOutputRegistrationMismatch,
  type RuntimeMaintenanceCommitResult,
  type RuntimeWalCheckpointResult,
  type SerializedWorkerError,
  type ToolFactsSnapshot
} from './databaseWorkerProtocol';
import {
  DOMAIN_REPOSITORIES,
  HISTORICAL_COPY_DOMAINS,
  assertRuntimeDomainUpdatePatch,
  type DomainRepository,
  type DomainRow,
  type EncodedRow,
  type RepositoryCheckpointPruneMutation,
  type RepositoryInsertMutation,
  type RepositoryListRead,
  type RepositoryMutation,
  type RepositoryRead,
  type RepositorySavepointOnError,
  type RepositoryTransactionStep
} from './repositories';
import {
  quote,
  requireEncodedId,
  requireNonNegativeIntegerString,
  requireRuntimeId,
  sqlText
} from './runtimeSqlRows';
import {
  attachRuntimeStatementCache,
  detachRuntimeStatementCache,
  prepareCached,
  prepareUncached
} from './runtimeStatementCache';
import { RUNTIME_DOMAIN_SCHEMAS } from './schema/domainManifest';

const CONTEXT_CAS_CACHE_MAX_ENTRIES = 4_096;
const CONTEXT_CAS_CACHE_MAX_BYTES = 32 * 1024 * 1024;

interface VerifiedContextCasCacheEntry {
  id: string;
  sha256: string;
  byteLength: bigint;
  storageKey: string;
  bytes: Buffer;
}

/**
 * Context materialization repeatedly reads immutable CAS objects while compiling adjacent model
 * rounds. Keep only verified bytes in a strict LRU budget so 1000-node histories do not issue 1000
 * filesystem reads on every round. Entries never cross a worker/RootBinding lifetime, and callers
 * receive copies in the packed transfer buffer rather than mutable cache Buffers.
 */
class VerifiedContextCasCache {
  private readonly entries = new Map<string, VerifiedContextCasCacheEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  /** Capture hits before a full-history scan admits misses that could evict later scan hits. */
  public readCached(metadata: DomainRow): Buffer | undefined {
    const identity = contextCasIdentity(metadata);
    const cached = this.entries.get(identity.id);
    if (!cached) return undefined;
    assertSameContextCasIdentity(cached, identity);
    this.entries.delete(identity.id);
    this.entries.set(identity.id, cached);
    this.hits += 1;
    return cached.bytes;
  }

  public read(metadata: DomainRow, access: SynchronousCasByteAccess): Buffer {
    const cached = this.readCached(metadata);
    if (cached !== undefined) return cached;
    const identity = contextCasIdentity(metadata);
    this.misses += 1;
    const bytes = access.readBytes(requireCasObjectIdentity(metadata));
    this.remember(identity, bytes);
    return bytes;
  }

  /**
   * Batch-reads all uncached objects in a single synchronous CAS batch call (one packed-store
   * file-identity fence and read transaction for the whole batch), while preserving existing hits
   * before admitting misses so a large chronological scan never evicts later scan hits.
   */
  public readMany(metadataList: readonly DomainRow[], access: RuntimeSynchronousCasByteAccess): Buffer[] {
    if (metadataList.length === 0) return [];
    const results = new Array<Buffer | undefined>(metadataList.length);
    const missIdentities: Array<Omit<VerifiedContextCasCacheEntry, 'bytes'>> = [];
    const missObjects: CasObjectIdentity[] = [];
    const missIndexById = new Map<string, number>();
    const missPositions: Array<{ resultIndex: number; missIndex: number }> = [];
    for (let index = 0; index < metadataList.length; index += 1) {
      const metadata = metadataList[index];
      const cached = this.readCached(metadata);
      if (cached !== undefined) {
        results[index] = cached;
        continue;
      }
      const identity = contextCasIdentity(metadata);
      let missIndex = missIndexById.get(identity.id);
      if (missIndex === undefined) {
        missIndex = missIdentities.length;
        missIndexById.set(identity.id, missIndex);
        missIdentities.push(identity);
        missObjects.push({
          sha256: identity.sha256,
          byte_length: identity.byteLength,
          storage_key: identity.storageKey
        });
      } else {
        const previous = missIdentities[missIndex];
        if (
          previous.sha256 !== identity.sha256
          || previous.byteLength !== identity.byteLength
          || previous.storageKey !== identity.storageKey
        ) {
          throw new Error(`ContentObject ${identity.id} metadata changed during one Runtime worker lifetime.`);
        }
      }
      missPositions.push({ resultIndex: index, missIndex });
    }
    if (missObjects.length > 0) {
      this.misses += missObjects.length;
      const fetched = access.readBytesBatch(missObjects);
      for (let index = 0; index < missIdentities.length; index += 1) {
        this.remember(missIdentities[index], fetched[index]);
      }
      for (const { resultIndex, missIndex } of missPositions) {
        results[resultIndex] = fetched[missIndex];
      }
    }
    return results as Buffer[];
  }

  private remember(identity: Omit<VerifiedContextCasCacheEntry, 'bytes'>, bytes: Buffer): void {
    if (bytes.length > CONTEXT_CAS_CACHE_MAX_BYTES) return;
    const existing = this.entries.get(identity.id);
    if (existing) {
      assertSameContextCasIdentity(existing, identity);
      this.entries.delete(identity.id);
      this.entries.set(identity.id, existing);
      return;
    }
    while (
      this.entries.size >= CONTEXT_CAS_CACHE_MAX_ENTRIES
      || this.totalBytes + bytes.length > CONTEXT_CAS_CACHE_MAX_BYTES
    ) {
      const oldestId = this.entries.keys().next().value as string | undefined;
      if (!oldestId) break;
      const oldest = this.entries.get(oldestId);
      this.entries.delete(oldestId);
      if (oldest) this.totalBytes -= oldest.bytes.length;
      this.evictions += 1;
    }
    const entry: VerifiedContextCasCacheEntry = { ...identity, bytes };
    this.entries.set(identity.id, entry);
    this.totalBytes += bytes.length;
  }

  public inspect(): DatabaseWorkerDiagnostics['contextCasCache'] {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      maxEntries: CONTEXT_CAS_CACHE_MAX_ENTRIES,
      maxBytes: CONTEXT_CAS_CACHE_MAX_BYTES,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions
    };
  }
}

/**
 * Writer-lock timing of one request. Only performance.now() stamps are taken inside the
 * transaction; nothing is written or sent until the response has been produced.
 */
interface RequestWriteLock {
  startedAtMs: number;
  acquiredAtMs?: number;
  releasedAtMs?: number;
  stage: DatabaseWorkerWriteLockTiming['stage'];
}

/** What one request measured; its response reports this and nothing another request measured. */
interface RequestMeasurement {
  writeLock?: RequestWriteLock;
}

/**
 * The request whose synchronous handling is running on this single-threaded worker, while it runs.
 * A response posted later (an online backup finishes after other requests ran) still reads the
 * measurement of its own request, never whatever another request left here.
 */
let measuringRequest: RequestMeasurement | undefined;

const port = requireParentPort();
const data = workerData as DatabaseWorkerData;
let casByteAccess: RuntimeSynchronousCasByteAccess | undefined;
let historyMessageCounts: ConversationHistoryMessageCounts;
let clientProjectionCaches: ClientProjectionReadCaches;

const SQLITE_BUSY_OR_LOCKED_RE = /^(SQLITE_BUSY|SQLITE_LOCKED)(?:_|$)/;
const OPEN_BUSY_RETRY_DELAYS_MS = [50, 150, 350, 750];
const openBusyWait = new Int32Array(new SharedArrayBuffer(4));

function requireCasByteAccess(): RuntimeSynchronousCasByteAccess {
  if (!casByteAccess) throw new Error('Runtime synchronous CAS byte access is not initialized.');
  return casByteAccess;
}

function isSqliteBusyOrLocked(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SQLITE_BUSY_OR_LOCKED_RE.test(code);
}

function withOpenSqliteBusyRetry<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (!isSqliteBusyOrLocked(error) || attempt >= OPEN_BUSY_RETRY_DELAYS_MS.length) throw error;
      Atomics.wait(openBusyWait, 0, 0, OPEN_BUSY_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

function safeClose(close: () => void): void {
  try {
    close();
  } catch {
    // Preserve the original failure while closing remaining open handles.
  }
}
const CLEAN_TERMINAL_PROCESS_LINK_DOMAINS = new Set<string>([
  'Conversation',
  'Process',
  'ProcessReceipt',
  'ProcessCompletionDispatch',
  'ProcessOutputChunk',
  'ProcessCompletionSourceLink',
  'Operation',
  'Attempt',
  'EffectIntent',
  'ChildInterruptionTurnLink',
  'ChildInterruptionProcessCleanup'
]);
const CLEAN_TERMINAL_PROCESS_LINK_CACHE_MAX_ENTRIES = 4_096;
const cleanTerminalProcessLinks = new Set<string>();
let cleanTerminalProcessLinksVersion: bigint | undefined;
let sharedContextCasCache: VerifiedContextCasCache | undefined;

const CHANGE_TOPOLOGY: ReadonlyMap<string, number> = (() => {
  const topology = new Map(DOMAIN_REPOSITORIES.all().map((repository, index) => [repository.schema.key, index]));
  topology.set('ConversationContextStatus', topology.size);
  topology.set('ConversationCommandReceipt', topology.size);
  topology.set('ChildExecutionActivity', topology.size);
  topology.set('ConversationTaskList', topology.size);
  topology.set('ConversationExecutionBoundary', topology.size);
  return topology;
})();

function clearTransactionChangeCapture(database: Database.Database): void {
  prepareCached(database, 'DELETE FROM temp.runtime_transaction_change').run();
  prepareCached(database, 'DELETE FROM temp.runtime_transaction_internal_domain_change').run();
}

/**
 * Bounded verified-CAS read capability handed to the client projection module. The worker keeps
 * ownership of the CAS root, digest verification and the context cache; projection never resolves
 * paths itself.
 */
const clientProjectionContent: ClientProjectionContentAccess = {
  readVerifiedBytes: (metadata) => {
    requireRuntimeId(metadata.id);
    const access = requireCasByteAccess();
    if (sharedContextCasCache) {
      return Buffer.from(sharedContextCasCache.read(metadata, access));
    }
    return access.readBytes(requireCasObjectIdentity(metadata));
  }
};

void start().catch((error) => {
  try {
    post({ type: 'fatal', error: serializeError(error) });
  } finally {
    process.exitCode = 1;
    port.close();
  }
});

async function start(): Promise<void> {
  if (data.mode === 'initialize') {
    await mkdir(data.binding.paths.casRootPath, { recursive: false });
    const database = new Database(toSqliteFilePath(data.binding.paths.databasePath), { fileMustExist: false, timeout: 5000 });
    try {
      configureWriterConnection(database);
      initializeCurrentSchema(database, data.binding);
    } finally {
      database.close();
    }
    post({ type: 'ready', workerThreadId: threadId, mode: data.mode });
    port.close();
    return;
  }

  let openedCasByteAccess: RuntimeSynchronousCasByteAccess | undefined;
  let openedWriter: Database.Database | undefined;
  let openedReader: Database.Database | undefined;
  try {
    openedCasByteAccess = new RuntimeSynchronousCasByteAccess(data.binding);
    casByteAccess = openedCasByteAccess;
    openedWriter = withOpenSqliteBusyRetry(() => new Database(toSqliteFilePath(data.binding.paths.databasePath), {
      fileMustExist: true,
      timeout: 5000
    }));
    withOpenSqliteBusyRetry(() => configureWriterConnection(openedWriter!));
    withOpenSqliteBusyRetry(() => assertCurrentSchema(openedWriter!, data.binding));
    if (data.maintenance !== true) {
      withOpenSqliteBusyRetry(() => reconcileCorruptedRuntimeDeliveriesOnOpen(openedWriter!));
    }
    withOpenSqliteBusyRetry(() => configureTransactionChangeCapture(openedWriter!));
    openedReader = withOpenSqliteBusyRetry(() => new Database(toSqliteFilePath(data.binding.paths.databasePath), {
      readonly: true,
      fileMustExist: true,
      timeout: 5000
    }));
    withOpenSqliteBusyRetry(() => configureReaderConnection(openedReader!));
    if (data.maintenance === true) configureMaintenanceConnections(openedWriter, openedReader);
  } catch (error) {
    safeClose(() => openedReader?.close());
    safeClose(() => openedWriter?.close());
    safeClose(() => openedCasByteAccess?.close());
    casByteAccess = undefined;
    throw error;
  }
  const writer = openedWriter;
  const reader = openedReader;
  // Prepared statements live exactly as long as these two connections of this worker.
  const writerStatements = attachRuntimeStatementCache(writer);
  const readerStatements = attachRuntimeStatementCache(reader);
  let commitSeq = 0n;
  let clientNavigation: Map<string, Record<string, unknown>> | undefined;
  let closed = false;
  /** The open maintenance transaction of a maintenance instance (see DatabaseWorkerData.maintenance). */
  let maintenance: MaintenanceTransaction | undefined;
  const contextCasCache = new VerifiedContextCasCache();
  sharedContextCasCache = contextCasCache;
  const attachmentScopeCache = new AttachmentProjectionScopeCache();
  const taskCards = new CurrentTurnTaskCardCache();
  clientProjectionCaches = new ClientProjectionReadCaches(writer);
  const postCommit = (result: RuntimeCommitResult): void => {
    taskCards.invalidate(result.changes);
    clientProjectionCaches.invalidateCommitChanges(result.changes);
    const changes = attachmentScopeCache.takeProjectionChanges();
    if (changes) result.attachmentProjectionChanges = changes;
    post({ type: 'commit', result });
  };
  historyMessageCounts = new ConversationHistoryMessageCounts(writer);
  let conversationRuntimeWorkCacheUsable = false;
  const conversationRuntimeWork = createConversationRuntimeWorkStatusProbe(reader, {
    hasQueuedTurnIntent: (conversationId) =>
      conversationRuntimeWorkCacheUsable
        ? clientProjectionCaches.hasQueuedTurnIntent(reader, conversationId)
        : Boolean(prepareCached(reader, `
            SELECT 1 FROM turn_intent
             WHERE conversation_id = @conversationId AND state = 'queued' AND turn_id IS NULL
             LIMIT 1
          `).get({ conversationId })),
    isCleanTerminalProcessLink: (cacheKey) =>
      conversationRuntimeWorkCacheUsable && cleanTerminalProcessLinks.has(cacheKey),
    markCleanTerminalProcessLink: (cacheKey) => {
      if (!conversationRuntimeWorkCacheUsable) return;
      if (cleanTerminalProcessLinks.size >= CLEAN_TERMINAL_PROCESS_LINK_CACHE_MAX_ENTRIES) {
        const oldest = cleanTerminalProcessLinks.keys().next().value;
        if (oldest !== undefined) cleanTerminalProcessLinks.delete(oldest);
      }
      cleanTerminalProcessLinks.add(cacheKey);
    }
  });

  post({ type: 'ready', workerThreadId: threadId, mode: data.mode });
  const requestQueue = new DatabaseWorkerRequestQueue((request: DatabaseWorkerRequest) => {
    if (closed) return;
    const receivedAtMs = Number.isFinite(request.metricEnqueuedAtMs)
      ? performance.now()
      : undefined;
    const measurement: RequestMeasurement = {};
    measuringRequest = measurement;
    const respond = (
      response: Extract<DatabaseWorkerResponse, { type: 'response' }>,
      transferList: readonly ArrayBuffer[] = []
    ) => postMeasuredResponse(response, request, receivedAtMs, measurement.writeLock, transferList);
    try {
      if (maintenance && MAINTENANCE_EXCLUSIVE_WRITES.has(request.kind)) {
        throw new Error(`A maintenance transaction is open on this Runtime database; ${request.kind} is refused until it ends.`);
      }
      if (request.kind.startsWith('maintenance') && data.maintenance !== true) {
        throw new Error('Maintenance transactions run only on a Runtime database opened for maintenance.');
      }
      // Maintenance/raw repair never shares reusable read proofs, including rollback paths.
      if (request.kind.startsWith('maintenance')) {
        attachmentScopeCache.clear();
        historyMessageCounts.clear();
        clientProjectionCaches.clear();
        cleanTerminalProcessLinks.clear();
        cleanTerminalProcessLinksVersion = undefined;
        clearChildToolArgumentPreviewCache(reader);
        clearChildToolArgumentPreviewCache(writer);
        taskCards.clear();
      }
      if (request.kind === 'maintenanceRepairHistory') {
        assertDatabaseBinding(writer, data.binding);
        const result = committedDurably(writer, () => repairHistoryTransaction(writer, request.input));
        commitSeq += 1n;
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'maintenanceBegin') {
        assertDatabaseBinding(writer, data.binding);
        maintenance = beginMaintenanceTransaction(writer);
        respond({ type: 'response', id: request.id, ok: true, result: null });
        return;
      }
      if (request.kind === 'maintenanceAppend') {
        const open = requireMaintenanceTransaction(maintenance);
        try {
          appendMaintenanceSteps(writer, open, request.steps, attachmentScopeCache);
        } catch (error) {
          // One source, one transaction: a failed chunk ends all of it.
          maintenance = undefined;
          rollbackMaintenanceTransaction(writer);
          throw error;
        }
        respond({ type: 'response', id: request.id, ok: true, result: null });
        return;
      }
      if (request.kind === 'maintenanceCommit') {
        const open = requireMaintenanceTransaction(maintenance);
        maintenance = undefined;
        const result = commitMaintenanceTransaction(writer, open, commitSeq + 1n);
        commitSeq += 1n;
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'maintenanceRollback') {
        const rolledBack = maintenance !== undefined;
        maintenance = undefined;
        if (rolledBack) rollbackMaintenanceTransaction(writer);
        respond({ type: 'response', id: request.id, ok: true, result: { rolledBack } });
        return;
      }
      if (request.kind === 'maintenanceCheckpoint') {
        if (maintenance) throw new Error('A WAL checkpoint cannot run while the maintenance transaction is open.');
        respond({ type: 'response', id: request.id, ok: true, result: checkpointWal(writer, 'TRUNCATE') });
        return;
      }
      if (request.kind === 'durabilityCheckpoint') {
        assertDatabaseBinding(writer, data.binding);
        respond({ type: 'response', id: request.id, ok: true, result: checkpointWal(writer, 'PASSIVE') });
        return;
      }
      if (request.kind === 'renewExecutionLease') {
        const result = executeExecutionLeaseRenewal(writer, request.input, commitSeq + 1n, attachmentScopeCache);
        if (result.commit) {
          commitSeq += 1n;
          postCommit(result.commit);
        }
        respond({ type: 'response', id: request.id, ok: true, result: result.renewal });
        return;
      }
      if (request.kind === 'transaction') {
        assertDatabaseBinding(writer, data.binding);
        const result = request.durable
          ? committedDurably(writer, () => executeTransaction(writer, request.steps, commitSeq + 1n, attachmentScopeCache))
          : executeTransaction(writer, request.steps, commitSeq + 1n, attachmentScopeCache);
        commitSeq += 1n;
        postCommit(result);
        // Only a reference: the host answers with the commit message's result (cloned once).
        respond({ type: 'response', id: request.id, ok: true, result: null, committed: result.commitSeq });
        return;
      }
      if (request.kind === 'mergeModelAggregates') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return readMergeModelAggregates(reader, request.ids);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'attachmentProjectionSegments' || request.kind === 'attachmentProjectionLinks') {
        const read = (cache?: AttachmentProjectionScopeCache) => request.kind === 'attachmentProjectionSegments'
          ? readAttachmentProjectionSegments(reader, request.conversationId, request.segmentIds, cache)
          : readAttachmentProjectionLinks(reader, request.revisionIds);
        const snapshot = request.kind === 'attachmentProjectionSegments' && data.maintenance !== true
          ? readAttachmentScopeSnapshot(reader, writer, attachmentScopeCache,
            () => assertDatabaseBinding(reader, data.binding), read)
          : reader.transaction(() => { assertDatabaseBinding(reader, data.binding); return read(); })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'nativePendingWork' || request.kind === 'nativeSteeringInFlight'
        || request.kind === 'nativeAdmittedProviderCallIds') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          if (request.kind === 'nativePendingWork') return readNativePendingWork(reader, request.input);
          if (request.kind === 'nativeSteeringInFlight') return readNativeSteeringInFlightSnapshot(reader, request.conversationId);
          return readNativeAdmittedProviderCallIds(reader, request.conversationId, request.segmentIds);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'activeModelRequests' || request.kind === 'modelRequestStopCandidates'
        || request.kind === 'currentConversationTurns' || request.kind === 'nativeSteeringReceipts') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          if (request.kind === 'activeModelRequests') return readActiveModelRequests(reader, request.turnId);
          if (request.kind === 'modelRequestStopCandidates') return readModelRequestStopCandidates(reader, request.turnId);
          if (request.kind === 'currentConversationTurns') return readCurrentConversationTurns(reader, request.conversationId, request.includeLatest);
          return readNativeSteeringReceiptFacts(reader, request.scope);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'snapshot') {
        const result = executeSnapshot(reader, request.reads, commitSeq);
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'snapshotAll') {
        const result = executeSnapshotAll(reader, request.read, commitSeq);
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'currentTurnTaskSnapshot') {
        const before = String(writer.pragma('data_version', { simple: true }));
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          const version = String(writer.pragma('data_version', { simple: true }));
          taskCards.synchronizeExternalVersion(version);
          // A peer commit during snapshot pinning is read normally but is not retained for reuse.
          return taskCards.read(reader, request.turnId, clientProjectionContent.readVerifiedBytes, before === version);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'toolFactsSnapshot') {
        const result = executeToolFactsSnapshot(reader, request.toolCallId, commitSeq);
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'contextHandleEvidenceFrontier') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return readContextHandleEvidenceFrontier(reader, request.conversationId);
        })();
        respond({ type: 'response', id: request.id, ok: true,
          result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'selectedContextAuthoritySource') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return readSelectedContextAuthoritySource(reader, request.input);
        })();
        respond({ type: 'response', id: request.id, ok: true,
          result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'conversationChildTaskSnapshot') {
        assertDatabaseBinding(reader, data.binding);
        const result = executeConversationChildTaskSnapshot(
          reader, request.conversationId, commitSeq, executeRead, clientProjectionContent.readVerifiedBytes, request.options
        );
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'childExecutionSnapshot' || request.kind === 'childExecutionList'
        || request.kind === 'childExecutionSubtreeSnapshot' || request.kind === 'childContinuationWaitFacts') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          if (request.kind === 'childExecutionSnapshot') return readChildExecutionSnapshot(reader, request.childExecutionId);
          if (request.kind === 'childExecutionList') return readChildExecutionList(reader, request.limit);
          if (request.kind === 'childContinuationWaitFacts') return readChildContinuationWaitFacts(reader, request.input);
          return readChildExecutionSubtreeFacts(reader, request.childExecutionId, request.includeDescendants);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'processOutputRegistrationMismatches') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeProcessOutputRegistrationMismatches(reader);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'effectReceiptReconciliationCandidates') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeEffectReceiptReconciliationCandidates(reader);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'childConversationOriginCandidates') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeChildConversationOriginCandidates(reader);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'childProcessCleanupMaterializationCandidates') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeChildProcessCleanupMaterializationCandidates(reader);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'contentUsage') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeRuntimeContentUsage(reader);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'relocatedWorkInventory') {
        // One read snapshot for all of its queries, like countDomainRows.
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return inventoryRelocatedWork(reader);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'conversationRuntimeWork') {
        const conversationId = requireRuntimeId(request.conversationId);
        const before = clientProjectionCaches.dataVersion();
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          const after = clientProjectionCaches.dataVersion();
          const synced = clientProjectionCaches.synchronizeSnapshot(before, after);
          if (before !== after || cleanTerminalProcessLinksVersion !== after) {
            cleanTerminalProcessLinks.clear();
          }
          cleanTerminalProcessLinksVersion = before === after ? after : undefined;
          conversationRuntimeWorkCacheUsable = synced && before === after;
          try {
            return conversationRuntimeWork(conversationId);
          } finally {
            conversationRuntimeWorkCacheUsable = false;
          }
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'contextMaterialization') {
        const result = executeContextMaterialization(reader, request.rootId, commitSeq);
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'contextContentMaterialization') {
        const knownIds = request.knownBodyContentObjectIds !== undefined
          ? new Set(request.knownBodyContentObjectIds.map(requireRuntimeId))
          : undefined;
        const content: ContextMaterializationContent = {
          cache: contextCasCache,
          bytes: new Map<string, Buffer>(),
          ...(knownIds !== undefined ? { knownIds, mustTransferIds: new Set<string>() } : {})
        };
        const structure = executeContextMaterialization(reader, request.rootId, commitSeq, content);
        const attached = attachContextContent(structure, content);
        respond({ type: 'response', id: request.id, ok: true, result: attached.result }, attached.transferList);
        return;
      }
      if (request.kind === 'modelStreamEvent') {
        assertDatabaseBinding(writer, data.binding);
        const result = executeModelStreamEvent(writer, request.input, commitSeq + 1n, attachmentScopeCache);
        if (result.commit) {
          commitSeq += 1n;
          postCommit(result.commit);
        }
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'modelStreamActivity') {
        assertDatabaseBinding(writer, data.binding);
        const result = executeModelStreamActivity(writer, request.input, commitSeq + 1n, attachmentScopeCache);
        if (result.commit) {
          commitSeq += 1n;
          postCommit(result.commit);
        }
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'cancelCurrentModelRequest') {
        assertDatabaseBinding(writer, data.binding);
        const result = executeCancelCurrentModelRequest(writer, request.input, commitSeq + 1n, attachmentScopeCache);
        if (result.commit) {
          commitSeq += 1n;
          postCommit(result.commit);
        }
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'openSocketGeneration') {
        assertDatabaseBinding(writer, data.binding);
        const result = executeOpenSocketGeneration(writer, request.input, commitSeq + 1n, attachmentScopeCache);
        if (result.opened) {
          commitSeq += 1n;
          postCommit(result.commit);
        }
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'finalOutputFenceRead') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeFinalOutputFenceRead(reader, request.input);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'coldRecoveryInventory') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeColdRecoveryInventory(reader, request.input);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'inspectConversationSubtree') {
        const snapshot = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeInspectConversationSubtree(reader, request.conversationId);
        })();
        respond({ type: 'response', id: request.id, ok: true, result: { snapshotCommitSeq: commitSeq.toString(), snapshot } });
        return;
      }
      if (request.kind === 'singleResponseMeasurement') {
        assertDatabaseBinding(reader, data.binding);
        const result = executeSingleResponseMeasurement(reader, clientProjectionContent, request.requestId, request.expectedIdentity);
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'clientProjectionSnapshot') {
        const beforeDataVersion = historyMessageCounts.dataVersion();
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeClientProjectionSnapshot(
            reader,
            request.activeConversationId,
            commitSeq,
            clientProjectionContent,
            historyMessageCounts,
            clientProjectionCaches,
            beforeDataVersion
          );
        })();
        // A later session's fresh snapshot must not erase changes still owed to older sessions.
        clientNavigation ??= new Map((result.snapshot.navigationSummary.conversations as Array<Record<string, unknown>>)
          .map(record => [String(record.id), record]));
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'clientNavigationChanges') {
        const beforeDataVersion = historyMessageCounts.dataVersion();
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeClientProjectionSnapshot(
            reader,
            null,
            commitSeq,
            clientProjectionContent,
            historyMessageCounts,
            clientProjectionCaches,
            beforeDataVersion
          );
        })();
        const records = result.snapshot.navigationSummary.conversations as Array<Record<string, unknown>>;
        const previous = clientNavigation;
        const stable = previous !== undefined && records.length === previous.size && records.every(record => previous.has(String(record.id)));
        clientNavigation = new Map(records.map(record => [String(record.id), record]));
        if (stable) {
          const changes = records.filter(record => !isDeepStrictEqual(record, previous.get(String(record.id))))
            .map(record => ({ domain: 'Conversation', kind: 'upsert' as const, id: String(record.id), record }));
          if (changes.length > 0) {
            commitSeq += 1n;
            post({ type: 'commit', result: { commitSeq: commitSeq.toString(), changes, allocatedSequences: [], observedExternal: true } });
          }
        }
        respond({ type: 'response', id: request.id, ok: true, result: stable });
        return;
      }
      if (request.kind === 'clientKeysetPage') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeClientKeysetPage(reader, request.input, clientProjectionContent);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'clientVisibleMessageHistoryPage') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeClientVisibleMessageHistoryPage(reader, request.input, clientProjectionContent);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'clientCollaborationHistoryPage') {
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeClientCollaborationHistoryPage(reader, request.input, clientProjectionContent);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'conversationHistoryProjection') {
        const beforeDataVersion = historyMessageCounts.dataVersion();
        const result = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return executeConversationHistoryProjection(reader, request.input, historyMessageCounts, beforeDataVersion);
        })();
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'countDomainRows') {
        const count = reader.transaction(() => {
          assertDatabaseBinding(reader, data.binding);
          return RUNTIME_DOMAIN_SCHEMAS.reduce((rows, schema) =>
            rows + Number(prepareCached(reader, `SELECT COUNT(*) FROM "${schema.table.replace(/"/g, '""')}"`, { rows: 'pluck' }).get() as bigint | number), 0);
        });
        respond({ type: 'response', id: request.id, ok: true, result: String(count()) });
        return;
      }
      if (request.kind === 'externalDataVersion') {
        assertDatabaseBinding(writer, data.binding);
        // SQLite changes this connection-local value only when another connection commits.
        // Reading it from the writer (rather than the separate reader) therefore excludes every
        // commit made by this RuntimeDatabase worker while still detecting other Extension Hosts.
        const result = BigInt(writer.pragma('data_version', { simple: true }) as number | bigint).toString();
        if (request.attachmentProjectionChanges !== undefined) {
          attachmentScopeCache.synchronizeExternal(BigInt(result),
            request.attachmentProjectionVersion === result ? request.attachmentProjectionChanges : null);
        }
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      if (request.kind === 'inspect') {
        assertDatabaseBinding(writer, data.binding);
        const result: DatabaseWorkerDiagnostics = {
          ...inspectDatabaseFoundation(writer),
          workerThreadId: threadId,
          hostBootId: data.hostBootId,
          writerConnectionCount: 1,
          readerConnectionCount: 1,
          readerJournalMode: String(reader.pragma('journal_mode', { simple: true })),
          readerForeignKeys: BigInt(reader.pragma('foreign_keys', { simple: true }) as number | bigint),
          readerBusyTimeoutMs: BigInt(reader.pragma('busy_timeout', { simple: true }) as number | bigint),
          currentCommitSeq: commitSeq.toString(),
          durableCommitCount,
          contextCasCache: contextCasCache.inspect(),
          attachmentScopeCache: attachmentScopeCache.inspect(),
          statementCache: {
            writer: writerStatements.inspect(),
            reader: readerStatements.inspect()
          }
        };
        respond({ type: 'response', id: request.id, ok: true, result });
        return;
      }
      assertDatabaseBinding(writer, data.binding);
      if (maintenance) {
        maintenance = undefined;
        rollbackMaintenanceTransaction(writer);
      }
      closed = true;
      requestQueue.close();
      attachmentScopeCache.clear();
      clientProjectionCaches.clear();
      cleanTerminalProcessLinks.clear();
      cleanTerminalProcessLinksVersion = undefined;
      clearChildToolArgumentPreviewCache(reader);
      clearChildToolArgumentPreviewCache(writer);
      taskCards.clear();
      detachRuntimeStatementCache(reader);
      detachRuntimeStatementCache(writer);
      casByteAccess?.close();
      casByteAccess = undefined;
      reader.close();
      writer.close();
      respond({ type: 'response', id: request.id, ok: true, result: null });
      port.close();
    } catch (error) {
      respond({ type: 'response', id: request.id, ok: false, error: serializeError(error) });
    } finally {
      measuringRequest = undefined;
    }
  });
  port.on('message', (request: DatabaseWorkerRequest) => requestQueue.enqueue(request));
}

function configureTransactionChangeCapture(database: Database.Database): void {
  database.exec(`
    CREATE TEMP TABLE IF NOT EXISTS runtime_transaction_change (
      sequence INTEGER PRIMARY KEY,
      domain TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('upsert', 'remove')),
      scope_json TEXT
    );
    CREATE TEMP TABLE IF NOT EXISTS runtime_transaction_internal_domain_change (
      domain TEXT PRIMARY KEY NOT NULL
    ) WITHOUT ROWID
  `);
  for (const schema of DOMAIN_REPOSITORIES.all().map((repository) => repository.schema)) {
    const domain = sqlText(schema.key);
    if (schema.client === 'none') {
      // One key per hidden domain, independent of how many private rows the transaction writes.
      // This complete invalidation lane is deliberately separate from projected Client Feed rows.
      for (const operation of ['insert', 'update', 'delete'] as const) {
        database.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${quote(`capture_internal_${schema.table}_${operation}`)}
          AFTER ${operation.toUpperCase()} ON ${quote(schema.table)} BEGIN
            INSERT OR IGNORE INTO runtime_transaction_internal_domain_change (domain) VALUES (${domain});
          END`);
      }
      continue;
    }
    for (const operation of ['insert', 'update', 'delete'] as const) {
      const row = operation === 'delete' ? 'OLD' : 'NEW';
      const kind = operation === 'delete' ? 'remove' : 'upsert';
      const scope = operation === 'delete' && CLIENT_STRUCTURAL_REMOVAL_DOMAINS.has(schema.key)
        || operation === 'update' && schema.key === 'Message' ? clientRemovalScopeSql(schema, row) : 'NULL';
      database.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS ${quote(`capture_${schema.table}_${operation}`)}
        ${operation === 'delete' ? 'BEFORE' : 'AFTER'} ${operation.toUpperCase()} ON ${quote(schema.table)}
        BEGIN
          INSERT INTO runtime_transaction_change (domain, id, kind, scope_json)
          VALUES (${domain}, ${row}.id, '${kind}', ${scope});
        END
      `);
    }
  }

  const taskOwnersForMessages = (messageIds: string): string => `
    INSERT INTO runtime_transaction_change (domain, id, kind)
    SELECT 'ConversationTaskList', turn.conversation_id, 'upsert'
      FROM tool_call_source_link AS source
      JOIN tool_call AS call ON call.id = source.tool_call_id
      JOIN turn ON turn.id = call.turn_id
     WHERE source.message_id IN (${messageIds})
       AND call.tool_name IN ('update_task_list', 'submit_plan');
  `;

  // Message 是独立事实，conversation membership/current revision 也是独立 Link。Link 改变时
  // 重新投影 Message 窗口记录；尚未组成完整窗口的 Message 只产生幂等 remove，不阻塞写事务。
  for (const relation of [
    { table: 'message_part_of_conversation', messageColumn: 'message_id' },
    { table: 'message_current_revision_link', messageColumn: 'message_id' }
  ]) {
    for (const operation of ['insert', 'update', 'delete'] as const) {
      const row = operation === 'delete' ? 'OLD' : 'NEW';
      const kind = operation === 'delete' ? 'remove' : 'upsert';
      const taskChange = relation.table === 'message_part_of_conversation'
        ? taskOwnersForMessages(operation === 'update' ? 'OLD.message_id, NEW.message_id' : `${row}.message_id`)
        : '';
      const relationSchema = DOMAIN_REPOSITORIES.all().find(repository => repository.schema.table === relation.table)!.schema;
      const scope = operation === 'delete' ? clientRemovalScopeSql(relationSchema, row) : 'NULL';
      database.exec(`
        CREATE TEMP TRIGGER ${quote(`capture_message_from_${relation.table}_${operation}`)}
        ${operation === 'delete' ? 'BEFORE' : 'AFTER'} ${operation.toUpperCase()} ON ${quote(relation.table)}
        BEGIN
          INSERT INTO runtime_transaction_change (domain, id, kind, scope_json)
          VALUES ('Message', ${row}.${quote(relation.messageColumn)}, '${kind}', ${scope});
          ${taskChange}
        END
      `);
    }
  }

  // Import provenance is its own retained relation. The card only needs a bounded existence
  // projection, refreshed atomically even when historical copy writes provenance in a later batch.
  database.exec(`CREATE TEMP TRIGGER capture_timeline_import_provenance
    AFTER INSERT ON timeline_import_provenance BEGIN
      INSERT INTO runtime_transaction_change (domain, id, kind)
        SELECT 'RuntimeDeliveryTimelineLink', NEW.receive_timeline_link_id, 'upsert' WHERE NEW.receive_timeline_link_id IS NOT NULL;
      INSERT INTO runtime_transaction_change (domain, id, kind)
        SELECT 'CollaborationSendTimelineLink', NEW.send_timeline_link_id, 'upsert' WHERE NEW.send_timeline_link_id IS NOT NULL;
    END`);

  // RuntimeDeliveryInputLink 本身不是客户端领域；它改变的是 RuntimeDelivery 的派生
  // parent_handling_state，因此在同一 commit 中重新投影对应 Delivery。
  for (const operation of ['insert', 'update'] as const) {
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_runtime_delivery_from_input_link_${operation}`)}
      AFTER ${operation.toUpperCase()} ON runtime_delivery_input_link
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        VALUES ('RuntimeDelivery', NEW.delivery_id, 'upsert');
      END
    `);
  }

  // ConversationContextHeadLink keeps its persisted client=none mapping. Its bounded current-root
  // summary is an independent derived view, captured transactionally like Message window and
  // RuntimeDelivery parent state without adding a second mutable authority.
  for (const operation of ['insert', 'update', 'delete'] as const) {
    const row = operation === 'delete' ? 'OLD' : 'NEW';
    const kind = operation === 'delete' ? 'remove' : 'upsert';
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_context_status_from_head_${operation}`)}
      AFTER ${operation.toUpperCase()} ON conversation_context_head_link
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        VALUES ('ConversationContextStatus', ${row}.id, '${kind}');
      END
      `);
  }

  // CommandReceipt remains an internal epoch domain. The Webview receives only this narrow,
  // conversation-scoped derived fact so a lost one-shot TurnInputResult can still converge from
  // the durable Feed. Internal/callback/recovery source keys are never projected.
  database.exec(`
    CREATE TEMP TRIGGER capture_conversation_command_receipt_insert
    AFTER INSERT ON command_receipt
    WHEN NEW.source_kind = 'command' AND NEW.conversation_id IS NOT NULL
    BEGIN
      INSERT INTO runtime_transaction_change (domain, id, kind)
      VALUES ('ConversationCommandReceipt', NEW.id, 'upsert');
    END
  `);

  // Child ToolCall/ModelRequest rows stay isolated from the parent Conversation feed. Instead,
  // changes to the active child generation re-project one bounded, non-authoritative activity row
  // keyed by ChildExecution. This gives the parent UI live progress without merging transcripts.
  for (const table of ['tool_call', 'model_request'] as const) {
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_child_activity_from_${table}_insert`)}
      AFTER INSERT ON ${quote(table)}
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        SELECT 'ChildExecutionActivity', membership.child_execution_id, 'upsert'
          FROM child_execution_turn_link AS membership
         WHERE membership.turn_id = NEW.turn_id;
      END
    `);
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_child_activity_from_${table}_update`)}
      AFTER UPDATE OF status ON ${quote(table)}
      WHEN OLD.status IS NOT NEW.status
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        SELECT 'ChildExecutionActivity', membership.child_execution_id, 'upsert'
          FROM child_execution_turn_link AS membership
         WHERE membership.turn_id = NEW.turn_id;
      END
    `);
  }
  for (const operation of ['insert', 'update'] as const) {
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_child_activity_from_execution_${operation}`)}
      AFTER ${operation.toUpperCase()} ON child_execution
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        VALUES ('ChildExecutionActivity', NEW.id, 'upsert');
      END
    `);
  }
  database.exec(`
    CREATE TEMP TRIGGER capture_child_activity_from_execution_delete
    AFTER DELETE ON child_execution
    BEGIN
      INSERT INTO runtime_transaction_change (domain, id, kind)
      VALUES ('ChildExecutionActivity', OLD.id, 'remove');
    END
  `);
  for (const operation of ['insert', 'update', 'delete'] as const) {
    const row = operation === 'delete' ? 'OLD' : 'NEW';
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_child_activity_from_active_turn_${operation}`)}
      AFTER ${operation.toUpperCase()} ON child_execution_active_turn_link
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        VALUES ('ChildExecutionActivity', ${row}.child_execution_id, 'upsert');
      END
    `);
  }

  // Task cards are independent of the live transcript window. Capture their committed owner
  // even when the ordered ToolOutcome writer has not caught up or a fork copied only the result.
  for (const table of ['operation', 'tool_outcome', 'tool_result_artifact', 'tool_call_source_link'] as const) {
    for (const operation of ['insert', 'update', 'delete'] as const) {
      const row = operation === 'delete' ? 'OLD' : 'NEW';
      const relevant = table === 'operation' || table === 'tool_outcome'
        ? `${row}.status = 'succeeded'`
        : table === 'tool_result_artifact' ? `${row}.role = 'no_effect_result'` : '1';
      database.exec(`
        CREATE TEMP TRIGGER ${quote(`capture_task_list_from_${table}_${operation}`)}
        AFTER ${operation.toUpperCase()} ON ${quote(table)}
        WHEN ${relevant}
        BEGIN
          INSERT INTO runtime_transaction_change (domain, id, kind)
          SELECT 'ConversationTaskList', turn.conversation_id, 'upsert'
            FROM tool_call AS call
            JOIN turn ON turn.id = call.turn_id
           WHERE call.id = ${row}.tool_call_id
             AND call.tool_name IN ('update_task_list', 'submit_plan')
             ${table === 'tool_result_artifact' ? '' : `AND EXISTS (SELECT 1 FROM tool_result_artifact
               WHERE tool_call_id = call.id AND role = 'no_effect_result')`};
        END
      `);
    }
  }
  database.exec(`
    CREATE TEMP TRIGGER capture_task_list_from_message_visibility
    AFTER UPDATE OF deleted_at ON message
    WHEN OLD.deleted_at IS NOT NEW.deleted_at
    BEGIN ${taskOwnersForMessages('NEW.id')} END;

    CREATE TEMP TRIGGER capture_task_list_from_call_delete
    AFTER DELETE ON tool_call
    WHEN OLD.tool_name IN ('update_task_list', 'submit_plan')
    BEGIN
      INSERT INTO runtime_transaction_change (domain, id, kind)
      SELECT 'ConversationTaskList', conversation_id, 'upsert' FROM turn WHERE id = OLD.turn_id;
    END;

    CREATE TEMP TRIGGER capture_task_list_from_turn_delete
    AFTER DELETE ON turn
    BEGIN
      INSERT INTO runtime_transaction_change (domain, id, kind)
      VALUES ('ConversationTaskList', OLD.conversation_id, 'upsert');
    END;
  `);

  // Only an active-generation transition changes these frozen display fields. Ordinary Turn
  // heartbeats and tool/model stream commits do not re-read authority documents.
  for (const operation of ['insert', 'update', 'delete'] as const) {
    const row = operation === 'delete' ? 'OLD' : 'NEW';
    const relevant = operation === 'update'
      ? "OLD.status <> NEW.status AND (OLD.status = 'active' OR NEW.status = 'active')"
      : `${row}.status = 'active'`;
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_execution_boundary_from_turn_${operation}`)}
      AFTER ${operation.toUpperCase()} ON turn
      WHEN ${relevant}
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        VALUES ('ConversationExecutionBoundary', ${row}.conversation_id, 'upsert');
      END
    `);
  }
  database.exec(`
    CREATE TEMP TRIGGER capture_execution_boundary_from_authority
    AFTER INSERT ON authority_snapshot
    BEGIN
      INSERT INTO runtime_transaction_change (domain, id, kind)
      SELECT 'ConversationExecutionBoundary', conversation_id, 'upsert'
        FROM turn WHERE id = NEW.turn_id AND status = 'active';
    END
  `);
  for (const operation of ['insert', 'update'] as const) {
    database.exec(`
      CREATE TEMP TRIGGER ${quote(`capture_execution_boundary_from_child_turn_${operation}`)}
      AFTER ${operation.toUpperCase()} ON child_execution_turn_link
      BEGIN
        INSERT INTO runtime_transaction_change (domain, id, kind)
        SELECT 'ConversationExecutionBoundary', child_conversation_id, 'upsert'
          FROM child_execution WHERE id = NEW.child_execution_id;
      END
    `);
  }
}

function readInternalChangedDomains(database: Database.Database): string[] {
  return prepareCached(database, 'SELECT domain FROM temp.runtime_transaction_internal_domain_change ORDER BY domain',
    { rows: 'pluck' }).all() as string[];
}

function readTransactionChanges(database: Database.Database): RuntimeChange[] {
  const rows = prepareCached(database, `
    SELECT current.sequence, current.domain, current.id, current.kind, latest.scopes_json
      FROM runtime_transaction_change AS current
      JOIN (
        SELECT domain, id, MAX(sequence) AS sequence,
               json_group_array(scope_json) FILTER (WHERE scope_json IS NOT NULL) AS scopes_json
          FROM runtime_transaction_change
         GROUP BY domain, id
      ) AS latest
        ON latest.sequence = current.sequence
     ORDER BY current.sequence
  `).all() as Array<{ sequence: bigint; domain: string; id: string; kind: 'upsert' | 'remove'; scopes_json: string }>;
  return rows
    .map(({ scopes_json, ...row }) => ({ ...row,
      ...(scopes_json !== '[]' ? { scope: mergeClientChangeScopes(JSON.parse(scopes_json) as string[]) } : {}) }))
    .map((row) => {
      if (row.domain === 'ConversationTaskList' || row.domain === 'ConversationExecutionBoundary') {
        if (!prepareCached(database, 'SELECT 1 FROM conversation WHERE id = ?').get(row.id)) {
          return { ...row, kind: 'remove' as const };
        }
        return { ...row, record: row.domain === 'ConversationTaskList'
          ? projectConversationTaskListRecord(database, row.id, clientProjectionContent)
          : projectConversationExecutionBoundaryRecord(database, row.id, clientProjectionContent) };
      }
      if (row.domain === 'ChildExecutionActivity') {
        if (row.kind === 'remove') return { ...row };
        const record = projectChildExecutionActivityRecord(database, row.id, clientProjectionContent);
        return record
          ? { ...row, kind: 'upsert' as const, record }
          : { ...row, kind: 'remove' as const };
      }
      if (row.kind === 'remove') return { ...row };
      if (row.domain === 'ConversationContextStatus') {
        return { ...row, record: projectConversationContextStatusRecord(database, row.id) };
      }
      if (row.domain === 'ConversationCommandReceipt') {
        return { ...row, record: projectConversationCommandReceiptRecord(database, row.id) };
      }
      if (row.domain === 'TurnIntent') {
        const projected = projectQueuedTurnIntentRecord(database, row.id);
        if (!projected) return { ...row, kind: 'remove' as const };
        return { ...row, record: projected };
      }
      if (row.domain === 'Turn') {
        return { ...row, record: projectTurnClientRecord(database, row.id, clientProjectionContent) };
      }
      if (row.domain === 'Message') {
        const projected = projectMessageWindowRecord(database, row.id, clientProjectionContent);
        if (!projected) return { ...row, kind: 'remove' as const };
        return { ...row, record: projected };
      }
      if (row.domain === 'CompressionBlock') {
        return { ...row, record: projectCompressionBlockRecord(database, row.id) };
      }
      if (row.domain === 'AnswerBridge') {
        return { ...row, record: projectAnswerBridgeRecord(database, row.id) };
      }
      if (row.domain === 'AnswerSubmission') {
        return { ...row, record: projectAnswerSubmissionRecord(database, row.id) };
      }
      if (row.domain === 'Process') {
        return { ...row, record: projectProcessRecord(database, row.id, clientProjectionContent) };
      }
      if (row.domain === 'CollaborationMessage') {
        return { ...row, record: projectCollaborationMessageRecord(database, row.id, clientProjectionContent) };
      }
      const repository = DOMAIN_REPOSITORIES.domain(row.domain);
      const raw = prepareCached(database, `SELECT * FROM ${quote(repository.schema.table)} WHERE id = ?`).get(row.id);
      if (!raw) throw new Error(`Committed upsert projection ${row.domain}/${row.id} is missing.`);
      let record = row.domain === 'ModelRequest'
        ? decodeModelRequestAggregateRow(row.id, raw as Record<string, unknown>)
        : repository.codec.decode(raw as Record<string, unknown>);
      if (row.domain === 'RuntimeDeliveryAnswerPresentation') record = projectAnswerPresentation(database, record);
      if (row.domain === 'RuntimeDeliveryTimelineLink' || row.domain === 'CollaborationSendTimelineLink') {
        record = projectTimelineLinkRecord(database, row.domain, record);
      }
      if (row.domain === 'RuntimeDelivery') {
        const link = prepareCached(database, `
          SELECT handled_at
            FROM runtime_delivery_input_link
           WHERE delivery_id = ?
        `).get(row.id) as { handled_at: string | null } | undefined;
        // This writer materialization runs before COMMIT, including changes captured from hidden
        // InputLink writes. Reuse its final rows for the aggregate instead of reading them again.
        validateRuntimeDeliveryFields(
          row.id, record.state, record.phase, record.target_turn_id, record.failure_reason, link !== undefined
        );
        record.parent_handling_state = deriveCommittedParentHandling(record, link ?? null);
      }
      return { ...row, record };
    })
    .sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'remove' ? -1 : 1;
      const leftOrder = CHANGE_TOPOLOGY.get(left.domain);
      const rightOrder = CHANGE_TOPOLOGY.get(right.domain);
      if (leftOrder === undefined || rightOrder === undefined) throw new Error('Runtime change references an unknown domain.');
      const dependencyOrder = left.kind === 'remove' ? rightOrder - leftOrder : leftOrder - rightOrder;
      if (dependencyOrder !== 0) return dependencyOrder;
      return left.sequence < right.sequence ? -1 : left.sequence > right.sequence ? 1 : 0;
    })
    .map(({ sequence: _sequence, ...change }) => change);
}

/**
 * Transactions this worker committed with synchronous = FULL in effect, read back right after their
 * commit (diagnostics: a test sees a durable commit that was not FULL, the second one as the first).
 */
let durableCommitCount = 0;

/**
 * One transaction whose commit is on disk when it returns: with synchronous = FULL (checked to be in
 * effect) SQLite syncs the WAL at that commit. The connection is back to NORMAL afterwards, also when
 * the transaction failed. Only this connection's pragma changes; no database file is opened here.
 */
function committedDurably<T>(database: Database.Database, commit: () => T): T {
  try {
    requireSynchronousFull(database, 'a durable transaction');
    const result = commit();
    if (synchronousLevel(database) === 2n) durableCommitCount += 1;
    return result;
  } finally {
    database.pragma('synchronous = NORMAL');
  }
}

/**
 * synchronous = FULL on this connection, read back. Never through the statement cache: SQLite applies
 * a setting PRAGMA when it compiles it and compiles the read form's answer in as a constant, so a
 * reused statement is correct only while SQLite happens to recompile it on every run.
 */
function requireSynchronousFull(database: Database.Database, purpose: string): void {
  database.pragma('synchronous = FULL');
  if (synchronousLevel(database) !== 2n) throw new Error(`SQLite synchronous = FULL is not in effect for ${purpose}.`);
}

function synchronousLevel(database: Database.Database): bigint {
  return BigInt(database.pragma('synchronous', { simple: true }) as number | bigint);
}

function casObjectVerificationKey(identity: CasObjectIdentity): string {
  return `${identity.sha256}:${identity.byte_length.toString()}:${identity.storage_key}`;
}

function collectCandidateCasObjects(steps: readonly RepositoryTransactionStep[], out: CasObjectIdentity[]): void {
  const repository = DOMAIN_REPOSITORIES.domain('ContentObject');
  for (const step of steps) {
    if (step.kind === 'savepoint') {
      collectCandidateCasObjects(step.steps, out);
      continue;
    }
    if (step.kind === 'insert' && step.domain === 'ContentObject') {
      try {
        const encoded = repository.codec.encodeInsert(step.row);
        out.push(requireCasObjectIdentity(encoded));
      } catch {
        // Leave malformed rows to fail inside executeMutation with their exact codec/invariant error.
      }
    }
  }
}

/**
 * Verifies immutable CAS objects before acquiring SQLite's BEGIN IMMEDIATE write lock so packed-CAS
 * contention cannot stall other windows on the main database lock. Any object that fails pre-check
 * stays unverified so transaction assertions, savepoint rollbacks and exact error precedence remain
 * intact inside executeSteps.
 */
function preVerifyTransactionCasObjects(steps: readonly RepositoryTransactionStep[]): Set<string> {
  const candidates: CasObjectIdentity[] = [];
  collectCandidateCasObjects(steps, candidates);
  const verified = new Set<string>();
  if (candidates.length === 0) return verified;
  const unique: CasObjectIdentity[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = casObjectVerificationKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  try {
    requireCasByteAccess().assertPublishedBatch(unique);
    for (const candidate of unique) verified.add(casObjectVerificationKey(candidate));
  } catch (error) {
    if (isSqliteBusyOrLocked(error)) throw error;
    // Unverified objects are re-checked after executeSteps if their inserts survive assertions/savepoints.
  }
  return verified;
}

function executeTransaction(
  database: Database.Database,
  steps: RepositoryTransactionStep[],
  nextCommitSeq: bigint,
  attachmentScopeCache: AttachmentProjectionScopeCache
): RuntimeCommitResult {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('Runtime transaction requires at least one Repository step.');
  const allocatedSequences: RuntimeAllocatedSequence[] = [];
  let changes: RuntimeChange[] = [];
  let internalChangedDomains: string[] = [];
  const preVerifiedCas = preVerifyTransactionCasObjects(steps);
  beginMeasuredWrite(database);

  try {
    clearTransactionChangeCapture(database);
    const pendingCasObjects: CasObjectIdentity[] = [];
    executeSteps(database, steps, allocatedSequences, attachmentScopeCache, pendingCasObjects);
    const unverifiedCasObjects = preVerifiedCas.size > 0
      ? pendingCasObjects.filter((identity) => !preVerifiedCas.has(casObjectVerificationKey(identity)))
      : pendingCasObjects;
    if (unverifiedCasObjects.length > 0) requireCasByteAccess().assertPublishedBatch(unverifiedCasObjects);
    changes = readTransactionChanges(database);
    assertChangedModelRequestAggregates(database, changes);
    internalChangedDomains = readInternalChangedDomains(database);
    commitMeasuredWrite(database);
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return { commitSeq: nextCommitSeq.toString(), changes, allocatedSequences, internalChangedDomains };
}

/** Exact-owner renewal and its clock decision share one SQLite linearization point. */
function executeExecutionLeaseRenewal(
  database: Database.Database,
  input: ExecutionLeaseRenewalInput,
  nextCommitSeq: bigint,
  attachmentScopeCache: AttachmentProjectionScopeCache
): { renewal: ExecutionLeaseRenewalResult; commit?: RuntimeCommitResult } {
  beginMeasuredWrite(database);
  try {
    assertDatabaseBinding(database, data.binding);
    // Preserve the generic transaction's inherited callback fence independently of its target.
    assertExecutionLeaseFence(database, input.executionFence);
    const turn = executeRead(database, DOMAIN_REPOSITORIES.domain('Turn').get(input.fence.turnId));
    const leases = executeRead(database, DOMAIN_REPOSITORIES.domain('ExecutionLease').list({
      where: { turn_id: input.fence.turnId }, limit: 2
    }));
    if (Array.isArray(turn) || !Array.isArray(leases)) throw new TypeError('Invalid renewal authority rows.');
    const renewal = decideExecutionLeaseRenewal(
      input, turn, leases, data.hostBootId, executionLeaseRenewalNow(input.clock)
    );
    if (!renewal.renewed) {
      database.exec('ROLLBACK');
      return { renewal };
    }
    clearTransactionChangeCapture(database);
    const allocatedSequences: RuntimeAllocatedSequence[] = [];
    const steps = [DOMAIN_REPOSITORIES.domain('ExecutionLease').update(input.fence.id, {
      expires_at: renewal.renewedExpiresAt
    })];
    executeSteps(database, steps, allocatedSequences, attachmentScopeCache);
    const changes = readTransactionChanges(database);
    const internalChangedDomains = readInternalChangedDomains(database);
    commitMeasuredWrite(database);
    return { renewal, commit: { commitSeq: nextCommitSeq.toString(), changes, allocatedSequences, internalChangedDomains } };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/** Requests refused while a maintenance transaction is open: every other writer entry point, the durability checkpoint too. */
const MAINTENANCE_EXCLUSIVE_WRITES: ReadonlySet<string> = new Set([
  'renewExecutionLease', 'transaction', 'modelStreamEvent', 'modelStreamActivity', 'cancelCurrentModelRequest', 'openSocketGeneration', 'maintenanceBegin', 'maintenanceRepairHistory', 'durabilityCheckpoint'
]);

/** Ids per page of a maintenance commit's aggregate check. */
const MAINTENANCE_AGGREGATE_PAGE = 256;

/**
 * A maintenance instance writes one transaction of any size (a whole historical source): small page
 * caches, and a TEMP table of the writer for what that transaction keeps across its appends (see
 * MaintenanceTransaction). Memory stays one chunk large however many rows the transaction writes.
 * (Runs from start(), before this module's later constants are initialized.)
 */
function configureMaintenanceConnections(writer: Database.Database, reader: Database.Database): void {
  // KiB per database file (SQLite's default here is 16 MiB). A growing transaction spills its pages
  // to the WAL, so the cache bounds the memory, not the size of the transaction.
  const pageCacheKib = 4096;
  for (const [database, schema] of [[writer, 'main'], [writer, 'temp'], [reader, 'main']] as const) {
    database.pragma(`${schema}.cache_size = -${pageCacheKib}`);
  }
  writer.exec(`
    CREATE TEMP TABLE runtime_maintenance_scratch (
      kind TEXT NOT NULL CHECK (kind IN ('model_request', 'turn', 'runtime_delivery', 'historical_copy')),
      id TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) WITHOUT ROWID
  `);
}

/**
 * One write transaction of a maintenance instance, open across requests. The ModelRequest aggregates
 * and Turns it touched (asserted once, at its commit) and the ModelRequests it inserted as historical
 * copies (a copied stream fact needs its request copied by the same transaction) are rows of
 * temp.runtime_maintenance_scratch, so they end with the transaction and follow its savepoints.
 * Allocated sequences are listed per append (a Message revision reference resolves within its
 * append) and counted across appends.
 */
interface MaintenanceTransaction {
  allocatedSequences: number;
  historicalCopies: HistoricalCopies;
  touched: TouchedRuntimeAggregates;
}

function requireMaintenanceTransaction(open: MaintenanceTransaction | undefined): MaintenanceTransaction {
  if (!open) throw new Error('No maintenance transaction is open on this Runtime database.');
  return open;
}

/**
 * BEGIN IMMEDIATE with synchronous = FULL (checked in effect; SQLite cannot change it inside a
 * transaction), so the commit is synced to disk when it returns. NORMAL again once it ends.
 */
function beginMaintenanceTransaction(database: Database.Database): MaintenanceTransaction {
  try {
    requireSynchronousFull(database, 'a maintenance transaction');
    beginMeasuredWrite(database);
  } catch (error) {
    if (database.inTransaction) database.exec('ROLLBACK');
    database.pragma('synchronous = NORMAL');
    throw error;
  }
  try {
    clearTransactionChangeCapture(database);
    database.exec('DELETE FROM temp.runtime_maintenance_scratch');
  } catch (error) {
    rollbackMaintenanceTransaction(database);
    throw error;
  }
  return {
    allocatedSequences: 0,
    historicalCopies: new MaintenanceHistoricalCopies(database),
    touched: maintenanceTouchedAggregates(database)
  };
}

/**
 * One chunk of steps under the ordinary insert invariants. Nothing reads a maintenance transaction's
 * change capture, so it is emptied after every chunk (temporary storage stays one chunk large).
 */
function appendMaintenanceSteps(
  database: Database.Database,
  open: MaintenanceTransaction,
  steps: RepositoryTransactionStep[],
  attachmentScopeCache: AttachmentProjectionScopeCache
): void {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('A maintenance append requires at least one Repository step.');
  const allocated: RuntimeAllocatedSequence[] = [];
  const pendingCasObjects: CasObjectIdentity[] = [];
  HISTORICAL_COPIES.set(allocated, open.historicalCopies);
  executeSteps(database, steps, allocated, attachmentScopeCache, pendingCasObjects);
  if (pendingCasObjects.length > 0) requireCasByteAccess().assertPublishedBatch(pendingCasObjects);
  collectMaintenanceRuntimeAggregates(database, steps, open.touched);
  clearTransactionChangeCapture(database);
  open.allocatedSequences += allocated.length;
}

/** Asserts every aggregate the transaction touched, then commits it durably (see beginMaintenanceTransaction). */
function commitMaintenanceTransaction(
  database: Database.Database,
  open: MaintenanceTransaction,
  nextCommitSeq: bigint
): RuntimeMaintenanceCommitResult {
  try {
    assertMaintenanceAggregates(database);
    database.exec('DELETE FROM temp.runtime_maintenance_scratch');
    clearTransactionChangeCapture(database);
    commitMeasuredWrite(database);
  } catch (error) {
    rollbackMaintenanceTransaction(database);
    throw error;
  }
  if (synchronousLevel(database) === 2n) durableCommitCount += 1;
  database.pragma('synchronous = NORMAL');
  return { commitSeq: nextCommitSeq.toString(), snapshotRequired: true, allocatedSequences: open.allocatedSequences };
}

function rollbackMaintenanceTransaction(database: Database.Database): void {
  try {
    if (database.inTransaction) database.exec('ROLLBACK');
  } finally {
    database.pragma('synchronous = NORMAL');
  }
}

/**
 * wal_checkpoint on the writer, outside any transaction: the WAL is synced, the frames no reader
 * still needs written back, and the database file synced once all are (`busy` 0, `checkpointed`
 * equal to `log`). PASSIVE neither waits nor takes the writer lock; TRUNCATE waits for readers and
 * writers (busy timeout) and also empties the WAL.
 */
function checkpointWal(database: Database.Database, mode: 'PASSIVE' | 'TRUNCATE'): RuntimeWalCheckpointResult {
  const row = prepareCached(database, `PRAGMA wal_checkpoint(${mode})`).get() as { busy: number | bigint; log: number | bigint; checkpointed: number | bigint };
  return { busy: Number(row.busy), log: Number(row.log), checkpointed: Number(row.checkpointed) };
}


function executeModelStreamEvent(
  database: Database.Database,
  input: ModelStreamEventCommitInput,
  nextCommitSeq: bigint,
  attachmentScopeCache: AttachmentProjectionScopeCache
): ModelStreamEventCommitResult {
  const modelRequestId = requireRuntimeId(input.modelRequestId);
  const checkpointId = requireRuntimeId(input.checkpointId);
  const attemptSeq = requirePositiveInteger(input.attemptSeq, 'ModelStreamEvent.attemptSeq');
  const socketGeneration = requirePositiveInteger(input.socketGeneration, 'ModelStreamEvent.socketGeneration');
  const streamSeq = requirePositiveInteger(input.streamSeq, 'ModelStreamEvent.streamSeq');
  if (!['output_delta', 'output_item_done', 'native_control', 'native_tool_call', 'partial_summary', 'terminal_summary'].includes(input.checkpointKind)) {
    throw new TypeError(`Unsupported ModelStream checkpoint kind: ${String(input.checkpointKind)}`);
  }
  if (typeof input.now !== 'string' || input.now.length === 0) throw new TypeError('ModelStreamEvent.now must be non-empty.');
  const preVerifySteps: RepositoryTransactionStep[] = [];
  if (input.contentInsert) preVerifySteps.push(input.contentInsert);
  for (const related of input.relatedContentObjects ?? []) {
    if (related.insert) preVerifySteps.push(related.insert);
  }
  const preVerifiedCas = preVerifySteps.length > 0
    ? preVerifyTransactionCasObjects(preVerifySteps)
    : new Set<string>();
  beginMeasuredWrite(database);
  try {
    clearTransactionChangeCapture(database);
    assertExecutionLeaseFence(database, input.executionFence);
    const requestRaw = prepareCached(database, 'SELECT * FROM model_request WHERE id = ?').get(modelRequestId);
    if (!requestRaw) throw new Error(`ModelRequest ${modelRequestId} does not exist.`);
    const request = DOMAIN_REPOSITORIES.codec('ModelRequest').decode(requestRaw as Record<string, unknown>);
    const existing = prepareCached(database,
      'SELECT model_request_id, attempt_seq, socket_generation, stream_seq, checkpoint_kind, content_object_id '
        + 'FROM model_stream_checkpoint WHERE id = ? LIMIT 1'
    ).get(checkpointId) as {
      model_request_id?: unknown;
      attempt_seq?: unknown;
      socket_generation?: unknown;
      stream_seq?: unknown;
      checkpoint_kind?: unknown;
      content_object_id?: unknown;
    } | undefined;
    if (existing) {
      if (
        existing.model_request_id !== modelRequestId
        || existing.attempt_seq !== attemptSeq
        || existing.socket_generation !== socketGeneration
        || existing.stream_seq !== streamSeq
        || existing.checkpoint_kind !== input.checkpointKind
        || existing.content_object_id !== input.contentObject.id
      ) {
        const error = new Error(`ModelStream checkpoint ${checkpointId} conflicts with an existing event identity.`) as Error & {
          code: string;
        };
        error.code = 'MODEL_STREAM_IDEMPOTENCY_CONFLICT';
        throw error;
      }
      database.exec('ROLLBACK');
      return {
        accepted: false,
        checkpointed: false,
        terminal: request.status === 'terminal',
        ignoredReason: 'duplicate'
      };
    }
    const fence = prepareCached(database,
      'SELECT id FROM model_stream_fence WHERE model_request_id = ? LIMIT 1'
    ).get(modelRequestId);
    const turn = prepareCached(database, 'SELECT status FROM turn WHERE id = ?').get(request.turn_id) as { status?: unknown } | undefined;
    if (fence || request.status === 'terminal' || turn?.status !== 'active') {
      database.exec('ROLLBACK');
      return { accepted: false, checkpointed: false, terminal: true, ignoredReason: 'terminal' };
    }
    if (request.status !== 'streaming') throw new Error(`ModelRequest ${modelRequestId} is not streaming.`);
    const identity = decodeModelStreamIdentity(request.stream_stats_json);
    if (identity.attemptSeq !== attemptSeq) {
      database.exec('ROLLBACK');
      return { accepted: false, checkpointed: false, terminal: false, ignoredReason: 'old-attempt' };
    }
    if (identity.socketGeneration !== socketGeneration) {
      database.exec('ROLLBACK');
      return { accepted: false, checkpointed: false, terminal: false, ignoredReason: 'old-socket-generation' };
    }
    if (input.checkpointKind === 'output_delta' || input.checkpointKind === 'output_item_done') {
      const checkpointCountRow = prepareCached(database, `
        SELECT COUNT(*) AS count,
               COALESCE(SUM(CASE WHEN checkpoint_kind = 'output_delta' THEN 1 ELSE 0 END), 0) AS output_delta_count
          FROM model_stream_checkpoint
         WHERE model_request_id = ? AND checkpoint_kind NOT IN ('native_control', 'native_tool_call')
      `).get(modelRequestId) as { count: bigint; output_delta_count: bigint };
      if (
        typeof checkpointCountRow.count !== 'bigint'
        || typeof checkpointCountRow.output_delta_count !== 'bigint'
      ) throw new Error('ModelStream checkpoint counts were not INTEGER values.');
      if (
        (input.checkpointKind === 'output_delta'
          && checkpointCountRow.output_delta_count >= BigInt(MODEL_STREAM_OUTPUT_DELTA_CHECKPOINT_LIMIT))
        || (input.checkpointKind === 'output_item_done'
          && checkpointCountRow.count >= BigInt(MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT))
      ) {
        database.exec('ROLLBACK');
        return {
          accepted: true,
          checkpointed: false,
          terminal: false,
          ignoredReason: 'checkpoint-capacity'
        };
      }
    }
    const contentId = requireRuntimeId(input.contentObject.id);
    assertPreparedContentInsert(input.contentObject, input.contentInsert);
    const relatedContentObjects = input.relatedContentObjects ?? [];
    if (relatedContentObjects.length > 0 && input.checkpointKind !== 'native_tool_call') {
      throw new TypeError('Only native tool-call checkpoints register frozen catalog dependencies.');
    }
    for (const related of relatedContentObjects) assertPreparedContentInsert(related.metadata, related.insert);
    const contentSteps: RepositoryTransactionStep[] = preparedContentObjectSteps([...relatedContentObjects, {
      metadata: input.contentObject as ContentObjectMetadata,
      ...(input.contentInsert ? { insert: input.contentInsert } : {})
    }], 'model_stream_content');
    const pendingCasObjects: CasObjectIdentity[] = [];
    executeSteps(database, contentSteps, [], attachmentScopeCache, pendingCasObjects);
    const unverifiedCasObjects = preVerifiedCas.size > 0
      ? pendingCasObjects.filter((identity) => !preVerifiedCas.has(casObjectVerificationKey(identity)))
      : pendingCasObjects;
    if (unverifiedCasObjects.length > 0) requireCasByteAccess().assertPublishedBatch(unverifiedCasObjects);
    const checkpoint = insertStreamFact(database, 'ModelStreamCheckpoint', {
      id: checkpointId,
      model_request_id: modelRequestId,
      attempt_seq: attemptSeq,
      socket_generation: socketGeneration,
      stream_seq: streamSeq,
      checkpoint_kind: input.checkpointKind,
      content_object_id: contentId,
      created_at: input.now
    });
    let completedIdentity: ModelStreamIdentity | undefined;
    if (input.checkpointKind === 'terminal_summary') {
      const terminalFenceId = requireRuntimeId(input.terminalFenceId);
      if (!input.terminalStats || typeof input.terminalStats !== 'object' || Array.isArray(input.terminalStats)) {
        throw new TypeError('Completed ModelStream event requires terminalStats.');
      }
      const terminalIdentity = decodeModelStreamIdentity(input.terminalStats);
      if (terminalIdentity.attemptSeq !== attemptSeq || terminalIdentity.socketGeneration !== socketGeneration) {
        throw new Error('Completed ModelStream terminalStats do not match the active stream identity.');
      }
      const { operation, attempt } = readCurrentModelRequestOperation(database, modelRequestId, attemptSeq);
      const terminalFence = insertStreamFact(database, 'ModelStreamFence', {
        id: terminalFenceId,
        model_request_id: modelRequestId,
        attempt_seq: attemptSeq,
        socket_generation: socketGeneration,
        terminal_stream_seq: streamSeq,
        outcome: 'completed',
        created_at: input.now
      });
      executeMutation(database, DOMAIN_REPOSITORIES.domain('Attempt').update(String(attempt.id), {
        status: 'completed', updated_at: input.now, completed_at: input.now
      }), [], attachmentScopeCache, { row: attempt });
      executeMutation(database, DOMAIN_REPOSITORIES.domain('Operation').update(String(operation.id), {
        status: 'completed', updated_at: input.now
      }), [], attachmentScopeCache, { row: operation });
      executeMutation(database, DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
        status: 'terminal',
        terminal_state: 'completed',
        usage_json: input.usage,
        stream_stats_json: input.terminalStats,
        updated_at: input.now
      }), [], attachmentScopeCache, { row: request, identity, nextIdentity: terminalIdentity });
      executeMutation(database, DOMAIN_REPOSITORIES.domain('ModelStreamCheckpoint').pruneAfterTerminalFence(
        modelRequestId,
        attemptSeq,
        socketGeneration,
        checkpointId
      ), [], attachmentScopeCache, undefined, { fence: terminalFence, checkpoint });
      completedIdentity = terminalIdentity;
    } else {
      if (input.terminalFenceId !== null || input.terminalStats !== null || input.usage !== null) {
        throw new TypeError('Non-terminal ModelStream event cannot carry terminal facts.');
      }
    }
    const changes = readTransactionChanges(database);
    if (completedIdentity) {
      assertChangedModelRequestAggregates(database, changes, { modelRequestId, identity: completedIdentity });
    }
    const internalChangedDomains = readInternalChangedDomains(database);
    commitMeasuredWrite(database);
    const commit: RuntimeCommitResult = {
      commitSeq: nextCommitSeq.toString(),
      changes,
      internalChangedDomains,
      allocatedSequences: []
    };
    return {
      accepted: true,
      checkpointed: true,
      terminal: input.checkpointKind === 'terminal_summary',
      commit
    };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function executeModelStreamActivity(
  database: Database.Database,
  input: ModelStreamActivityInput,
  nextCommitSeq: bigint,
  attachmentScopeCache: AttachmentProjectionScopeCache
): ModelStreamActivityResult {
  const modelRequestId = requireRuntimeId(input.modelRequestId);
  const attemptSeq = requirePositiveInteger(input.attemptSeq, 'ModelStreamActivity.attemptSeq');
  const socketGeneration = requirePositiveInteger(input.socketGeneration, 'ModelStreamActivity.socketGeneration');
  const streamSeq = requirePositiveInteger(input.streamSeq, 'ModelStreamActivity.streamSeq');
  if (!Number.isSafeInteger(input.observedAt) || input.observedAt <= 0) {
    throw new TypeError('ModelStreamActivity.observedAt must be a positive safe integer.');
  }
  if (typeof input.now !== 'string' || input.now.length === 0) {
    throw new TypeError('ModelStreamActivity.now must be non-empty.');
  }
  beginMeasuredWrite(database);
  try {
    clearTransactionChangeCapture(database);
    assertExecutionLeaseFence(database, input.executionFence);
    const requestRaw = prepareCached(database, 'SELECT * FROM model_request WHERE id = ?').get(modelRequestId);
    if (!requestRaw) throw new Error(`ModelRequest ${modelRequestId} does not exist.`);
    const request = DOMAIN_REPOSITORIES.codec('ModelRequest').decode(requestRaw as Record<string, unknown>);
    const fence = prepareCached(database,
      'SELECT id FROM model_stream_fence WHERE model_request_id = ? LIMIT 1'
    ).get(modelRequestId);
    const turn = prepareCached(database, 'SELECT status FROM turn WHERE id = ?').get(request.turn_id) as { status?: unknown } | undefined;
    if (fence || request.status === 'terminal' || turn?.status !== 'active') {
      database.exec('ROLLBACK');
      return { accepted: false, terminal: true };
    }
    if (request.status !== 'streaming') {
      database.exec('ROLLBACK');
      return { accepted: false, terminal: false };
    }
    const identity = decodeModelStreamIdentity(request.stream_stats_json);
    if (identity.attemptSeq !== attemptSeq || identity.socketGeneration !== socketGeneration) {
      database.exec('ROLLBACK');
      return { accepted: false, terminal: false };
    }
    const stats = request.stream_stats_json as Record<string, unknown>;
    const previousSeq = optionalDecimalInteger(stats.lastStreamSeq, 'lastStreamSeq') ?? 0n;
    const previousAt = optionalPositiveInteger(stats.lastStreamEventAt, 'lastStreamEventAt') ?? 0;
    const nextSeq = streamSeq > previousSeq ? streamSeq : previousSeq;
    const nextAt = input.observedAt > previousAt ? input.observedAt : previousAt;
    if (nextSeq === previousSeq && nextAt === previousAt) {
      database.exec('ROLLBACK');
      return { accepted: false, terminal: false };
    }
    executeMutation(database, DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
      status: 'streaming',
      stream_stats_json: {
        ...stats,
        lastStreamSeq: nextSeq.toString(),
        lastStreamEventAt: nextAt
      },
      updated_at: input.now
    }), [], attachmentScopeCache, { row: request, identity });
    const changes = readTransactionChanges(database);
    const internalChangedDomains = readInternalChangedDomains(database);
    commitMeasuredWrite(database);
    return {
      accepted: true,
      terminal: false,
      commit: { commitSeq: nextCommitSeq.toString(), changes, allocatedSequences: [], internalChangedDomains }
    };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function executeCancelCurrentModelRequest(
  database: Database.Database,
  input: ModelRequestCancelInput,
  nextCommitSeq: bigint,
  attachmentScopeCache: AttachmentProjectionScopeCache
): ModelRequestCancelResult {
  const modelRequestId = requireRuntimeId(input.modelRequestId);
  if (typeof input.terminalState !== 'string' || input.terminalState.length === 0) {
    throw new TypeError('ModelRequest cancellation terminalState must be non-empty.');
  }
  if (typeof input.now !== 'string' || input.now.length === 0) {
    throw new TypeError('ModelRequest cancellation time must be non-empty.');
  }
  beginMeasuredWrite(database);
  try {
    clearTransactionChangeCapture(database);
    assertExecutionLeaseFence(database, input.executionFence);
    const requestRaw = prepareCached(database, 'SELECT * FROM model_request WHERE id = ?').get(modelRequestId);
    if (!requestRaw) throw new Error(`ModelRequest ${modelRequestId} does not exist.`);
    const request = DOMAIN_REPOSITORIES.codec('ModelRequest').decode(requestRaw as Record<string, unknown>);
    const identity = decodeModelStreamIdentity(request.stream_stats_json);
    if (request.status === 'terminal') {
      database.exec('ROLLBACK');
      return {
        cancelled: false,
        terminalState: typeof request.terminal_state === 'string' ? request.terminal_state : null,
        attemptSeq: identity.attemptSeq.toString(),
        socketGeneration: identity.socketGeneration.toString()
      };
    }
    const fence = prepareCached(database,
      'SELECT id FROM model_stream_fence WHERE model_request_id = ? LIMIT 1'
    ).get(modelRequestId);
    if (fence) throw new Error(`Active ModelRequest ${modelRequestId} unexpectedly has a terminal fence.`);
    const { operation, attempt } = readCurrentModelRequestOperation(database, modelRequestId, identity.attemptSeq);
    executeMutation(database, DOMAIN_REPOSITORIES.domain('Attempt').update(String(attempt.id), {
      status: 'cancelled', updated_at: input.now, completed_at: input.now
    }), [], attachmentScopeCache, { row: attempt });
    executeMutation(database, DOMAIN_REPOSITORIES.domain('Operation').update(String(operation.id), {
      status: 'cancelled', updated_at: input.now
    }), [], attachmentScopeCache, { row: operation });
    executeMutation(database, DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
      status: 'terminal', terminal_state: input.terminalState, updated_at: input.now
    }), [], attachmentScopeCache, { row: request, identity });
    const changes = readTransactionChanges(database);
    assertChangedModelRequestAggregates(database, changes, { modelRequestId, identity });
    const internalChangedDomains = readInternalChangedDomains(database);
    commitMeasuredWrite(database);
    const commit: RuntimeCommitResult = {
      commitSeq: nextCommitSeq.toString(),
      changes,
      internalChangedDomains,
      allocatedSequences: []
    };
    return {
      cancelled: true,
      terminalState: input.terminalState,
      attemptSeq: identity.attemptSeq.toString(),
      socketGeneration: identity.socketGeneration.toString(),
      commit
    };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function executeOpenSocketGeneration(
  database: Database.Database,
  input: ModelRequestOpenSocketGenerationInput,
  nextCommitSeq: bigint,
  attachmentScopeCache: AttachmentProjectionScopeCache
): ModelRequestOpenSocketGenerationResult {
  const modelRequestId = requireRuntimeId(input.modelRequestId);
  const attemptSeq = requirePositiveInteger(input.attemptSeq, 'ModelRequestOpenSocketGeneration.attemptSeq');
  if (typeof input.now !== 'string' || input.now.length === 0) {
    throw new TypeError('ModelRequestOpenSocketGeneration.now must be non-empty.');
  }
  if (!input.expectedStats || typeof input.expectedStats !== 'object' || Array.isArray(input.expectedStats)) {
    throw new TypeError('ModelRequestOpenSocketGeneration.expectedStats must be an object.');
  }
  beginMeasuredWrite(database);
  try {
    clearTransactionChangeCapture(database);
    assertExecutionLeaseFence(database, input.executionFence);
    const requestRaw = prepareCached(database, 'SELECT * FROM model_request WHERE id = ?').get(modelRequestId);
    if (!requestRaw) throw new Error(`ModelRequest ${modelRequestId} does not exist.`);
    const request = DOMAIN_REPOSITORIES.codec('ModelRequest').decode(requestRaw as Record<string, unknown>);
    const fence = prepareCached(database,
      'SELECT id FROM model_stream_fence WHERE model_request_id = ? LIMIT 1'
    ).get(modelRequestId);
    if (request.status === 'terminal' || fence) {
      database.exec('ROLLBACK');
      return { opened: false, reason: 'terminal' };
    }
    const turnId = requireRuntimeId(request.turn_id);
    const turn = prepareCached(database, 'SELECT status FROM turn WHERE id = ?').get(turnId) as { status?: unknown } | undefined;
    if (!turn) throw new Error(`Turn ${turnId} does not exist.`);
    if (turn.status !== 'active') {
      database.exec('ROLLBACK');
      return { opened: false, reason: 'turn_not_active' };
    }
    const identity = decodeModelStreamIdentity(request.stream_stats_json);
    const currentStats = request.stream_stats_json as Record<string, unknown>;
    const expected = input.expectedStats;
    const matchesExpected = identity.attemptSeq === attemptSeq
      && currentStats.attemptSeq === expected.attemptSeq
      && currentStats.socketGeneration === expected.socketGeneration
      && currentStats.retryReason === expected.retryReason
      && currentStats.retryMaxAttempts === expected.retryMaxAttempts
      && currentStats.retryDelayMs === expected.retryDelayMs
      && currentStats.retryNotBeforeAt === expected.retryNotBeforeAt
      && currentStats.retryConfiguredDelayMs === expected.retryConfiguredDelayMs
      && currentStats.retryProviderDelayMs === expected.retryProviderDelayMs
      && currentStats.retryForced === expected.retryForced;
    if (!matchesExpected) {
      database.exec('ROLLBACK');
      return { opened: false, reason: 'identity_changed' };
    }
    const nextSocketGeneration = identity.socketGeneration + 1n;
    const nextStats: Record<string, unknown> = {
      ...currentStats,
      socketGeneration: nextSocketGeneration.toString()
    };
    delete nextStats.retryNotBeforeAt;
    delete nextStats.retryDelayMs;
    delete nextStats.retryConfiguredDelayMs;
    delete nextStats.retryProviderDelayMs;
    delete nextStats.retryForced;
    delete nextStats.lastStreamSeq;
    delete nextStats.lastStreamEventAt;
    const nextIdentity = decodeModelStreamIdentity(nextStats);
    const { operation, attempt } = readCurrentModelRequestOperation(database, modelRequestId, attemptSeq);
    const allocatedSequences: RuntimeAllocatedSequence[] = [];
    executeMutation(database, DOMAIN_REPOSITORIES.domain('Attempt').update(String(attempt.id), {
      status: 'running',
      updated_at: input.now
    }), allocatedSequences, attachmentScopeCache, { row: attempt });
    executeMutation(database, DOMAIN_REPOSITORIES.domain('Operation').update(String(operation.id), {
      status: 'running',
      updated_at: input.now
    }), allocatedSequences, attachmentScopeCache, { row: operation });
    executeMutation(database, DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
      status: 'streaming',
      stream_stats_json: nextStats,
      updated_at: input.now
    }), allocatedSequences, attachmentScopeCache, { row: request, identity, nextIdentity });
    const changes = readTransactionChanges(database);
    assertChangedModelRequestAggregates(database, changes, { modelRequestId, identity: nextIdentity });
    const internalChangedDomains = readInternalChangedDomains(database);
    commitMeasuredWrite(database);
    return {
      opened: true,
      attemptSeq: attemptSeq.toString(),
      socketGeneration: nextSocketGeneration.toString(),
      stats: nextStats,
      commit: {
        commitSeq: nextCommitSeq.toString(),
        changes,
        allocatedSequences,
        internalChangedDomains
      }
    };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/** Locate the two mutable rows once; their states belong to this fixed writer transaction. */
function readCurrentModelRequestOperation(
  database: Database.Database,
  modelRequestId: string,
  attemptSeq: bigint
): { operation: DomainRow; attempt: DomainRow } {
  const current = prepareCached(database, `
    SELECT operation.id AS operation_id, operation.status AS operation_status,
           attempt.id AS attempt_id, attempt.status AS attempt_status
      FROM operation
      LEFT JOIN attempt ON attempt.operation_id = operation.id AND attempt.attempt_seq = ?
     WHERE operation.owner_kind = 'model_request' AND operation.owner_id = ?
     LIMIT 1
  `).get(attemptSeq, modelRequestId) as {
    operation_id: string; operation_status: string;
    attempt_id: string | null; attempt_status: string | null;
  } | undefined;
  if (!current) throw new Error(`ModelRequest ${modelRequestId} has no Operation.`);
  if (current.attempt_id === null) throw new Error(`ModelRequest ${modelRequestId} has no current attempt ${attemptSeq}.`);
  // The full final aggregate still proves exactly one Operation and checks every prior Attempt.
  return {
    operation: { id: current.operation_id, status: current.operation_status, owner_kind: 'model_request' },
    attempt: { id: current.attempt_id, status: current.attempt_status, owner_kind: 'model_request' }
  };
}

function assertExecutionLeaseFence(
  database: Database.Database,
  fence: ExecutionLeaseFencePayload | undefined
): void {
  if (!fence) return;
  const id = requireRuntimeId(fence.id);
  const conversationId = requireRuntimeId(fence.conversationId);
  const turnId = requireRuntimeId(fence.turnId);
  const ownerId = requireRuntimeId(fence.ownerId);
  const hostBootId = requireRuntimeId(fence.hostBootId);
  const generation = requirePositiveInteger(fence.generation, 'ExecutionLeaseFence.generation');
  const row = prepareCached(database,
    'SELECT 1 AS present FROM execution_lease '
      + 'WHERE id = ? AND conversation_id = ? AND turn_id = ? AND owner_id = ? '
      + 'AND host_boot_id = ? AND generation = ? LIMIT 1'
  ).get(id, conversationId, turnId, ownerId, hostBootId, generation);
  if (row) return;
  const error = new Error(`ExecutionLease ${id} generation ${generation} no longer authorizes this write.`) as Error & {
    code: string;
  };
  error.code = 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
  throw error;
}

function requirePositiveInteger(value: unknown, label: string): bigint {
  if (typeof value !== 'bigint' || value <= 0n) throw new TypeError(`${label} must be a positive SQLite INTEGER.`);
  return value;
}

const COMPRESSION_SOURCE_CHUNK_SIZES = [64, 32, 16, 8, 4, 2, 1] as const;
const COMPRESSION_SOURCE_CHUNK_SQL: ReadonlyMap<number, string> = new Map(
  COMPRESSION_SOURCE_CHUNK_SIZES.map((size) => [
    size,
    `INSERT INTO "compression_block_source" ("id", "compression_block_id", "segment_id", "position", "created_at") VALUES ${Array(size).fill('(?, ?, ?, ?, ?)').join(', ')}`
  ])
);

function isChunkableCompressionSourceInsert(step: RepositoryTransactionStep): step is RepositoryInsertMutation {
  return step.kind === 'insert'
    && step.domain === 'CompressionBlockSource'
    && !step.allocateSequence
    && !step.allocateTimelinePosition
    && !step.allocateImportedTimelineSequence
    && !step.messageRevisionSequenceReferenceId
    && !step.initialExecutionLeaseDuration;
}

function executeCompressionBlockSourceInsertBatch(
  database: Database.Database,
  mutations: readonly RepositoryInsertMutation[],
  attachmentScopeCache: AttachmentProjectionScopeCache
): void {
  const repository = DOMAIN_REPOSITORIES.domain('CompressionBlockSource');
  if (!repository.schema.mutations.includes('insert')) {
    throw new Error(`${repository.name} does not allow insert.`);
  }
  const encodedRows: Array<{ mutation: RepositoryInsertMutation; encoded: EncodedRow }> = [];
  let encodeFailure: { error: unknown } | undefined;
  for (const mutation of mutations) {
    try {
      const encoded = repository.codec.encodeInsert(mutation.row);
      requireEncodedId(encoded.id, repository.schema.codec);
      encodedRows.push({ mutation, encoded });
    } catch (error) {
      encodeFailure = { error };
      break;
    }
  }
  let offset = 0;
  while (offset < encodedRows.length) {
    const remaining = encodedRows.length - offset;
    const chunkSize = COMPRESSION_SOURCE_CHUNK_SIZES.find((size) => size <= remaining) ?? 1;
    const params: unknown[] = [];
    for (let index = 0; index < chunkSize; index += 1) {
      const entry = encodedRows[offset + index]!;
      historyMessageCounts.beforeMutation(entry.mutation);
      clientProjectionCaches.beforeMutation(entry.mutation);
      attachmentScopeCache.beforeMutation(entry.mutation, entry.encoded);
      params.push(
        entry.encoded.id,
        entry.encoded.compression_block_id,
        entry.encoded.segment_id,
        entry.encoded.position,
        entry.encoded.created_at
      );
    }
    prepareCached(database, COMPRESSION_SOURCE_CHUNK_SQL.get(chunkSize)!).run(...params);
    offset += chunkSize;
  }
  if (encodeFailure) throw encodeFailure.error;
}

function executeSteps(
  database: Database.Database,
  steps: RepositoryTransactionStep[],
  allocatedSequences: RuntimeAllocatedSequence[],
  attachmentScopeCache: AttachmentProjectionScopeCache,
  pendingCasObjects?: CasObjectIdentity[]
): void {
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (isChunkableCompressionSourceInsert(step) && index + 1 < steps.length && isChunkableCompressionSourceInsert(steps[index + 1]!)) {
      let end = index + 2;
      while (end < steps.length && isChunkableCompressionSourceInsert(steps[end]!)) end += 1;
      executeCompressionBlockSourceInsertBatch(
        database,
        steps.slice(index, end) as RepositoryInsertMutation[],
        attachmentScopeCache
      );
      index = end - 1;
      continue;
    }
    if (step.kind === 'assertForkMessageCopies') {
      visitForkMessageCopyAssertions(step, assertion =>
        executeAssertion(database, assertion.domain, assertion.id, assertion.where));
      continue;
    }
    if (step.kind === 'copyForkMessages') {
      // Preserve generic mutation codecs, FK/trigger semantics and scope-cache invalidation.
      visitForkMessageCopyInserts(step, insert =>
        executeMutation(database, insert, allocatedSequences, attachmentScopeCache, undefined, undefined, pendingCasObjects));
      continue;
    }
    if (step.kind === 'ensureContextSequenceNodes') {
      executeContextSequenceNodeBatch(database, step);
      continue;
    }
    if (step.kind === 'assert') {
      executeAssertion(database, step.domain, step.id, step.where, step.decoded);
      continue;
    }
    if (step.kind === 'assertAll') {
      executeAssertAll(database, step.domain, step.where, step.expected);
      continue;
    }
    if (step.kind === 'assertNone') {
      executeAssertNone(database, step.domain, step.where);
      continue;
    }
    if (step.kind === 'assertExactIds') {
      executeAssertExactIds(database, step.domain, step.where, step.expectedIds, step.collaborationBacklog === true);
      continue;
    }
    if (step.kind === 'assertCollaborationCapacity') {
      DOMAIN_REPOSITORIES.domain(step.domain).assertCollaborationCapacity(step.rootConversationId, step.maximum);
      if (collaborationActiveChildCount(database, step.rootConversationId) >= BigInt(step.maximum)) {
        throw Object.assign(new Error('TurnRepository transaction collaboration capacity assertion failed.'),
          { code: 'RUNTIME_TRANSACTION_ASSERTION_FAILED' });
      }
      continue;
    }
    if (step.kind !== 'savepoint') {
      executeMutation(database, step, allocatedSequences, attachmentScopeCache, undefined, undefined, pendingCasObjects);
      continue;
    }
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(step.name)) throw new Error(`Invalid savepoint name: ${step.name}`);
    const marker = quote(step.name);
    const sequenceCount = allocatedSequences.length;
    const historicalCount = historicalCopiesOf(allocatedSequences).mark();
    const notificationCount = notificationAcceptancesOf(allocatedSequences).length;
    const casObjectCount = pendingCasObjects?.length ?? 0;
    database.exec(`SAVEPOINT ${marker}`);
    try {
      executeSteps(database, step.steps, allocatedSequences, attachmentScopeCache, pendingCasObjects);
      database.exec(`RELEASE SAVEPOINT ${marker}`);
    } catch (error) {
      database.exec(`ROLLBACK TO SAVEPOINT ${marker}`);
      database.exec(`RELEASE SAVEPOINT ${marker}`);
      allocatedSequences.length = sequenceCount;
      historicalCopiesOf(allocatedSequences).truncate(historicalCount);
      notificationAcceptancesOf(allocatedSequences).length = notificationCount;
      if (pendingCasObjects) pendingCasObjects.length = casObjectCount;
      if (!matchesSavepointContinuation(error, step.onError)) throw error;
    }
  }
}

/**
 * ModelRequests inserted as historical copies by the running transaction, keyed by that
 * transaction's own allocated-sequence list (one per transaction, rolled back with its savepoints;
 * a maintenance transaction registers its one set for the list of every append).
 */
const HISTORICAL_COPIES = new WeakMap<RuntimeAllocatedSequence[], HistoricalCopies>();
const NOTIFICATION_ACCEPTANCES = new WeakMap<RuntimeAllocatedSequence[], string[]>();
function notificationAcceptancesOf(transaction: RuntimeAllocatedSequence[]): string[] {
  let ids = NOTIFICATION_ACCEPTANCES.get(transaction);
  if (!ids) NOTIFICATION_ACCEPTANCES.set(transaction, ids = []);
  return ids;
}


interface HistoricalCopies {
  has(id: string): boolean;
  add(id: string): void;
  /** Where a savepoint starts; truncate(mark) after its ROLLBACK TO forgets what it added. */
  mark(): number;
  truncate(mark: number): void;
}

class TransactionHistoricalCopies implements HistoricalCopies {
  private readonly requests = new Set<string>();
  private readonly order: string[] = [];

  public has(id: string): boolean {
    return this.requests.has(id);
  }

  public add(id: string): void {
    this.requests.add(id);
    this.order.push(id);
  }

  public mark(): number {
    return this.order.length;
  }

  public truncate(length: number): void {
    while (this.order.length > length) this.requests.delete(this.order.pop()!);
  }
}

/** A maintenance transaction's copies, rows of its TEMP scratch table: a savepoint's ROLLBACK TO removes its own. */
class MaintenanceHistoricalCopies implements HistoricalCopies {
  public constructor(private readonly database: Database.Database) {}

  public has(id: string): boolean {
    return prepareCached(this.database,
      "SELECT 1 FROM temp.runtime_maintenance_scratch WHERE kind = 'historical_copy' AND id = ?"
    ).get(id) !== undefined;
  }

  public add(id: string): void {
    prepareCached(this.database, "INSERT INTO temp.runtime_maintenance_scratch (kind, id) VALUES ('historical_copy', ?)").run(id);
  }

  public mark(): number {
    return 0;
  }

  public truncate(): void {
    // SQLite rolled the savepoint's rows back already.
  }
}

function historicalCopiesOf(transaction: RuntimeAllocatedSequence[]): HistoricalCopies {
  let copies = HISTORICAL_COPIES.get(transaction);
  if (!copies) HISTORICAL_COPIES.set(transaction, copies = new TransactionHistoricalCopies());
  return copies;
}

function executeAssertion(
  database: Database.Database,
  domain: string,
  id: string,
  where: DomainRow,
  decoded?: true
): void {
  const repository = DOMAIN_REPOSITORIES.domain(domain);
  const jsonColumns = decoded
    ? repository.schema.columns.filter(column => column.json && Object.prototype.hasOwnProperty.call(where, column.name))
    : [];
  // Decoded assertions carry JSON values already obtained through the codec. Compare those
  // structures directly rather than stringify them for SQL only to parse them back immediately.
  if (decoded) repository.codec.validateWhere(where);
  const jsonNames = decoded ? new Set(jsonColumns.map(column => column.name)) : undefined;
  const encoded = repository.codec.encodeWhere(jsonNames
    ? Object.fromEntries(Object.entries(where).filter(([name]) => !jsonNames.has(name)))
    : where);
  const predicates = ['id = @__id'];
  const parameters: EncodedRow & { __id: string } = { __id: requireRuntimeId(id) };
  for (const [name, value] of Object.entries(encoded)) {
    if (name === 'id') throw new Error(`${repository.name} assertion id must be supplied separately.`);
    if (value === null) predicates.push(`${quote(name)} IS NULL`);
    else {
      predicates.push(`${quote(name)} = @${name}`);
      parameters[name] = value;
    }
  }
  let matched: unknown;
  if (decoded) {
    // The merge planner compares codec-decoded values: JSON text formatting and key order are
    // not differences. Keep ordinary SQL assertions unchanged for every other caller.
    const raw = prepareCached(database,
      `SELECT * FROM ${quote(repository.schema.table)} WHERE ${predicates.join(' AND ')} LIMIT 1`
    ).get(parameters);
    const current = raw ? repository.codec.decode(raw as Record<string, unknown>) : undefined;
    matched = current && jsonColumns
      .every(column => isDeepStrictEqual(current[column.name], where[column.name]));
  } else {
    matched = prepareCached(database,
      `SELECT 1 AS matched FROM ${quote(repository.schema.table)} WHERE ${predicates.join(' AND ')} LIMIT 1`
    ).get(parameters);
  }
  if (!matched) {
    const error = new Error(`${repository.name} transaction assertion failed for ${id}.`) as Error & { code: string };
    error.code = 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
    throw error;
  }
}

function executeAssertAll(
  database: Database.Database,
  domain: string,
  where: DomainRow,
  expected: DomainRow
): void {
  const repository = DOMAIN_REPOSITORIES.domain(domain);
  const encodedWhere = repository.codec.encodeWhere(where);
  const encodedExpected = repository.codec.encodeWhere(expected);
  if (Object.keys(encodedExpected).length === 0) throw new Error(`${repository.name} assertAll requires expected fields.`);
  const predicates: string[] = [];
  const violations: string[] = [];
  const parameters: EncodedRow = {};
  for (const [name, value] of Object.entries(encodedWhere)) {
    if (value === null) predicates.push(`${quote(name)} IS NULL`);
    else {
      const parameter = `where_${name}`;
      predicates.push(`${quote(name)} = @${parameter}`);
      parameters[parameter] = value;
    }
  }
  for (const [name, value] of Object.entries(encodedExpected)) {
    if (value === null) violations.push(`${quote(name)} IS NOT NULL`);
    else {
      const parameter = `expected_${name}`;
      violations.push(`(${quote(name)} IS NULL OR ${quote(name)} != @${parameter})`);
      parameters[parameter] = value;
    }
  }
  const sql = `SELECT id FROM ${quote(repository.schema.table)}`
    + `${predicates.length ? ` WHERE ${predicates.join(' AND ')} AND (${violations.join(' OR ')})` : ` WHERE ${violations.join(' OR ')}`}`
    + ' LIMIT 1';
  const violating = prepareCached(database, sql).get(parameters) as { id?: unknown } | undefined;
  if (violating) {
    const error = new Error(`${repository.name} transaction assertAll failed for ${String(violating.id)}.`) as Error & { code: string };
    error.code = 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
    throw error;
  }
}

/**
 * Deliveries of collaboration messages other than completion replies: the inbound backlog a
 * cross-conversation send is capped by. Unrelated Process or answer deliveries never enter it.
 */
const COLLABORATION_BACKLOG_PREDICATE = 'EXISTS (SELECT 1 FROM runtime_inbox_item AS inbox'
  + ' JOIN collaboration_message_source_link AS source ON source.message_id = inbox.source_id'
  + ' WHERE inbox.id = runtime_delivery.inbox_item_id AND inbox.source_kind = \'collaboration_message\''
  + ' AND source.source_kind <> \'completion\')';

/**
 * Starts at active child Turns, so historical team size never determines the read size. UNION
 * terminates malformed ancestry cycles. Every active lineage must end in exactly one root;
 * unresolved lineage fails closed, and a known other team's malformed members stay isolated.
 * This same scalar query is the preparation read and the writer-side admission authority.
 */
const COLLABORATION_ACTIVE_CHILD_COUNT_SQL = `
  WITH RECURSIVE active_children AS (
    SELECT running.id AS turn_id, running.conversation_id
    FROM turn AS running JOIN child_execution AS child ON child.child_conversation_id = running.conversation_id
    WHERE running.status = 'active'
  ), lineage(turn_id, conversation_id) AS (
    SELECT turn_id, conversation_id FROM active_children
    UNION
    SELECT lineage.turn_id, parent_turn.conversation_id FROM lineage
    JOIN child_execution AS child ON child.child_conversation_id = lineage.conversation_id
    JOIN child_execution_parent_link AS parent ON parent.child_execution_id = child.id
    JOIN turn AS parent_turn ON parent_turn.id = parent.parent_turn_id
  ), roots AS (
    SELECT lineage.turn_id, lineage.conversation_id FROM lineage
    WHERE NOT EXISTS (SELECT 1 FROM child_execution AS child WHERE child.child_conversation_id = lineage.conversation_id)
  )
  SELECT
    (SELECT COUNT(*) FROM roots WHERE conversation_id = @root) AS active_count,
    (EXISTS (SELECT 1 FROM conversation WHERE id = @root)
      AND NOT EXISTS (SELECT 1 FROM child_execution WHERE child_conversation_id = @root)) AS root_valid,
    (SELECT COUNT(*) FROM active_children AS active
      WHERE (EXISTS (SELECT 1 FROM roots WHERE roots.turn_id = active.turn_id AND roots.conversation_id = @root)
        OR NOT EXISTS (SELECT 1 FROM roots WHERE roots.turn_id = active.turn_id))
      AND ((SELECT COUNT(*) FROM roots WHERE roots.turn_id = active.turn_id) <> 1
        OR (SELECT COUNT(*) FROM active_children AS sibling WHERE sibling.conversation_id = active.conversation_id) <> 1
        OR EXISTS (
          SELECT 1 FROM lineage
          JOIN child_execution AS child ON child.child_conversation_id = lineage.conversation_id
          LEFT JOIN child_execution_parent_link AS parent ON parent.child_execution_id = child.id
          LEFT JOIN turn AS parent_turn ON parent_turn.id = parent.parent_turn_id
          LEFT JOIN child_execution AS parent_child ON parent_child.id = parent.parent_child_execution_id
          WHERE lineage.turn_id = active.turn_id AND (parent.id IS NULL OR parent_turn.id IS NULL
            OR (parent.parent_child_execution_id IS NOT NULL
              AND parent_child.child_conversation_id IS NOT parent_turn.conversation_id))
        ))) AS invalid_count`;

function collaborationActiveChildCount(database: Database.Database, rootConversationId: string): bigint {
  const root = requireRuntimeId(rootConversationId);
  const row = prepareCached(database, COLLABORATION_ACTIVE_CHILD_COUNT_SQL).get({ root }) as {
    active_count: bigint; root_valid: bigint; invalid_count: bigint;
  };
  if (row.root_valid !== 1n || row.invalid_count !== 0n) {
    throw new Error('Collaboration capacity requires a valid root and complete, acyclic child Turn ancestry.');
  }
  return row.active_count;
}

/** A bounded roster query; each selected member is independently authorized by its ancestry. */
const COLLABORATION_ROSTER_PREDICATE = `EXISTS (
  WITH RECURSIVE ancestors(conversation_id) AS (
    SELECT child_execution.child_conversation_id
    UNION
    SELECT parent_turn.conversation_id FROM ancestors
    JOIN child_execution AS ancestor_child ON ancestor_child.child_conversation_id = ancestors.conversation_id
    JOIN child_execution_parent_link AS parent ON parent.child_execution_id = ancestor_child.id
    JOIN turn AS parent_turn ON parent_turn.id = parent.parent_turn_id
  ) SELECT 1 FROM ancestors WHERE conversation_id = @__collaboration_root
)`;

function executeAssertExactIds(
  database: Database.Database,
  domain: string,
  where: DomainRow,
  expectedIds: readonly string[],
  collaborationBacklog: boolean
): void {
  const repository = DOMAIN_REPOSITORIES.domain(domain);
  const encoded = repository.codec.encodeWhere(where);
  const { predicates, parameters } = whereClause(encoded);
  if (predicates.length === 0) throw new Error(`${repository.name} assertExactIds requires predicates.`);
  if (collaborationBacklog) {
    if (repository.schema.key !== 'RuntimeDelivery') throw new TypeError('Collaboration backlog scope is only valid for RuntimeDelivery.');
    predicates.push(COLLABORATION_BACKLOG_PREDICATE);
  }
  const actualIds = (prepareCached(database,
    `SELECT id FROM ${quote(repository.schema.table)} WHERE ${predicates.join(' AND ')} ORDER BY id ASC`
  ).all(parameters) as Array<{ id: unknown }>).map((row) => requireRuntimeId(row.id));
  const expected = [...expectedIds].map(requireRuntimeId).sort();
  if (
    actualIds.length !== expected.length
    || actualIds.some((id, index) => id !== expected[index])
  ) {
    const error = new Error(`${repository.name} transaction assertExactIds failed.`) as Error & { code: string };
    error.code = 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
    throw error;
  }
}

function executeAssertNone(database: Database.Database, domain: string, where: DomainRow): void {
  const repository = DOMAIN_REPOSITORIES.domain(domain);
  const encoded = repository.codec.encodeWhere(where);
  const { predicates, parameters } = whereClause(encoded);
  if (predicates.length === 0) throw new Error(`${repository.name} assertNone requires predicates.`);
  const matched = prepareCached(database,
    `SELECT id FROM ${quote(repository.schema.table)} WHERE ${predicates.join(' AND ')} LIMIT 1`
  ).get(parameters) as { id?: unknown } | undefined;
  if (matched) {
    const error = new Error(`${repository.name} transaction assertNone failed for ${String(matched.id)}.`) as Error & { code: string };
    error.code = 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
    throw error;
  }
}

const CAPTURED_ANSWER_PRESENTATIONS = new WeakSet<object>();

interface RuntimeTransitionSnapshot {
  row: DomainRow;
  identity?: ModelStreamIdentity;
  nextIdentity?: ModelStreamIdentity;
}

interface InsertedModelStreamFacts {
  fence: DomainRow;
  checkpoint: DomainRow;
}

function executeMutation(
  database: Database.Database,
  mutation: RepositoryMutation,
  allocatedSequences: RuntimeAllocatedSequence[],
  attachmentScopeCache: AttachmentProjectionScopeCache,
  currentState?: RuntimeTransitionSnapshot,
  insertedStreamFacts?: InsertedModelStreamFacts,
  pendingCasObjects?: CasObjectIdentity[]
): void {
  const repository = DOMAIN_REPOSITORIES.domain(mutation.domain);
  const schema = repository.schema;
  const mutationKind = mutation.kind === 'deleteWhere' || mutation.kind === 'pruneModelStreamCheckpoints'
    ? 'delete'
    : mutation.kind;
  if (!schema.mutations.includes(mutationKind)) {
    throw new Error(`${schema.repository} does not allow ${mutationKind}.`);
  }

  // Removing proofs before SQL is safe even when the transaction/savepoint rolls back.
  // Inserts use their final encoded segment identity below.
  historyMessageCounts.beforeMutation(mutation);
  clientProjectionCaches.beforeMutation(mutation);
  if (CLEAN_TERMINAL_PROCESS_LINK_DOMAINS.has(mutation.domain)) {
    cleanTerminalProcessLinks.clear();
  }
  if (mutation.kind !== 'insert') attachmentScopeCache.beforeMutation(mutation);
  if (mutation.kind === 'pruneModelStreamCheckpoints') {
    executeCheckpointPrune(database, mutation, insertedStreamFacts);
  } else if (mutation.kind === 'insert') {
    const historicalCopy = mutation.historicalCopy === true;
    if (schema.key === 'RuntimeDeliveryAnswerPresentation') {
      if (!historicalCopy && !CAPTURED_ANSWER_PRESENTATIONS.has(mutation)) {
        throw new TypeError('Answer presentation is captured only inside its acceptance transaction.');
      }
      assertAnswerPresentation(database, mutation.row);
    }
    if ((mutation.acceptedInputContentObjectId !== undefined || mutation.acceptedAnswerNotice !== undefined) && (schema.key !== 'RuntimeDeliveryTimelineLink'
      || mutation.row.acceptance_kind !== 'input' || historicalCopy || !mutation.allocateTimelinePosition)) {
      throw new TypeError('Projected input identity is restricted to ordinary model-input acceptance.');
    }
    if (historicalCopy && !HISTORICAL_COPY_DOMAINS.includes(schema.key)) {
      throw new Error(`${schema.key} does not permit historical copy inserts.`);
    }
    if ((schema.key === 'ModelStreamCheckpoint' || schema.key === 'ModelStreamFence') && !historicalCopy) {
      throw new Error(`${schema.key} insert is limited to the fixed writer modelStreamEvent operation.`);
    }
    if (schema.key === 'ModelStreamCheckpoint' || schema.key === 'ModelStreamFence') {
      // Stream facts are copied only together with their terminal request, as one historical copy
      // (a Conversation fork, a historical data-set merge, a data-root relocation bulk copy): never
      // appended to an existing request.
      if (!historicalCopiesOf(allocatedSequences).has(String(mutation.row.model_request_id))) {
        throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), `Historical ${schema.key} copy requires its ModelRequest to be copied in the same transaction.`);
      }
    }
    if (schema.key === 'ModelStreamCheckpoint') {
      const request = prepareCached(database, 'SELECT status FROM model_request WHERE id = ?').get(mutation.row.model_request_id) as {
        status?: unknown;
      } | undefined;
      if (request?.status !== 'terminal') {
        throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'Historical ModelStreamCheckpoint copy requires its ModelRequest to be terminal.');
      }
    }
    if (schema.key === 'RuntimeDeliveryTimelineLink' || schema.key === 'CollaborationSendTimelineLink') {
      if (mutation.allocateSequence || mutation.messageRevisionSequenceReferenceId || mutation.initialExecutionLeaseDuration
        || (historicalCopy ? mutation.allocateTimelinePosition !== undefined || mutation.acceptedInputContentObjectId !== undefined
          : mutation.allocateTimelinePosition !== true || mutation.allocateImportedTimelineSequence !== undefined)) {
        throw new TypeError('Ordinary exchange acceptance requires the writer allocator; only historical copies may supply coordinates.');
      }
    }
    if (schema.key === 'TimelineImportProvenance') {
      if (!historicalCopy || mutation.allocateSequence || mutation.allocateTimelinePosition || mutation.allocateImportedTimelineSequence
        || (mutation.row.receive_timeline_link_id === null) === (mutation.row.send_timeline_link_id === null)
        || typeof mutation.row.source_exchange_seq !== 'bigint' || mutation.row.source_exchange_seq < 1n) {
        throw new TypeError('Timeline import provenance requires exactly one typed historical link and its source sequence.');
      }
    }
    const allocatedRow = mutation.allocateSequence
      ? allocateNextSequence(database, repository, mutation)
      : mutation.allocateImportedTimelineSequence ? allocateHistoricalTimelineImport(database, mutation)
        : allocateTimelinePosition(database, mutation);
    let row = resolveMessageRevisionSequenceReference(allocatedRow, mutation, allocatedSequences);
    if (mutation.initialExecutionLeaseDuration) {
      if (schema.key !== 'ExecutionLease' || historicalCopy || mutation.allocateSequence
        || mutation.messageRevisionSequenceReferenceId) {
        throw new TypeError('Initial lease duration is restricted to ordinary ExecutionLease inserts.');
      }
      const turn = executeRead(database, DOMAIN_REPOSITORIES.domain('Turn').get(String(row.turn_id)));
      if (Array.isArray(turn)) throw new TypeError('Invalid initial lease Turn.');
      row = initialExecutionLeaseRow(row, mutation.initialExecutionLeaseDuration, data.hostBootId, turn);
    }
    if (schema.key === 'ModelRequest') {
      if (historicalCopy) {
        if (row.status !== 'terminal' || row.terminal_state === null) {
          throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'Fork copy ModelRequest must be terminal with a terminal_state.');
        }
      } else if (row.status !== 'prepared' || row.terminal_state !== null) {
        throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'ModelRequest insert must start prepared and non-terminal.');
      }
      decodeModelStreamIdentity(row.stream_stats_json);
    }
    if (schema.key === 'Operation' && row.owner_kind === 'model_request') {
      if (historicalCopy) {
        if (!['completed', 'cancelled', 'failed'].includes(String(row.status))) {
          throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'Historical ModelRequest Operation copy must be terminal.');
        }
      } else if (row.status !== 'pending') {
        throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'ModelRequest Operation must start pending.');
      }
    }
    if (schema.key === 'Attempt') {
      const operation = prepareCached(database, 'SELECT owner_kind FROM operation WHERE id = ?').get(row.operation_id) as {
        owner_kind?: unknown;
      } | undefined;
      if (operation?.owner_kind === 'model_request') {
        if (historicalCopy) {
          if (!['transient_failed', 'completed', 'cancelled', 'failed'].includes(String(row.status))) {
            throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'Historical ModelRequest Attempt copy must be terminal.');
          }
        } else if (row.status !== 'pending') {
          throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'ModelRequest Attempt must start pending.');
        }
        if (typeof row.attempt_seq !== 'bigint' || row.attempt_seq < 1n || row.attempt_seq > 11n) {
          throw new RuntimeDataInvariantError(schema.key, String(mutation.row.id), 'ModelRequest permits only attempt_seq 1 through 11.');
        }
      }
    }
    if (schema.key === 'ProcessCompletionDispatch') {
      assertClaimedOutboxInsert('ProcessCompletionDispatch', row, 'completed_at', 'completed');
    }
    if (schema.key === 'RuntimeDeliveryWake') {
      assertClaimedOutboxInsert('RuntimeDeliveryWake', row, 'acknowledged_at', 'acknowledged');
    }
    if (schema.key === 'RuntimeDeliveryTimelineLink' || schema.key === 'CollaborationSendTimelineLink') {
      if (!historicalCopy) {
        const sameTransaction = schema.key === 'CollaborationSendTimelineLink'
          ? allocatedSequences.some(value => value.domain === 'CollaborationMessage' && value.id === row.message_id && value.column === 'message_seq')
          : row.acceptance_kind === 'input'
            ? allocatedSequences.some(value => value.domain === 'ContextSequenceRoot' && value.id === row.context_root_id && value.column === 'root_seq')
            : notificationAcceptancesOf(allocatedSequences).includes(String(row.delivery_id));
        if (!sameTransaction) throw new RuntimeDataInvariantError(schema.key, String(row.id),
          'Timeline acceptance must be recorded in the same transaction as its send, Context append or notification consumption.');
      }
      assertTimelinePosition(database, schema.key, row);
    }
    const inputAcknowledgements = schema.key === 'RuntimeDeliveryTimelineLink' && !historicalCopy
      ? timelineInputAcknowledgementSteps(database, row, mutation.acceptedInputContentObjectId) : [];
    const encoded = repository.codec.encodeInsert(row);
    attachmentScopeCache.beforeMutation(mutation, encoded);
    const id = requireEncodedId(encoded.id, schema.codec);
    if (mutation.allocateTimelinePosition || mutation.allocateImportedTimelineSequence) {
      allocatedSequences.push({ domain: schema.key, id, column: 'exchange_seq', value: String(encoded.exchange_seq) });
    }
    if (mutation.allocateSequence) {
      const value = encoded[mutation.allocateSequence.column];
      if (typeof value !== 'bigint') throw new Error('Allocated sequence was not encoded as SQLite INTEGER.');
      allocatedSequences.push({
        domain: schema.key,
        id,
        column: mutation.allocateSequence.column,
        value: value.toString()
      });
    }
    const casIdentity = schema.key === 'ContentObject' ? requireCasObjectIdentity(encoded) : undefined;
    if (casIdentity && !pendingCasObjects) requireCasByteAccess().assertPublished(casIdentity);
    if (schema.key === 'ConversationContextHandleState') assertConversationContextHandleState(database, encoded);
    if (schema.key === 'ContextRootHandleCatalog') assertContextRootHandleCatalog(database, encoded);
    const names = Object.keys(encoded);
    const sql = `INSERT INTO ${quote(schema.table)} (${names.map(quote).join(', ')}) VALUES (${names.map((name) => `@${name}`).join(', ')})`;
    prepareCached(database, sql).run(encoded);
    if (casIdentity && pendingCasObjects) pendingCasObjects.push(casIdentity);
    for (const acknowledgement of inputAcknowledgements) {
      if (acknowledgement.kind !== 'update') throw new Error('Runtime input acceptance may only acknowledge its exact input/link.');
      executeMutation(database, acknowledgement, allocatedSequences, attachmentScopeCache);
    }
    if (schema.key === 'RuntimeDeliveryTimelineLink' && !historicalCopy) {
      const presentation = captureAnswerPresentation(database, row, mutation.acceptedInputContentObjectId, mutation.acceptedAnswerNotice);
      if (presentation) {
        const capture = DOMAIN_REPOSITORIES.domain('RuntimeDeliveryAnswerPresentation').insert(presentation);
        CAPTURED_ANSWER_PRESENTATIONS.add(capture);
        executeMutation(database, capture, allocatedSequences, attachmentScopeCache);
      }
    }
    const importProvenance = timelineImportProvenanceRow(mutation);
    if (importProvenance) executeMutation(database, DOMAIN_REPOSITORIES.domain('TimelineImportProvenance').insertHistoricalCopy(importProvenance), allocatedSequences, attachmentScopeCache);
    if (schema.key === 'ModelRequest' && historicalCopy) historicalCopiesOf(allocatedSequences).add(id);
  } else if (mutation.kind === 'update') {
    const id = requireRuntimeId(mutation.id);
    assertRuntimeDomainUpdatePatch(schema.key, mutation.patch);
    const currentDelivery = assertRuntimeStateTransition(database, schema.key, id, mutation.patch, currentState);
    const acceptedNotification = schema.key === 'RuntimeDelivery' && mutation.patch.state === 'consumed'
      && currentDelivery?.state === 'pending' && currentDelivery.phase === 'notify_only';
    const encoded = repository.codec.encodePatch(mutation.patch);
    const assignments = Object.keys(encoded).map((name) => `${quote(name)} = @${name}`);
    const result = prepareCached(database, `UPDATE ${quote(schema.table)} SET ${assignments.join(', ')} WHERE id = @__id`)
      .run({ ...encoded, __id: id });
    if (result.changes !== 1) throw new Error(`${schema.repository} update expected one row: ${id}`);
    if (acceptedNotification) notificationAcceptancesOf(allocatedSequences).push(id);
  } else if (mutation.kind === 'deleteWhere') {
    if (schema.key === 'ModelStreamCheckpoint') {
      throw new Error('ModelStreamCheckpoint rows can only be pruned by the fixed writer stream-finalization operation.');
    }
    const encoded = repository.codec.encodeWhere(mutation.where);
    const { predicates, parameters } = whereClause(encoded);
    if (predicates.length === 0) throw new Error(`${schema.repository}.deleteWhere requires predicates.`);
    if (schema.key === 'Conversation') {
      const rows = prepareCached(database, `SELECT id FROM conversation WHERE ${predicates.join(' AND ')} LIMIT 2`).all(parameters) as Array<{ id: string }>;
      if (rows.length > mutation.maxChanges) throw new Error('Conversation.deleteWhere exceeded its scope.');
      for (const row of rows) prepareConversationDeletion(database, row.id);
    }
    const result = prepareCached(database, `DELETE FROM ${quote(schema.table)} WHERE ${predicates.join(' AND ')}`).run(parameters);
    if (result.changes > mutation.maxChanges) {
      throw new Error(`${schema.repository}.deleteWhere exceeded ${mutation.maxChanges} row.`);

    }
  } else {
    const id = requireRuntimeId(mutation.id);
    if (schema.key === 'ModelStreamCheckpoint') {
      throw new Error('ModelStreamCheckpoint rows can only be pruned by the fixed writer stream-finalization operation.');
    }
    if (schema.key === 'Conversation') prepareConversationDeletion(database, id);
    const result = prepareCached(database, `DELETE FROM ${quote(schema.table)} WHERE id = ?`).run(id);
    if (result.changes !== 1) throw new Error(`${schema.repository} delete expected one row: ${id}`);
  }
}

/**
 * owner_kind/owner_id is a polymorphic soft reference, not an SQLite FK.
 * A cancelled Intent can still own a parent wait. Assert its live work at the final writer boundary,
 * then remove complete model Operations before Conversation cascades erase ownership evidence.
 * Retained effects/process history and operations of other owners are untouched.
 */
function prepareConversationDeletion(database: Database.Database, conversationId: string): void {
  const waiting = prepareCached(database, `SELECT operation.id FROM operation INDEXED BY ix_operation_03
    CROSS JOIN turn_intent AS intent
    WHERE operation.status = 'waiting_answer' AND operation.owner_kind = ?
      AND intent.id = operation.owner_id AND intent.conversation_id = ? LIMIT 1`)
    .get(CHILD_INTENT_ANSWER_WAIT_OWNER_KIND, conversationId) as { id: string } | undefined;
  if (waiting) throw new ConversationDeletionBlockedError(
    `Conversation ${conversationId} still has an unsettled child continuation wait ${waiting.id}.`);
  const requests = prepareCached(database, `
    SELECT request.id, request.status FROM turn
      JOIN model_request AS request ON request.turn_id = turn.id
     WHERE turn.conversation_id = ?
  `);
  // Indexed scope scan, constant memory; validation performs only reads until the iterator ends.
  for (const request of requests.iterate(conversationId) as IterableIterator<{ id: string; status: string }>) {
    if (request.status !== 'terminal') throw new RuntimeDataInvariantError('ModelRequest', request.id,
      `Conversation deletion requires terminal ModelRequest ${request.id}.`);
    assertModelRequestAggregate(database, request.id);
  }
  prepareCached(database, `
    DELETE FROM operation WHERE owner_kind = 'model_request' AND owner_id IN (
      SELECT request.id FROM model_request AS request JOIN turn ON turn.id = request.turn_id
       WHERE turn.conversation_id = ?
    )
  `).run(conversationId);
}

function assertPreparedContentInsert(
  metadata: DomainRow,
  insert: RepositoryInsertMutation | undefined
): void {
  if (!insert) return;
  if (insert.domain !== 'ContentObject' || insert.allocateSequence || insert.messageRevisionSequenceReferenceId) {
    throw new Error('ModelStream contentInsert must be one plain ContentObject insert.');
  }
  const encodedMetadata = DOMAIN_REPOSITORIES.codec('ContentObject').encodeInsert(metadata);
  const encodedInsert = DOMAIN_REPOSITORIES.codec('ContentObject').encodeInsert(insert.row);
  for (const [column, value] of Object.entries(encodedMetadata)) {
    if (encodedInsert[column] !== value) {
      throw new Error(`ModelStream contentInsert does not match published metadata column ${column}.`);
    }
  }
}

// Raw fixed writes below touch only stream facts, never source-scope owners. Any new raw
// source/owner writer must invalidate attachment scope proofs before changing those rows.
function insertStreamFact(
  database: Database.Database,
  domain: 'ModelStreamCheckpoint' | 'ModelStreamFence',
  row: DomainRow
): DomainRow {
  const repository = DOMAIN_REPOSITORIES.domain(domain);
  const encoded = repository.codec.encodeInsert(row);
  const names = Object.keys(encoded);
  prepareCached(database,
    `INSERT INTO ${quote(repository.schema.table)} (${names.map(quote).join(', ')}) `
      + `VALUES (${names.map((name) => `@${name}`).join(', ')})`
  ).run(encoded);
  return row;
}

function executeCheckpointPrune(
  database: Database.Database,
  mutation: RepositoryCheckpointPruneMutation,
  inserted?: InsertedModelStreamFacts
): void {
  const modelRequestId = requireRuntimeId(mutation.modelRequestId);
  const terminalCheckpointId = requireRuntimeId(mutation.terminalCheckpointId);
  // The fixed stream writer passes the exact rows it just inserted. Repository pruning still
  // reads committed facts here and must prove the same terminal identity before deleting.
  const fence = inserted ? inserted.fence : prepareCached(database, `
    SELECT model_request_id, attempt_seq, socket_generation
      FROM model_stream_fence
     WHERE model_request_id = ?
     LIMIT 1
  `).get(modelRequestId) as { model_request_id?: unknown; attempt_seq?: unknown; socket_generation?: unknown } | undefined;
  if (
    fence?.model_request_id !== modelRequestId
    || fence.attempt_seq !== mutation.attemptSeq
    || fence.socket_generation !== mutation.socketGeneration
  ) throw new Error('ModelStream checkpoint prune requires the matching terminal fence identity.');
  const terminal = inserted ? inserted.checkpoint : prepareCached(database, `
    SELECT id, model_request_id, attempt_seq, socket_generation, checkpoint_kind
      FROM model_stream_checkpoint
     WHERE id = ?
     LIMIT 1
  `).get(terminalCheckpointId) as {
    id?: unknown;
    model_request_id?: unknown;
    attempt_seq?: unknown;
    socket_generation?: unknown;
    checkpoint_kind?: unknown;
  } | undefined;
  if (
    terminal?.id !== terminalCheckpointId
    || terminal.model_request_id !== modelRequestId
    || terminal.attempt_seq !== mutation.attemptSeq
    || terminal.socket_generation !== mutation.socketGeneration
    || terminal.checkpoint_kind !== 'terminal_summary'
  ) throw new Error('ModelStream checkpoint prune requires the matching terminal summary.');
  const retained = prepareCached(database, `
    SELECT id
      FROM model_stream_checkpoint
     WHERE model_request_id = ?
       AND attempt_seq = ?
       AND socket_generation = ?
       AND checkpoint_kind != 'terminal_summary'
     ORDER BY stream_seq DESC
     LIMIT ?
  `).all(
    modelRequestId,
    mutation.attemptSeq,
    mutation.socketGeneration,
    BigInt(MODEL_STREAM_TERMINAL_TAIL)
  ) as Array<{ id: string }>;
  const keep = new Set([terminalCheckpointId, ...retained.map((row) => requireRuntimeId(row.id))]);
  const obsolete = prepareCached(database,
    'SELECT id FROM model_stream_checkpoint WHERE model_request_id = ?'
  ).all(modelRequestId) as Array<{ id: string }>;
  const deleteStatement = prepareCached(database, 'DELETE FROM model_stream_checkpoint WHERE id = ?');
  for (const row of obsolete) {
    const id = requireRuntimeId(row.id);
    if (!keep.has(id)) deleteStatement.run(id);
  }
}

function resolveMessageRevisionSequenceReference(
  row: DomainRow,
  mutation: RepositoryInsertMutation,
  allocatedSequences: RuntimeAllocatedSequence[]
): DomainRow {
  const messageRevisionId = mutation.messageRevisionSequenceReferenceId;
  if (!messageRevisionId) return row;
  if (
    mutation.domain !== 'ContextSegmentSource'
    || row.source_kind !== 'message_revision'
    || row.source_id !== messageRevisionId
    || 'source_revision' in row
  ) {
    throw new Error('Writer Message revision reference has an invalid ContextSegmentSource shape.');
  }
  const allocated = [...allocatedSequences].reverse().find((entry) =>
    entry.domain === 'MessageRevision'
    && entry.id === messageRevisionId
    && entry.column === 'revision_seq'
  );
  if (!allocated) {
    throw new Error(
      `ContextSegmentSource.source_revision references MessageRevision ${messageRevisionId} before its writer allocation.`
    );
  }
  return { ...row, source_revision: allocated.value };
}

/**
 * A maintenance transaction's touched requests, Turns and deliveries. It accumulates them over its
 * appends in a TEMP scratch table and asserts them once, at assertMaintenanceAggregates.
 */
interface TouchedRuntimeAggregates {
  modelRequestIds: { add(id: string): unknown };
  turnIds: { add(id: string): unknown };
  runtimeDeliveryIds: { add(id: string): unknown };
}

/**
 * Maintenance appends have no client projection. Retain their touched ids until the entire
 * maintenance transaction is complete, including Turns whose requests must be checked at commit.
 */
function collectMaintenanceRuntimeAggregates(
  database: Database.Database,
  steps: readonly RepositoryTransactionStep[],
  accumulated: TouchedRuntimeAggregates
): void {
  const { modelRequestIds, turnIds, runtimeDeliveryIds } = accumulated;
  const visit = (step: RepositoryTransactionStep): void => {
    if (step.kind === 'savepoint') {
      step.steps.forEach(visit);
      return;
    }
    if (
      step.kind === 'assert'
      || step.kind === 'assertAll'
      || step.kind === 'assertNone'
      || step.kind === 'assertExactIds'
      || step.kind === 'assertCollaborationCapacity'
      || step.kind === 'ensureContextSequenceNodes'
      // The fixed copy only inserts Message/revision/membership/source/attachment/Turn-link facts.
      // Turn and ModelRequest ownership rows remain ordinary steps, scanned below as before.
      || step.kind === 'assertForkMessageCopies'
      || step.kind === 'copyForkMessages'
    ) return;
    if (step.domain === 'ModelRequest') {
      const id = step.kind === 'insert' ? step.row.id : 'id' in step ? step.id : null;
      if (typeof id === 'string') modelRequestIds.add(id);
    } else if (step.domain === 'Operation') {
      const id = step.kind === 'insert' ? step.row.id : 'id' in step ? step.id : null;
      if (typeof id === 'string') {
        const owner = prepareCached(database, 'SELECT owner_kind, owner_id FROM operation WHERE id = ?').get(id) as {
          owner_kind?: unknown;
          owner_id?: unknown;
        } | undefined;
        if (owner?.owner_kind === 'model_request' && typeof owner.owner_id === 'string') {
          modelRequestIds.add(owner.owner_id);
        }
      }
    } else if (step.domain === 'Attempt') {
      const id = step.kind === 'insert' ? step.row.id : 'id' in step ? step.id : null;
      if (typeof id === 'string') {
        const owner = prepareCached(database, `
          SELECT operation.owner_kind, operation.owner_id
            FROM attempt
            JOIN operation ON operation.id = attempt.operation_id
           WHERE attempt.id = ?
        `).get(id) as { owner_kind?: unknown; owner_id?: unknown } | undefined;
        if (owner?.owner_kind === 'model_request' && typeof owner.owner_id === 'string') {
          modelRequestIds.add(owner.owner_id);
        }
      }
    } else if (step.domain === 'Turn') {
      const id = step.kind === 'insert' ? step.row.id : 'id' in step ? step.id : null;
      if (typeof id === 'string') turnIds.add(id);
    } else if (step.domain === 'TurnTermination' && step.kind === 'insert') {
      if (typeof step.row.turn_id === 'string') turnIds.add(step.row.turn_id);
    } else if (step.domain === 'RuntimeDelivery') {
      const id = step.kind === 'insert' ? step.row.id : 'id' in step ? step.id : null;
      if (typeof id === 'string') runtimeDeliveryIds.add(id);
    } else if (step.domain === 'RuntimeDeliveryInputLink' && step.kind === 'insert') {
      // Updates only acknowledge handled_at; aggregate membership and delivery fields stay fixed.
      if (typeof step.row.delivery_id === 'string') {
        runtimeDeliveryIds.add(step.row.delivery_id);
      }
    }
  };
  steps.forEach(visit);
}

/**
 * Validate only changes that survived the transaction's savepoints. These decoded final rows are
 * already needed by the commit feed; ownership is immutable, so only unchanged owners/requests
 * need another read. Fixed stream writers may reuse their same-transaction decoded identity.
 */
function assertChangedModelRequestAggregates(
  database: Database.Database,
  changes: readonly RuntimeChange[],
  streamIdentity?: { modelRequestId: string; identity: ModelStreamIdentity }
): void {
  const requests = new Map<string, DomainRow>();
  const operations = new Map<string, DomainRow | undefined>();
  const attemptOperationIds = new Set<string>();
  const requestIds = new Set<string>();
  for (const change of changes) {
    if (change.kind !== 'upsert' || !change.record) continue;
    if (change.domain === 'ModelRequest') {
      requests.set(change.id, change.record);
      requestIds.add(change.id);
    } else if (change.domain === 'Operation') {
      operations.set(change.id, change.record);
    } else if (change.domain === 'Attempt') {
      attemptOperationIds.add(String(change.record.operation_id));
    }
  }
  for (const operationId of attemptOperationIds) {
    if (!operations.has(operationId)) {
      operations.set(operationId, prepareCached(database,
        'SELECT owner_kind, owner_id FROM operation WHERE id = ?'
      ).get(operationId) as DomainRow | undefined);
    }
  }
  for (const operation of operations.values()) {
    if (operation?.owner_kind === 'model_request' && typeof operation.owner_id === 'string') {
      requestIds.add(operation.owner_id);
    }
  }
  for (const modelRequestId of requestIds) {
    assertModelRequestAggregate(database, modelRequestId, requests.get(modelRequestId),
      streamIdentity?.modelRequestId === modelRequestId ? streamIdentity.identity : undefined);
  }
}

/** A maintenance transaction's touched ids, rows of its TEMP scratch table. */
function maintenanceTouchedAggregates(database: Database.Database): TouchedRuntimeAggregates {
  const sink = (kind: 'model_request' | 'turn' | 'runtime_delivery') => ({
    add: (id: string) => prepareCached(database,
      `INSERT OR IGNORE INTO temp.runtime_maintenance_scratch (kind, id) VALUES ('${kind}', ?)`).run(id)
  });
  return {
    modelRequestIds: sink('model_request'),
    turnIds: sink('turn'),
    runtimeDeliveryIds: sink('runtime_delivery')
  };
}

/**
 * Final aggregates over a maintenance transaction's scratch table: a touched Turn that is not
 * active adds its ModelRequests, then every touched ModelRequest
 * and RuntimeDelivery aggregate is asserted, a page of ids at a time.
 */
function assertMaintenanceAggregates(database: Database.Database): void {
  prepareCached(database, `
    INSERT OR IGNORE INTO temp.runtime_maintenance_scratch (kind, id)
    SELECT 'model_request', model_request.id
      FROM temp.runtime_maintenance_scratch AS touched
      JOIN model_request ON model_request.turn_id = touched.id
      LEFT JOIN turn ON turn.id = touched.id
     WHERE touched.kind = 'turn' AND turn.status IS NOT 'active'
  `).run();
  const modelRequestPage = prepareCached(database, `
    SELECT id FROM temp.runtime_maintenance_scratch
     WHERE kind = 'model_request' AND id > ? ORDER BY id LIMIT ${MAINTENANCE_AGGREGATE_PAGE}
  `, { rows: 'pluck' });
  for (let after = ''; ;) {
    const ids = modelRequestPage.all(after) as string[];
    for (const id of ids) assertModelRequestAggregate(database, requireRuntimeId(id));
    if (ids.length < MAINTENANCE_AGGREGATE_PAGE) break;
    after = ids[ids.length - 1]!;
  }
  const deliveryPage = prepareCached(database, `
    SELECT id FROM temp.runtime_maintenance_scratch
     WHERE kind = 'runtime_delivery' AND id > ? ORDER BY id LIMIT ${MAINTENANCE_AGGREGATE_PAGE}
  `, { rows: 'pluck' });
  for (let after = ''; ;) {
    const ids = deliveryPage.all(after) as string[];
    for (const id of ids) assertRuntimeDeliveryAggregate(database, requireRuntimeId(id));
    if (ids.length < MAINTENANCE_AGGREGATE_PAGE) return;
    after = ids[ids.length - 1]!;
  }
}

function assertRuntimeStateTransition(
  database: Database.Database,
  domain: string,
  id: string,
  patch: DomainRow,
  currentState?: RuntimeTransitionSnapshot
): { state: string; phase: unknown } | undefined {
  if (currentState && currentState.row.id !== id) {
    throw new Error(`${domain} transition snapshot does not match its update.`);
  }
  if (domain === 'ConversationContextHandleState') {
    assertConversationContextHandleStateUpdate(database, id, patch);
    return;
  }
  if (domain === 'RuntimeDelivery') {
    return assertRuntimeDeliveryStateTransition(database, id, patch);
  }
  if (domain === 'RuntimeDeliveryInputLink') {
    const current = prepareCached(database, 'SELECT handled_at FROM runtime_delivery_input_link WHERE id = ?').get(id) as {
      handled_at?: unknown;
    } | undefined;
    if (!current) throw new Error(`RuntimeDeliveryInputLinkRepository update expected one row: ${id}`);
    const nextHandledAt = 'handled_at' in patch ? patch.handled_at : current.handled_at;
    if (current.handled_at !== null || typeof nextHandledAt !== 'string' || nextHandledAt.length === 0) {
      throw new Error('RuntimeDeliveryInputLink.handled_at may only transition once from NULL to a timestamp.');
    }
    return;
  }
  if (domain === 'ProcessCompletionDispatch') {
    assertClaimedOutboxTransition(database, domain, 'process_completion_dispatch', id, patch, 'completed_at', 'completed');
    return;
  }
  if (domain === 'RuntimeDeliveryWake') {
    assertClaimedOutboxTransition(database, domain, 'runtime_delivery_wake', id, patch, 'acknowledged_at', 'acknowledged');
    return;
  }
  if (domain === 'ModelRequest') {
    // Fixed stream operations already read this row in the same writer transaction. Reuse that
    // snapshot; ordinary Repository updates still acquire their current row here.
    let current = currentState?.row;
    if (!current) {
      const raw = prepareCached(database, 'SELECT * FROM model_request WHERE id = ?').get(id);
      if (!raw) throw new Error(`ModelRequestRepository update expected one row: ${id}`);
      current = DOMAIN_REPOSITORIES.codec('ModelRequest').decode(raw as Record<string, unknown>);
    }
    const currentStatus = String(current.status);
    const nextStatus = 'status' in patch ? String(patch.status) : currentStatus;
    const allowed: Record<string, readonly string[]> = {
      prepared: ['prepared', 'streaming', 'terminal'],
      streaming: ['streaming', 'retrying', 'terminal'],
      retrying: ['retrying', 'streaming', 'terminal'],
      terminal: []
    };
    if (!allowed[currentStatus]?.includes(nextStatus)) {
      throw new Error(`ModelRequest status cannot transition from ${currentStatus} to ${nextStatus}.`);
    }
    const terminalState = 'terminal_state' in patch ? patch.terminal_state : current.terminal_state;
    if (nextStatus === 'terminal') {
      if (typeof terminalState !== 'string' || terminalState.length === 0) {
        throw new Error('Terminal ModelRequest requires terminal_state.');
      }
    } else if (terminalState !== null) {
      throw new Error('Non-terminal ModelRequest cannot have terminal_state.');
    }
    if ('stream_stats_json' in patch) {
      const currentIdentity = currentState?.identity ?? decodeModelStreamIdentity(current.stream_stats_json);
      const nextIdentity = currentState?.nextIdentity ?? decodeModelStreamIdentity(patch.stream_stats_json);
      assertNativeResponseUsageTransition(
        current.stream_stats_json, patch.stream_stats_json, currentIdentity, nextIdentity
      );
      const sameAttempt = nextIdentity.attemptSeq === currentIdentity.attemptSeq;
      const sameRetryBudget = currentIdentity.retryMaxAttempts === nextIdentity.retryMaxAttempts;
      const oneRetry = nextIdentity.attemptSeq === currentIdentity.attemptSeq + 1n
        && nextIdentity.attemptSeq <= 11n
        && nextIdentity.socketGeneration === 0n
        && nextIdentity.retryMaxAttempts !== undefined
        && nextIdentity.attemptSeq - 1n <= BigInt(nextIdentity.retryMaxAttempts)
        && (currentIdentity.retryMaxAttempts === undefined || sameRetryBudget);
      if (
        (!sameAttempt && !oneRetry)
        || (sameAttempt && (!sameRetryBudget || nextIdentity.socketGeneration < currentIdentity.socketGeneration))
      ) {
        throw new Error('ModelRequest stream identity cannot move backwards or skip a bounded retry transition.');
      }
    }
    return;
  }
  if (domain !== 'Attempt' && domain !== 'Operation') return;
  const table = domain === 'Attempt' ? 'attempt' : 'operation';
  const ownerJoin = domain === 'Attempt'
    ? 'SELECT current.status, owner.owner_kind FROM attempt AS current JOIN operation AS owner ON owner.id = current.operation_id WHERE current.id = ?'
    : 'SELECT current.status, current.owner_kind FROM operation AS current WHERE current.id = ?';
  const current = currentState?.row
    ?? prepareCached(database, ownerJoin).get(id) as { status?: unknown; owner_kind?: unknown } | undefined;
  if (!current || current.owner_kind !== 'model_request') return;
  const currentStatus = String(current.status);
  const nextStatus = 'status' in patch ? String(patch.status) : currentStatus;
  const allowed = domain === 'Attempt'
    ? {
        pending: ['pending', 'running', 'cancelled', 'failed'],
        running: ['running', 'transient_failed', 'completed', 'cancelled', 'failed'],
        transient_failed: [], completed: [], cancelled: [], failed: []
      } as Record<string, readonly string[]>
    : {
        pending: ['pending', 'running', 'cancelled', 'failed'],
        running: ['running', 'completed', 'cancelled', 'failed'],
        completed: [], cancelled: [], failed: []
      } as Record<string, readonly string[]>;
  if (!allowed[currentStatus]?.includes(nextStatus)) {
    throw new Error(`${domain} status cannot transition from ${currentStatus} to ${nextStatus} for a ModelRequest.`);
  }
}

function assertClaimedOutboxTransition(
  database: Database.Database,
  domain: 'ProcessCompletionDispatch' | 'RuntimeDeliveryWake',
  table: 'process_completion_dispatch' | 'runtime_delivery_wake',
  id: string,
  patch: DomainRow,
  terminalTimestampColumn: 'completed_at' | 'acknowledged_at',
  successState: 'completed' | 'acknowledged'
): void {
  const raw = prepareCached(database, `SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!raw) throw new Error(`${domain}Repository update expected one row: ${id}`);
  const current = DOMAIN_REPOSITORIES.codec(domain).decode(raw as Record<string, unknown>);
  const currentState = String(current.state);
  const nextState = 'state' in patch ? String(patch.state) : currentState;
  const allowed: Record<string, readonly string[]> = {
    pending: ['claimed', 'dead_letter'],
    claimed: ['pending', successState, 'dead_letter'],
    [successState]: [],
    dead_letter: []
  };
  if (!allowed[currentState]?.includes(nextState)) {
    throw new Error(`${domain} state cannot transition from ${currentState} to ${nextState}.`);
  }
  const next = { ...current, ...patch };
  const owner = next.claim_owner_host_boot_id;
  const expiresAt = next.claim_expires_at;
  const generation = next.claim_generation;
  const attempts = next.attempt_count;
  const failures = next.failure_count;
  if (
    typeof generation !== 'bigint' || generation < 0n
    || typeof attempts !== 'bigint' || attempts < 0n
    || typeof failures !== 'bigint' || failures < 0n
  ) throw new Error(`${domain} counters must be non-negative integers.`);
  if (nextState === 'claimed') {
    if (
      typeof owner !== 'string' || owner.length === 0
      || typeof expiresAt !== 'string' || expiresAt.length === 0
      || generation !== (current.claim_generation as bigint) + 1n
      || attempts !== (current.attempt_count as bigint) + 1n
    ) throw new Error(`${domain} claim must atomically fence one owner generation and attempt.`);
  } else if (owner !== null || expiresAt !== null) {
    throw new Error(`${domain} non-claimed state cannot retain a claim owner or expiry.`);
  }
  const terminalTimestamp = next[terminalTimestampColumn];
  if (nextState === successState) {
    if (typeof terminalTimestamp !== 'string' || terminalTimestamp.length === 0) {
      throw new Error(`${domain} ${successState} state requires ${terminalTimestampColumn}.`);
    }
  } else if (terminalTimestamp !== null) {
    throw new Error(`${domain} ${terminalTimestampColumn} is only valid in ${successState} state.`);
  }
  if (nextState === 'dead_letter' && (typeof next.last_error !== 'string' || next.last_error.length === 0)) {
    throw new Error(`${domain} dead_letter state requires last_error.`);
  }
}

function allocateNextSequence(
  database: Database.Database,
  repository: DomainRepository,
  mutation: RepositoryInsertMutation
): DomainRow {
  const allocation = mutation.allocateSequence;
  if (!allocation) return mutation.row;
  const column = repository.codec.column(allocation.column);
  const isSequence = allocation.column.endsWith('_seq');
  const isPendingInputPosition = repository.schema.key === 'PendingTurnInput' && allocation.column === 'position';
  if (!column || column.type !== 'INTEGER' || (!isSequence && !isPendingInputPosition)) {
    throw new Error(`${repository.name}.${allocation.column} is not an allocatable writer INTEGER.`);
  }
  if (allocation.column in mutation.row) throw new Error(`${repository.name}.${allocation.column} was supplied and allocated.`);
  const scope = repository.codec.encodeWhere(allocation.scope);
  const encodedRowScope = repository.codec.encodeWhere(
    Object.fromEntries(Object.keys(scope).map((name) => [name, mutation.row[name]]))
  );
  for (const name of Object.keys(scope)) {
    if (scope[name] !== encodedRowScope[name]) {
      throw new Error(`${repository.name} sequence scope does not match the inserted row: ${name}`);
    }
  }
  const predicates: string[] = [];
  const parameters: EncodedRow = {};
  for (const [name, value] of Object.entries(scope)) {
    if (value === null) predicates.push(`${quote(name)} IS NULL`);
    else {
      predicates.push(`${quote(name)} = @${name}`);
      parameters[name] = value;
    }
  }
  const sql = `SELECT COALESCE(MAX(${quote(allocation.column)}), 0) + 1 AS next_value FROM ${quote(repository.schema.table)}${predicates.length ? ` WHERE ${predicates.join(' AND ')}` : ''}`;
  const result = prepareCached(database, sql).get(parameters) as { next_value: bigint };
  if (typeof result.next_value !== 'bigint' || result.next_value <= 0n) throw new Error('SQLite sequence allocation failed.');
  return { ...mutation.row, [allocation.column]: result.next_value };
}

function matchesSavepointContinuation(error: unknown, onError: RepositorySavepointOnError): boolean {
  if (onError === 'propagate') return false;
  const value = error as { code?: unknown; message?: unknown };
  if (
    typeof value.code !== 'string'
    || !['SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY'].includes(value.code)
    || typeof value.message !== 'string'
  ) return false;
  const marker = 'UNIQUE constraint failed:';
  const markerIndex = value.message.indexOf(marker);
  if (markerIndex < 0) return false;
  const actualColumns = value.message
    .slice(markerIndex + marker.length)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .sort();
  return onError.constraints.some((constraint) => {
    const table = DOMAIN_REPOSITORIES.domain(constraint.domain).schema.table;
    const expectedColumns = constraint.columns.map((column) => `${table}.${column}`).sort();
    return actualColumns.length === expectedColumns.length
      && actualColumns.every((column, index) => column === expectedColumns[index]);
  });
}

function whereClause(encoded: EncodedRow): { predicates: string[]; parameters: EncodedRow } {
  const predicates: string[] = [];
  const parameters: EncodedRow = {};
  for (const [name, value] of Object.entries(encoded)) {
    if (value === null) predicates.push(`${quote(name)} IS NULL`);
    else {
      predicates.push(`${quote(name)} = @${name}`);
      parameters[name] = value;
    }
  }
  return { predicates, parameters };
}

interface ContextMaterializationContent {
  cache: VerifiedContextCasCache;
  bytes: Map<string, Buffer>;
  knownIds?: ReadonlySet<string>;
  mustTransferIds?: Set<string>;
}

function executeContextMaterialization(
  database: Database.Database,
  rootId: string,
  commitSeq: bigint,
  content?: ContextMaterializationContent
): SnapshotBarrier<ContextMaterializationSnapshot> {
  const normalizedRootId = requireRuntimeId(rootId);
  database.exec('BEGIN');
  try {
    assertDatabaseBinding(database, data.binding);
    const rootRepository = DOMAIN_REPOSITORIES.domain('ContextSequenceRoot');
    const rawRoot = prepareCached(database, 'SELECT * FROM context_sequence_root WHERE id = ?').get(normalizedRootId);
    if (!rawRoot) throw new Error(`ContextSequenceRoot ${normalizedRootId} does not exist.`);
    const root = rootRepository.codec.decode(rawRoot as Record<string, unknown>);
    const conversationId = requireRuntimeId(root.conversation_id);
    const rootNodeId = nullableRuntimeId(root.root_node_id, 'ContextSequenceRoot.root_node_id');
    const tailNodeId = nullableRuntimeId(root.tail_node_id, 'ContextSequenceRoot.tail_node_id');
    const tailCount = nonNegativeSafeInteger(root.tail_segment_count, 'ContextSequenceRoot.tail_segment_count');
    const segmentCount = nonNegativeSafeInteger(root.segment_count, 'ContextSequenceRoot.segment_count');
    let rows: Array<Record<string, unknown>> = [];
    if (rootNodeId === null) {
      if (tailNodeId !== null || tailCount !== 0 || segmentCount !== 0) {
        throw new Error(`ContextSequenceRoot ${normalizedRootId} has an invalid empty shape.`);
      }
    } else {
      const rootRecord = readContextRecord(database, rootNodeId);
      if (rootRecord.segment_kind === 'compression') {
        if (rootRecord.node_parent_node_id !== null) {
          throw new Error(`Compression root ${normalizedRootId} summary node must not have a parent.`);
        }
        if ((tailCount === 0) !== (tailNodeId === null)) {
          throw new Error(`Compression root ${normalizedRootId} tail pointer/count mismatch.`);
        }
        const tail = tailNodeId === null ? [] : readContextChain(database, tailNodeId, tailCount);
        rows = [rootRecord, ...tail];
        if (rows.length !== segmentCount) {
          throw new Error(`Compression root ${normalizedRootId} segment_count mismatch.`);
        }
      } else {
        if (tailNodeId !== null || tailCount !== 0) {
          throw new Error(`Ordinary root ${normalizedRootId} must not carry a compression tail.`);
        }
        rows = readContextChain(database, rootNodeId, segmentCount);
        if (rows[0]?.node_parent_node_id !== null) {
          throw new Error(`Ordinary root ${normalizedRootId} chain does not terminate at NULL.`);
        }
      }
    }
    if (content) {
      const metadataToCollect: DomainRow[] = [];
      for (const row of rows) {
        const contentId = requireRuntimeId(row.content_id);
        const isNativeComposition = row.content_type === NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE;
        if (isNativeComposition) content.mustTransferIds?.add(contentId);
        if (!content.knownIds || isNativeComposition || !content.knownIds.has(contentId)) {
          metadataToCollect.push(contextRecordContentMetadata(row));
        }
      }
      if (metadataToCollect.length > 0) {
        collectContextContent(metadataToCollect, content, requireCasByteAccess());
      }
    }
    const records = decodeContextRecords(database, rows, conversationId, content);
    database.exec('COMMIT');
    return { snapshotCommitSeq: commitSeq.toString(), snapshot: { root, records } };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function collectContextContent(
  metadata: readonly DomainRow[],
  content: ContextMaterializationContent,
  access: RuntimeSynchronousCasByteAccess
): void {
  const { bytes: unique, cache } = content;
  // A chronological scan larger than either LRU budget otherwise evicts each next hit before
  // reaching it. Retain this request's existing verified hits before admitting any misses. These
  // buffers already belong in the request-local materialization; the persistent budgets stay fixed.
  for (const object of metadata) {
    const id = requireRuntimeId(object.id);
    if (unique.has(id)) continue;
    const cached = cache.readCached(object);
    if (cached !== undefined) unique.set(id, cached);
  }
  const misses: DomainRow[] = [];
  const missIds: string[] = [];
  const seenMisses = new Set<string>();
  for (const object of metadata) {
    const id = requireRuntimeId(object.id);
    if (unique.has(id) || seenMisses.has(id)) continue;
    seenMisses.add(id);
    misses.push(object);
    missIds.push(id);
  }
  if (misses.length === 0) return;
  const fetched = cache.readMany(misses, access);
  for (let index = 0; index < misses.length; index += 1) {
    unique.set(missIds[index], fetched[index]);
  }
}

function attachContextContent(
  barrier: SnapshotBarrier<ContextMaterializationSnapshot>,
  content: ContextMaterializationContent
): {
  result: SnapshotBarrier<ContextContentMaterializationSnapshot>;
  transferList: ArrayBuffer[];
} {
  const { bytes: unique, knownIds, mustTransferIds } = content;
  let totalBytes = 0;
  for (const bytes of unique.values()) totalBytes += bytes.length;
  if (!Number.isSafeInteger(totalBytes)) throw new RangeError('Materialized Context bytes exceed the safe packed-buffer range.');
  const packed = new Uint8Array(totalBytes);
  const views = new Map<string, Uint8Array>();
  let offset = 0;
  for (const [id, bytes] of unique) {
    packed.set(bytes, offset);
    views.set(id, packed.subarray(offset, offset + bytes.length));
    offset += bytes.length;
  }
  const omittedSet = knownIds ? new Set<string>() : undefined;
  const records = barrier.snapshot.records.map((record) => {
    const id = requireRuntimeId(record.contentObject.id);
    const view = views.get(id);
    if (view !== undefined) {
      return { ...record, content: view };
    }
    if (knownIds && knownIds.has(id) && !mustTransferIds?.has(id)) {
      omittedSet!.add(id);
      return { ...record, content: new Uint8Array(0), contentOmitted: true as const };
    }
    throw new Error(`Materialized Context bytes missing for ContentObject ${id}.`);
  });
  return {
    result: {
      snapshotCommitSeq: barrier.snapshotCommitSeq,
      snapshot: {
        root: barrier.snapshot.root,
        records,
        ...(omittedSet !== undefined ? { omittedBodyContentObjectIds: [...omittedSet] } : {})
      }
    },
    transferList: packed.byteLength > 0 ? [packed.buffer] : []
  };
}

function contextCasIdentity(metadata: DomainRow): Omit<VerifiedContextCasCacheEntry, 'bytes'> {
  const id = requireRuntimeId(metadata.id);
  const object = requireCasObjectIdentity(metadata);
  const { sha256, byte_length: byteLength, storage_key: storageKey } = object;
  return { id, sha256, byteLength, storageKey };
}

function assertSameContextCasIdentity(
  cached: VerifiedContextCasCacheEntry,
  current: Omit<VerifiedContextCasCacheEntry, 'bytes'>
): void {
  if (
    cached.sha256 !== current.sha256
    || cached.byteLength !== current.byteLength
    || cached.storageKey !== current.storageKey
  ) {
    throw new Error(`ContentObject ${current.id} metadata changed during one Runtime worker lifetime.`);
  }
}

function readContextChain(
  database: Database.Database,
  startNodeId: string,
  count: number
): Array<Record<string, unknown>> {
  if (count <= 0) throw new Error('Context chain with a start node requires a positive segment count.');
  // Start with this bounded chain; reordering these joins can scan every stored segment.
  const rows = prepareCached(database, `
    WITH RECURSIVE chain(id, parent_node_id, segment_id, created_at, depth) AS (
      SELECT id, parent_node_id, segment_id, created_at, 1
        FROM context_sequence_node
       WHERE id = @startNodeId
      UNION ALL
      SELECT parent.id, parent.parent_node_id, parent.segment_id, parent.created_at, chain.depth + 1
        FROM context_sequence_node AS parent
        JOIN chain ON parent.id = chain.parent_node_id
       WHERE chain.depth < @segmentCount
    )
    SELECT chain.id AS node_id,
           chain.parent_node_id AS node_parent_node_id,
           chain.segment_id AS node_segment_id,
           chain.created_at AS node_created_at,
           segment.id AS segment_id,
           segment.content_object_id AS segment_content_object_id,
           segment.segment_kind AS segment_kind,
           segment.created_at AS segment_created_at,
           content.id AS content_id,
           content.content_type AS content_type,
           content.sha256 AS content_sha256,
           content.byte_length AS content_byte_length,
           content.storage_key AS content_storage_key,
           content.created_at AS content_created_at,
           chain.depth AS depth
      FROM chain
      CROSS JOIN context_segment AS segment ON segment.id = chain.segment_id
      CROSS JOIN content_object AS content ON content.id = segment.content_object_id
     ORDER BY chain.depth DESC
  `).all({ startNodeId, segmentCount: BigInt(count) }) as Array<Record<string, unknown>>;
  if (rows.length !== count) throw new Error(`Context chain expected ${count} nodes, found ${rows.length}.`);
  return rows;
}

function readContextRecord(database: Database.Database, nodeId: string): Record<string, unknown> {
  const row = prepareCached(database, `
    SELECT node.id AS node_id,
           node.parent_node_id AS node_parent_node_id,
           node.segment_id AS node_segment_id,
           node.created_at AS node_created_at,
           segment.id AS segment_id,
           segment.content_object_id AS segment_content_object_id,
           segment.segment_kind AS segment_kind,
           segment.created_at AS segment_created_at,
           content.id AS content_id,
           content.content_type AS content_type,
           content.sha256 AS content_sha256,
           content.byte_length AS content_byte_length,
           content.storage_key AS content_storage_key,
           content.created_at AS content_created_at,
           1 AS depth
      FROM context_sequence_node AS node
      JOIN context_segment AS segment ON segment.id = node.segment_id
      JOIN content_object AS content ON content.id = segment.content_object_id
     WHERE node.id = ?
  `).get(nodeId) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`ContextSequenceNode ${nodeId} does not exist or has missing content.`);
  return row;
}

function decodeContextRecords(
  database: Database.Database,
  rows: Array<Record<string, unknown>>,
  conversationId: string,
  content?: ContextMaterializationContent
): ContextMaterializationRecord[] {
  // Structure readers select immutable metadata only. Native item proof belongs to content
  // materialization, which already reads these exact bytes for the model-visible projection.
  const producerSegmentIds = rows
    .filter((row) => row.segment_kind === 'message' || (content && row.segment_kind === 'tool_pair'))
    .map((row) => requireRuntimeId(row.segment_id));
  const rowsBySegment = new Map(rows.map(row => [requireRuntimeId(row.segment_id), row]));
  const roles = new Map<string, string[]>();
  const modelSources = new Map<string, ContextModelSource | null>();
  // Producer metadata belongs to this immutable root's Conversation. Shared segments keep
  // ancestor revisions after deletion; their orphaned links are not evidence against a live copy.
  // Disagreement or an unlinked source within the selected Conversation still leaves it unset.
  const recipeSources = new Map<string, string | null>();
  const requestSources = new Map<string, string | null>();
  const reminderAuthorities = new Map<string, ContextReminderAuthoritySource | null>();
  const copiedOrigins = new Map<string, { turnId: string; round: string } | null>();
  // Claude 保留思考处理：产生这条模型输出的请求终态里记下的对话选择；多个来源取更强的一种（只会单向推进）。
  const thinkingBindings = new Map<string, 'drop_block' | 'strip_thinking'>();
  for (let offset = 0; offset < producerSegmentIds.length; offset += 500) {
    const chunk = producerSegmentIds.slice(offset, offset + 500);
    const chunkIdsJson = JSON.stringify(chunk);
    const sourceRows = prepareCached(database, `
      SELECT DISTINCT source.segment_id AS segment_id, revision.role AS role,
             revision.id AS revision_id, revision.revision_seq AS revision_seq,
             membership.conversation_id AS source_conversation_id,
             model_request.provider_id AS source_provider_id,
             model_request.model_id AS source_model_id,
             model_request.recipe_object_id AS source_recipe_object_id,
             model_request.id AS source_model_request_id,
             model_request.turn_id AS source_turn_id,
             authority.id AS source_authority_snapshot_id,
             authority.content_object_id AS source_authority_content_id,
             model_request.stream_stats_json AS source_stream_stats_json
        FROM context_segment_source AS source
        JOIN message_revision AS revision
          ON revision.id = source.source_id
         AND revision.revision_seq = source.source_revision
        JOIN context_segment AS source_segment
          ON source_segment.id = source.segment_id
         AND source_segment.content_object_id = revision.content_object_id
        LEFT JOIN message_part_of_conversation AS membership
          ON membership.message_id = revision.message_id
        LEFT JOIN model_request_message_link AS model_link
          ON model_link.message_id = revision.message_id
         AND revision.role = 'model'
         AND (revision.revision_seq = 1 OR ${content ? '1' : '0'})
        LEFT JOIN model_request
          ON model_request.id = model_link.model_request_id
         AND EXISTS (SELECT 1 FROM turn AS producer_turn
                      WHERE producer_turn.id = model_request.turn_id
                        AND producer_turn.conversation_id = membership.conversation_id)
        LEFT JOIN authority_snapshot AS authority
          ON authority.id = model_request.authority_snapshot_id
         AND authority.turn_id = model_request.turn_id
       WHERE source.source_kind = 'message_revision'
         AND source.segment_id IN (SELECT value FROM json_each(@ids))
      UNION ALL
      SELECT DISTINCT source.segment_id, NULL AS role, NULL AS revision_id, NULL AS revision_seq,
             call_turn.conversation_id,
             model_request.provider_id, model_request.model_id, model_request.recipe_object_id,
             model_request.id, model_request.turn_id,
             authority.id, authority.content_object_id, model_request.stream_stats_json
        FROM context_segment_source AS source
        JOIN tool_call AS call ON call.id = source.source_id AND call.call_seq = source.source_revision
        JOIN turn AS call_turn ON call_turn.id = call.turn_id
        LEFT JOIN tool_call_source_link AS call_source ON call_source.tool_call_id = call.id
        LEFT JOIN model_request ON model_request.id = call_source.model_request_id
                               AND model_request.turn_id = call.turn_id
        LEFT JOIN authority_snapshot AS authority ON authority.id = model_request.authority_snapshot_id
                                                  AND authority.turn_id = model_request.turn_id
       WHERE source.source_kind = 'tool_call'
         AND ${content ? '1' : '0'}
         AND source.segment_id IN (SELECT value FROM json_each(@ids))
         AND NOT EXISTS (SELECT 1 FROM context_segment_source AS result_source
                          WHERE result_source.segment_id = source.segment_id
                            AND result_source.source_kind = 'tool_model_result')
       ORDER BY segment_id
    `).all({ ids: chunkIdsJson }) as Array<{
      segment_id: string;
      role: string | null;
      revision_id: string | null;
      revision_seq: bigint | null;
      source_conversation_id: string | null;
      source_provider_id: string | null;
      source_model_id: string | null;
      source_recipe_object_id: string | null;
      source_model_request_id: string | null;
      source_turn_id: string | null;
      source_authority_snapshot_id: string | null;
      source_authority_content_id: string | null;
      source_stream_stats_json: string | null;
    }>;
    // Native revisions reuse the content-transfer cache. Only copied items need origin metadata,
    // loaded as one selected batch when the first copied item is encountered.
    const nativeSources = sourceRows.filter(source => source.source_conversation_id === conversationId
      && source.role === 'model' && source.revision_seq !== 1n && source.source_model_request_id);
    if (content && nativeSources.length > 0) {
      const missingNativeMetadata: DomainRow[] = [];
      for (const source of nativeSources) {
        const row = rowsBySegment.get(requireRuntimeId(source.segment_id));
        if (!row) continue;
        const contentId = requireRuntimeId(row.content_id);
        content.mustTransferIds?.add(contentId);
        if (!content.bytes.has(contentId)) {
          missingNativeMetadata.push(contextRecordContentMetadata(row));
        }
      }
      if (missingNativeMetadata.length > 0) {
        collectContextContent(missingNativeMetadata, content, requireCasByteAccess());
      }
    }
    let frozenContent: Map<string, DomainRow> | undefined;
    let nativeSelectors: Map<string, Set<string>> | undefined;
    for (const source of sourceRows) {
      const segmentId = requireRuntimeId(source.segment_id);
      if (source.role !== null) {
        if (source.role.length === 0) throw new Error(`Message ContextSegment ${segmentId} has an invalid role.`);
        const current = roles.get(segmentId) ?? [];
        if (!current.includes(source.role)) current.push(source.role);
        roles.set(segmentId, current);
      }
      // Immutable roles remain available even when the root's original Conversation was deleted.
      // Provider state, recipes and reminder authorities require ownership in this root's scope.
      if (source.source_conversation_id !== conversationId) continue;
      let requestId = source.source_model_request_id;
      if (content && requestId && source.role === 'model' && source.revision_seq !== 1n) {
        const row = rowsBySegment.get(segmentId)!;
        const bytes = content.bytes.get(requireRuntimeId(row.content_id))!;
        const itemKey = nativeMessageRevisionItemKey(bytes.toString('utf8'));
        let proven = !!itemKey && source.revision_id === nativeItemRevisionId(source.source_turn_id!, requestId, itemKey);
        if (itemKey && !proven) {
          let origin = copiedOrigins.get(requestId);
          if (origin === undefined) {
            if (!frozenContent) {
              const ids = [...new Set(nativeSources.flatMap(candidate =>
                [candidate.source_recipe_object_id, candidate.source_authority_content_id].filter((id): id is string => !!id)))];
              frozenContent = readContextFrozenContentMetadata(database, ids);
            }
            const authorityMetadata = frozenContent.get(source.source_authority_content_id!);
            const recipeMetadata = frozenContent.get(source.source_recipe_object_id!);
            if (!authorityMetadata || !recipeMetadata) throw new Error('Native producer has missing frozen content.');
            const [authorityBytes, recipeBytes] = content.cache.readMany([authorityMetadata, recipeMetadata], requireCasByteAccess());
            const authority = JSON.parse(authorityBytes.toString('utf8')) as Record<string, unknown>;
            const recipe = JSON.parse(recipeBytes.toString('utf8')) as Record<string, unknown>;
            origin = typeof authority.turnId === 'string' && typeof recipe.round === 'string'
              ? { turnId: authority.turnId, round: recipe.round } : null;
            copiedOrigins.set(requestId, origin);
          }
          if (origin) {
            nativeSelectors ??= readContextMessageSelectors(database, chunk);
            const originalRevisionId = originalNativeMessageRevisionId(origin.turnId, origin.round, itemKey);
            proven = nativeSelectors.get(segmentId)?.has(`${originalRevisionId}\0${source.revision_seq}`) === true;
          }
        }
        if (!proven) requestId = null; // User-edited revisions retain their Message link, but have no producer.
      }
      const modelSource = requestId && source.source_provider_id && source.source_model_id
        ? { providerId: source.source_provider_id, modelId: source.source_model_id }
        : null;
      const previousSource = modelSources.get(segmentId);
      if (previousSource === undefined) modelSources.set(segmentId, modelSource);
      else if (previousSource && (
        !modelSource
        || previousSource.providerId !== modelSource.providerId
        || previousSource.modelId !== modelSource.modelId
      )) modelSources.set(segmentId, null);
      const previousRequest = requestSources.get(segmentId);
      if (previousRequest === undefined) requestSources.set(segmentId, requestId);
      else if (previousRequest !== requestId) requestSources.set(segmentId, null);
      const recipeObjectId = requestId && typeof source.source_recipe_object_id === 'string' && source.source_recipe_object_id
        ? source.source_recipe_object_id
        : null;
      const previousRecipe = recipeSources.get(segmentId);
      if (previousRecipe === undefined) recipeSources.set(segmentId, recipeObjectId);
      else if (previousRecipe !== recipeObjectId) recipeSources.set(segmentId, null);
      const reminderAuthority = requestId && source.source_authority_snapshot_id && source.source_authority_content_id
        ? { modelRequestId: requestId, authoritySnapshotId: source.source_authority_snapshot_id,
            contentObjectId: source.source_authority_content_id } : null;
      const previousAuthority = reminderAuthorities.get(segmentId);
      if (previousAuthority === undefined) reminderAuthorities.set(segmentId, reminderAuthority);
      else if (previousAuthority && (!reminderAuthority
        || previousAuthority.modelRequestId !== reminderAuthority.modelRequestId
        || previousAuthority.authoritySnapshotId !== reminderAuthority.authoritySnapshotId
        || previousAuthority.contentObjectId !== reminderAuthority.contentObjectId)) reminderAuthorities.set(segmentId, null);
      const binding = requestId ? sourceClaudeThinkingBinding(source.source_stream_stats_json) : undefined;
      if (binding && thinkingBindings.get(segmentId) !== 'strip_thinking') thinkingBindings.set(segmentId, binding);
    }
  }
  rowsBySegment.clear();
  // Both callers transfer a fresh, private array. Replace its rows as they are decoded so the
  // complete joined-row graph does not remain live alongside a separate decoded-record array.
  const records: Array<Record<string, unknown> | ContextMaterializationRecord> = rows;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    records[index] = decodeContextRecord(
      row,
      roles.get(String(row.segment_id)) ?? [],
      modelSources.get(String(row.segment_id)),
      recipeSources.get(String(row.segment_id)),
      thinkingBindings.get(String(row.segment_id)),
      reminderAuthorities.get(String(row.segment_id)),
      requestSources.get(String(row.segment_id))
    );
  }
  return records as ContextMaterializationRecord[];
}

function readContextFrozenContentMetadata(database: Database.Database, ids: readonly string[]): Map<string, DomainRow> {
  const result = new Map<string, DomainRow>();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    for (const metadata of prepareCached(database,
      'SELECT * FROM content_object WHERE id IN (SELECT value FROM json_each(@ids))').all({ ids: JSON.stringify(chunk) }) as DomainRow[]) {
      result.set(requireRuntimeId(metadata.id), metadata);
    }
  }
  return result;
}

/** Immutable origin selectors survive source Conversation deletion and arbitrarily deep forks. */
function readContextMessageSelectors(database: Database.Database, segmentIds: readonly string[]): Map<string, Set<string>> {
  const rows = prepareCached(database, `
    SELECT segment_id, source_id, source_revision FROM context_segment_source
     WHERE source_kind = 'message_revision' AND segment_id IN (SELECT value FROM json_each(@ids))
  `).all({ ids: JSON.stringify(segmentIds) }) as Array<{ segment_id: string; source_id: string; source_revision: bigint }>;
  const result = new Map<string, Set<string>>();
  for (const source of rows) {
    let selectors = result.get(source.segment_id);
    if (!selectors) result.set(source.segment_id, selectors = new Set());
    selectors.add(`${source.source_id}\0${source.source_revision}`);
  }
  return result;
}

function contextRecordContentMetadata(row: Record<string, unknown>): DomainRow {
  return DOMAIN_REPOSITORIES.codec('ContentObject').decode({
    id: row.content_id,
    content_type: row.content_type,
    sha256: row.content_sha256,
    byte_length: row.content_byte_length,
    storage_key: row.content_storage_key,
    created_at: row.content_created_at
  });
}

/** ModelRequest.stream_stats_json 里持久化的 Claude 保留思考处理；没有或形状不对时为空。 */
function sourceClaudeThinkingBinding(value: unknown): 'drop_block' | 'strip_thinking' | undefined {
  let stats: unknown = value;
  if (typeof value === 'string') {
    try {
      stats = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const binding = stats && typeof stats === 'object' && !Array.isArray(stats)
    ? (stats as Record<string, unknown>).claudeThinkingBinding
    : undefined;
  return binding === 'drop_block' || binding === 'strip_thinking' ? binding : undefined;
}

function decodeContextRecord(
  row: Record<string, unknown>,
  messageRoles: readonly string[],
  modelSource?: ContextModelSource | null,
  sourceRecipeObjectId?: string | null,
  sourceThinkingBinding?: 'drop_block' | 'strip_thinking',
  sourceReminderAuthority?: ContextReminderAuthoritySource | null,
  sourceModelRequestId?: string | null
): ContextMaterializationRecord {
  const segmentKind = typeof row.segment_kind === 'string' ? row.segment_kind : '';
  let messageRole: string | null = null;
  if (segmentKind === 'message') {
    if (messageRoles.length !== 1) {
      throw new Error(`Message ContextSegment ${String(row.segment_id)} must resolve exactly one immutable MessageRevision role.`);
    }
    messageRole = messageRoles[0];
  }
  return {
    node: DOMAIN_REPOSITORIES.codec('ContextSequenceNode').decode({
      id: row.node_id,
      parent_node_id: row.node_parent_node_id,
      segment_id: row.node_segment_id,
      created_at: row.node_created_at
    }),
    segment: DOMAIN_REPOSITORIES.codec('ContextSegment').decode({
      id: row.segment_id,
      content_object_id: row.segment_content_object_id,
      segment_kind: row.segment_kind,
      created_at: row.segment_created_at
    }),
    contentObject: contextRecordContentMetadata(row),
    messageRole,
    ...(modelSource ? { modelSource } : {}),
    ...(sourceModelRequestId ? { sourceModelRequestId } : {}),
    ...(sourceModelRequestId && sourceRecipeObjectId ? { sourceRecipeObjectId } : {}),
    ...(sourceModelRequestId && sourceRecipeObjectId && sourceReminderAuthority ? { sourceReminderAuthority } : {}),
    ...(messageRole === 'model' && sourceThinkingBinding ? { sourceClaudeThinkingBinding: sourceThinkingBinding } : {})
  };
}

function nullableRuntimeId(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string or NULL.`);
  return value;
}

function nonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new TypeError(`${label} must be a non-negative safe SQLite INTEGER.`);
  }
  return Number(value);
}

function executeSnapshot(
  database: Database.Database,
  reads: RepositoryRead[],
  commitSeq: bigint
): SnapshotBarrier<Array<DomainRow | DomainRow[] | null>> {
  if (!Array.isArray(reads)) throw new TypeError('Snapshot reads must be an array.');
  database.exec('BEGIN');
  try {
    assertDatabaseBinding(database, data.binding);
    const snapshot = reads.map((read) => executeRead(database, read));
    database.exec('COMMIT');
    return { snapshotCommitSeq: commitSeq.toString(), snapshot };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function executeSnapshotAll(
  database: Database.Database,
  read: RepositoryListRead,
  commitSeq: bigint
): SnapshotBarrier<DomainRow[]> {
  const orderColumn = read.orderBy?.column ?? 'id';
  if (read.orderBy?.direction !== 'asc'
    || (orderColumn !== 'id' && (read.domain !== 'ModelRequest' || orderColumn !== 'request_seq'))) {
    throw new TypeError('snapshotAll requires id order, or ModelRequest request_seq order.');
  }
  database.exec('BEGIN');
  try {
    assertDatabaseBinding(database, data.binding);
    const rows: DomainRow[] = [];
    let afterId = read.afterId;
    let keyset = read.keyset;
    for (;;) {
      const page = executeRead(database, { ...read,
        ...(orderColumn === 'id' ? (afterId ? { afterId } : {}) : (keyset ? { keyset } : {})) });
      if (!Array.isArray(page)) throw new TypeError('snapshotAll list did not return rows.');
      rows.push(...page);
      if (page.length < read.limit) break;
      const lastId = page[page.length - 1]?.id;
      if (typeof lastId !== 'string' || lastId.length === 0 || lastId === afterId) {
        throw new Error('snapshotAll pagination did not advance.');
      }
      afterId = lastId;
      if (orderColumn !== 'id') {
        keyset = { column: orderColumn, value: page[page.length - 1]![orderColumn] as bigint | string,
          id: lastId, direction: 'after' };
      }
    }
    database.exec('COMMIT');
    return { snapshotCommitSeq: commitSeq.toString(), snapshot: rows };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function executeToolFactsSnapshot(
  database: Database.Database,
  toolCallIdInput: string,
  commitSeq: bigint
): SnapshotBarrier<ToolFactsSnapshot> {
  const toolCallId = requireRuntimeId(toolCallIdInput);
  database.exec('BEGIN');
  try {
    assertDatabaseBinding(database, data.binding);
    const toolCallRead = executeRead(
      database,
      DOMAIN_REPOSITORIES.domain('ToolCall').get(toolCallId)
    );
    if (Array.isArray(toolCallRead)) throw new TypeError('ToolCall fixed read returned a list.');
    const executionsRead = executeRead(
      database,
      DOMAIN_REPOSITORIES.domain('ToolExecution').list({
        where: { tool_call_id: toolCallId },
        limit: 2
      })
    );
    if (!Array.isArray(executionsRead)) throw new TypeError('ToolExecution fixed read did not return a list.');

    let turn: DomainRow | null = null;
    let leases: DomainRow[] = [];
    let conversation: DomainRow | null = null;
    if (toolCallRead) {
      const turnId = requireRuntimeId(toolCallRead.turn_id);
      const turnRead = executeRead(database, DOMAIN_REPOSITORIES.domain('Turn').get(turnId));
      if (Array.isArray(turnRead)) throw new TypeError('Turn fixed read returned a list.');
      turn = turnRead;
      const leasesRead = executeRead(
        database,
        DOMAIN_REPOSITORIES.domain('ExecutionLease').list({
          where: { turn_id: turnId },
          limit: 2
        })
      );
      if (!Array.isArray(leasesRead)) throw new TypeError('ExecutionLease fixed read did not return a list.');
      leases = leasesRead;
      if (turn) {
        const conversationId = requireRuntimeId(turn.conversation_id);
        const conversationRead = executeRead(
          database,
          DOMAIN_REPOSITORIES.domain('Conversation').get(conversationId)
        );
        if (Array.isArray(conversationRead)) throw new TypeError('Conversation fixed read returned a list.');
        conversation = conversationRead;
      }
    }
    database.exec('COMMIT');
    return {
      snapshotCommitSeq: commitSeq.toString(),
      snapshot: {
        toolCall: toolCallRead,
        executions: executionsRead,
        turn,
        leases,
        conversation
      }
    };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function executeProcessOutputRegistrationMismatches(
  database: Database.Database
): ProcessOutputRegistrationMismatch[] {
  const rows = prepareCached(database, `
    SELECT process.id AS process_id,
           CAST(process.retained_chunks AS TEXT) AS expected_chunks,
           CAST(COUNT(chunk.id) AS TEXT) AS registered_chunks,
           CAST(process.retained_bytes AS TEXT) AS expected_bytes,
           CAST(COALESCE(SUM(chunk.byte_length), 0) AS TEXT) AS registered_bytes
      FROM process NOT INDEXED
      LEFT JOIN process_output_chunk AS chunk ON chunk.process_id = process.id
     WHERE process.status IN ('exited', 'cancelled', 'timed_out', 'output_limit_exceeded')
     GROUP BY process.id
    HAVING COUNT(chunk.id) <> process.retained_chunks
        OR COALESCE(SUM(chunk.byte_length), 0) <> process.retained_bytes
        OR (process.retained_chunks > 0 AND MIN(chunk.chunk_seq) <> 1)
        OR (process.retained_chunks > 0 AND MAX(chunk.chunk_seq) <> process.retained_chunks)
     ORDER BY process.id ASC
  `).all() as Array<{
    process_id: string;
    expected_chunks: string;
    registered_chunks: string;
    expected_bytes: string;
    registered_bytes: string;
  }>;
  return rows.map((row) => ({
    processId: requireRuntimeId(row.process_id),
    expectedChunks: requireNonNegativeIntegerString(row.expected_chunks, 'Process.retained_chunks'),
    registeredChunks: requireNonNegativeIntegerString(row.registered_chunks, 'registered ProcessOutputChunk count'),
    expectedBytes: requireNonNegativeIntegerString(row.expected_bytes, 'Process.retained_bytes'),
    registeredBytes: requireNonNegativeIntegerString(row.registered_bytes, 'registered ProcessOutputChunk bytes')
  }));
}

function executeEffectReceiptReconciliationCandidates(
  database: Database.Database
): EffectReceiptReconciliationCandidate[] {
  // Closed range bounds (`>=` + `<=`) preserve exact equality semantics while bypassing SQLite's
  // `INDEX_ONE_VALUE` rule when `sqlite_stat1` was sampled at idle (`stat = 'N N'`).
  const rows = prepareCached(database, `
    WITH active_tool_status(status) AS (
      VALUES ('pending'), ('executing'), ('waiting_approval'), ('waiting_answer')
    ), active_op_status(status) AS (
      VALUES ('pending'), ('executing'), ('waiting_answer')
    )
    SELECT intent.id AS effect_intent_id, receipt.id AS effect_receipt_id
      FROM active_tool_status
      CROSS JOIN tool_call AS tool_call_row INDEXED BY ix_tool_call_02
        ON tool_call_row.status >= active_tool_status.status
       AND tool_call_row.status <= active_tool_status.status
      CROSS JOIN operation AS operation_row
      CROSS JOIN attempt AS attempt_row
      CROSS JOIN effect_intent AS intent
      CROSS JOIN effect_receipt AS receipt
     WHERE operation_row.tool_call_id = tool_call_row.id
       AND operation_row.owner_kind <> 'interaction_request'
       AND attempt_row.operation_id = operation_row.id
       AND intent.attempt_id = attempt_row.id
       AND receipt.attempt_id = attempt_row.id
       AND intent.dispatch_state = 'receipt_written'
       AND intent.effect_kind <> 'subagent_spawn'
       AND (
         operation_row.status IN ('pending', 'executing', 'waiting_answer')
         OR tool_call_row.status = 'executing'
       )
    UNION ALL
    SELECT intent.id AS effect_intent_id, receipt.id AS effect_receipt_id
      FROM active_op_status
      CROSS JOIN operation AS operation_row INDEXED BY ix_operation_03
        ON operation_row.status >= active_op_status.status
       AND operation_row.status <= active_op_status.status
      CROSS JOIN attempt AS attempt_row
      CROSS JOIN effect_intent AS intent
      CROSS JOIN effect_receipt AS receipt
     WHERE operation_row.tool_call_id IS NULL
       AND operation_row.owner_kind NOT IN ('model_request', 'answer_bridge', 'child_execution')
       AND attempt_row.operation_id = operation_row.id
       AND intent.attempt_id = attempt_row.id
       AND receipt.attempt_id = attempt_row.id
       AND intent.dispatch_state = 'receipt_written'
       AND intent.effect_kind <> 'subagent_spawn'
     ORDER BY effect_intent_id ASC
  `).all() as Array<{ effect_intent_id: string; effect_receipt_id: string }>;
  return rows.map((row) => ({
    effectIntentId: requireRuntimeId(row.effect_intent_id),
    effectReceiptId: requireRuntimeId(row.effect_receipt_id)
  }));
}

function executeChildConversationOriginCandidates(
  database: Database.Database
): ChildConversationOriginCandidate[] {
  const rows = prepareCached(database, `
    SELECT child.id AS child_execution_id
      FROM child_execution AS child
      LEFT JOIN conversation_origin_link AS origin
        ON origin.conversation_id = child.child_conversation_id
     WHERE origin.id IS NULL
     ORDER BY child.id ASC
  `).all() as Array<{ child_execution_id: string }>;
  return rows.map((row) => ({ childExecutionId: requireRuntimeId(row.child_execution_id) }));
}

function executeChildProcessCleanupMaterializationCandidates(
  database: Database.Database
): ChildProcessCleanupMaterializationCandidate[] {
  const rows = prepareCached(database, `
    SELECT turn_link.id AS turn_link_id,
           turn_link.interruption_request_id AS interruption_request_id,
           turn_link.turn_id AS turn_id,
           source_link.id AS source_link_id,
           source_link.process_id AS process_id
      FROM child_interruption_turn_link AS turn_link
      CROSS JOIN process_completion_source_link AS source_link
        ON source_link.source_turn_id = turn_link.turn_id
      LEFT JOIN child_interruption_process_cleanup AS cleanup
        ON cleanup.interruption_request_id = turn_link.interruption_request_id
       AND cleanup.process_id = source_link.process_id
     WHERE cleanup.id IS NULL
     ORDER BY turn_link.id ASC, source_link.id ASC
  `).all() as Array<{
    turn_link_id: string;
    interruption_request_id: string;
    turn_id: string;
    source_link_id: string;
    process_id: string;
  }>;
  return rows.map((row) => ({
    turnLinkId: requireRuntimeId(row.turn_link_id),
    interruptionRequestId: requireRuntimeId(row.interruption_request_id),
    turnId: requireRuntimeId(row.turn_id),
    sourceLinkId: requireRuntimeId(row.source_link_id),
    processId: requireRuntimeId(row.process_id)
  }));
}

function executeRead(database: Database.Database, read: RepositoryRead): DomainRow | DomainRow[] | null {
  const repository = DOMAIN_REPOSITORIES.domain(read.domain);
  const schema = repository.schema;
  if (read.kind === 'collaborationCapacity') {
    repository.collaborationCapacity(read.rootConversationId);
    return { active_count: collaborationActiveChildCount(database, read.rootConversationId) };
  }
  if (read.kind === 'conversationMessagePrefix') {
    // Revalidate at the worker boundary; this is a fixed domain read, not arbitrary range SQL.
    repository.conversationMessagePrefix(read.conversationId, read.throughMessageSeq);
    const rows = prepareCached(database, `
      SELECT * FROM message_part_of_conversation
       WHERE conversation_id = @conversation_id AND message_seq <= @through_message_seq
       ORDER BY message_seq ASC
    `).all({ conversation_id: read.conversationId, through_message_seq: read.throughMessageSeq });
    return (rows as Array<Record<string, unknown>>).map((row) => repository.codec.decode(row));
  }
  if (read.kind === 'get') {
    const row = prepareCached(database, `SELECT * FROM ${quote(schema.table)} WHERE id = ?`).get(requireRuntimeId(read.id));
    return row ? repository.codec.decode(row as Record<string, unknown>) : null;
  }
  if (!Number.isSafeInteger(read.limit) || read.limit <= 0 || read.limit > 1000) {
    throw new RangeError('Repository list limit must be an integer from 1 to 1000.');
  }
  const encodedWhere = repository.codec.encodeWhere(read.where ?? {});
  const orderColumn = read.orderBy?.column ?? 'id';
  if (!repository.codec.hasColumn(orderColumn)) throw new Error(`${schema.repository} cannot order by ${orderColumn}.`);
  const disarmStatusIndex = orderColumn !== 'status'
    && hasSelectiveParentFilter(encodedWhere, read.toolConversationId !== undefined);
  const whereKeys = Object.keys(encodedWhere);
  const bypassOneValueIndex = !disarmStatusIndex
    && read.toolConversationId === undefined
    && whereKeys.every((key) => key === 'status' || key === 'state' || key === 'dispatch_state' || key === 'effect_kind');
  const predicates: string[] = [];
  const parameters: EncodedRow & { __after_id?: string; __limit?: bigint } = {};
  for (const [name, value] of Object.entries(encodedWhere)) {
    if (value === null) predicates.push(`${quote(name)} IS NULL`);
    else if (name === 'status' && disarmStatusIndex) {
      // Prevent un-analyzed SQLite plans from choosing single-column ix_*_status over high-selectivity
      // entity foreign-key indexes (turn_id, tool_call_id, operation_id, attempt_id, owner_kind+owner_id).
      predicates.push(`+${quote(name)} = @${name}`);
      parameters[name] = value;
    } else if (
      bypassOneValueIndex
      && typeof value === 'string'
      && (name === 'status' || name === 'state' || name === 'dispatch_state')
      && read.keyset?.column !== name
    ) {
      // Closed range bounds bypass SQLite `where.c`'s `INDEX_ONE_VALUE` suppression when `sqlite_stat1`
      // recorded idle-state skew (`stat = 'N N'`), restoring O(log N) B-tree seeks for active/pending rows.
      predicates.push(`(${quote(name)} >= @${name} AND ${quote(name)} <= @${name})`);
      parameters[name] = value;
    } else {
      predicates.push(`${quote(name)} = @${name}`);
      parameters[name] = value;
    }
  }
  const direction = read.orderBy?.direction === 'desc' ? 'DESC' : 'ASC';
  if (read.afterId !== undefined) {
    if (orderColumn !== 'id' || direction !== 'ASC') throw new TypeError('Repository afterId pagination requires id ascending order.');
    parameters.__after_id = requireRuntimeId(read.afterId);
    predicates.push(`${quote('id')} > @__after_id`);
  }
  if (read.keyset) {
    if (read.afterId !== undefined) throw new TypeError('Cannot combine afterId and keyset cursors.');
    const column = repository.codec.column(read.keyset.column);
    if (!column || column.type === 'BLOB' || column.json || column.nullable || read.keyset.column !== orderColumn) throw new TypeError('Keyset requires its non-null scalar order column.');
    if (!['before', 'after'].includes(read.keyset.direction)) throw new TypeError('Keyset direction must be before or after.');
    const encoded = repository.codec.encodeWhere({ [column.name]: read.keyset.value });
    parameters.__keyset_value = encoded[column.name];
    parameters.__keyset_id = requireRuntimeId(read.keyset.id);
    const operator = read.keyset.direction === 'after' ? '>' : '<';
    predicates.push(`(${quote(column.name)} ${operator} @__keyset_value OR (${quote(column.name)} = @__keyset_value AND ${quote('id')} ${operator} @__keyset_id))`);
  }
  if (read.collaborationBacklog !== undefined) {
    if (read.collaborationBacklog !== true || schema.key !== 'RuntimeDelivery') throw new TypeError('Collaboration backlog scope is only valid for RuntimeDelivery.');
    predicates.push(COLLABORATION_BACKLOG_PREDICATE);
  }
  if (read.collaborationConversationId !== undefined) {
    if (schema.key !== 'CollaborationMessage') throw new TypeError('Mailbox scope is only valid for CollaborationMessage.');
    parameters.__mailbox_conversation = requireRuntimeId(read.collaborationConversationId);
    predicates.push(`(EXISTS (SELECT 1 FROM collaboration_message_source_link AS source WHERE source.message_id = collaboration_message.id AND source.conversation_id = @__mailbox_conversation) OR EXISTS (SELECT 1 FROM collaboration_message_target_link AS target WHERE target.message_id = collaboration_message.id AND target.conversation_id = @__mailbox_conversation))`);
  }
  if (read.toolConversationId !== undefined) {
    if (schema.key !== 'ToolCall') throw new TypeError('Tool conversation scope is only valid for ToolCall.');
    parameters.__tool_conversation = requireRuntimeId(read.toolConversationId);
    predicates.push('tool_call.turn_id IN (SELECT id FROM turn WHERE conversation_id = @__tool_conversation)');
  }
  if (read.collaborationRootConversationId !== undefined) {
    if (schema.key !== 'ChildExecution') throw new TypeError('Collaboration roster scope is only valid for ChildExecution.');
    parameters.__collaboration_root = requireRuntimeId(read.collaborationRootConversationId);
    predicates.push(COLLABORATION_ROSTER_PREDICATE);
  }
  if (read.collaborationProjectScope !== undefined) {
    // Revalidate the fixed read contract at the worker boundary as well as at construction.
    repository.list(read);
    const scope = read.collaborationProjectScope;
    parameters.__collaboration_caller = requireRuntimeId(scope.callerConversationId);
    predicates.push(`conversation.status = 'active'`, 'conversation.id <> @__collaboration_caller',
      'NOT EXISTS (SELECT 1 FROM child_execution AS child WHERE child.child_conversation_id = conversation.id)');
    if (scope.projectContextId === null) {
      predicates.push('NOT EXISTS (SELECT 1 FROM conversation_project_link AS project WHERE project.conversation_id = conversation.id)');
    } else {
      parameters.__collaboration_project = requireRuntimeId(scope.projectContextId);
      // Drive a bound project's candidates from its indexed membership, not all other projects.
      predicates.push('conversation.id IN (SELECT project.conversation_id FROM conversation_project_link AS project WHERE project.project_context_id = @__collaboration_project)');
    }
  }
  parameters.__limit = BigInt(read.limit);
  const sql = `SELECT * FROM ${quote(schema.table)}${predicates.length ? ` WHERE ${predicates.join(' AND ')}` : ''} ORDER BY ${quote(orderColumn)} ${direction}${orderColumn === 'id' ? '' : `, id ${direction}`} LIMIT @__limit`;
  return (prepareCached(database, sql).all(parameters) as Array<Record<string, unknown>>).map((row) => repository.codec.decode(row));
}

const SELECTIVE_PARENT_FILTER_KEYS = [
  'turn_id',
  'tool_call_id',
  'operation_id',
  'attempt_id',
  'process_id',
  'child_execution_id',
  'model_request_id'
] as const;

function hasSelectiveParentFilter(encodedWhere: EncodedRow, hasToolConversationScope = false): boolean {
  if (hasToolConversationScope) return true;
  if (encodedWhere.status === undefined || encodedWhere.status === null) return false;
  for (const key of SELECTIVE_PARENT_FILTER_KEYS) {
    if (encodedWhere[key] !== undefined && encodedWhere[key] !== null) return true;
  }
  return encodedWhere.owner_kind !== undefined && encodedWhere.owner_kind !== null
    && encodedWhere.owner_id !== undefined && encodedWhere.owner_id !== null;
}

function readAllDomainRowsOnConnection(
  database: Database.Database,
  domain: string,
  where: DomainRow = {}
): DomainRow[] {
  const repository = DOMAIN_REPOSITORIES.domain(domain);
  const rows: DomainRow[] = [];
  let afterId: string | undefined;
  const hasWhere = Object.keys(where).length > 0;
  for (;;) {
    const page = executeRead(database, repository.list({
      ...(hasWhere ? { where } : {}),
      orderBy: { column: 'id', direction: 'asc' },
      ...(afterId ? { afterId } : {}),
      limit: 1000
    }));
    if (!Array.isArray(page)) throw new TypeError(`${domain} list did not return rows.`);
    rows.push(...page);
    if (page.length < 1000) break;
    const lastId = page[page.length - 1]?.id;
    if (typeof lastId !== 'string' || lastId.length === 0 || lastId === afterId) {
      throw new Error(`${domain} pagination did not advance.`);
    }
    afterId = lastId;
  }
  return rows;
}

function readSingleRowOnConnection(
  database: Database.Database,
  domain: string,
  id: string
): DomainRow | null {
  const row = executeRead(database, DOMAIN_REPOSITORIES.domain(domain).get(id));
  return row && !Array.isArray(row) ? row : null;
}

function executeFinalOutputFenceRead(
  database: Database.Database,
  input: FinalOutputFenceReadInput
): FinalOutputFenceReadBundle {
  const turnId = requireRuntimeId(input.turnId);
  const modelRequestId = requireRuntimeId(input.modelRequestId);
  const fences = executeRead(database, DOMAIN_REPOSITORIES.domain('TurnFinalOutputFence').list({
    where: { turn_id: turnId },
    orderBy: { column: 'id', direction: 'asc' },
    limit: 2
  }));
  if (!Array.isArray(fences)) throw new TypeError('TurnFinalOutputFence list did not return rows.');
  const turn = readSingleRowOnConnection(database, 'Turn', turnId);
  const modelRequest = readSingleRowOnConnection(database, 'ModelRequest', modelRequestId);
  const toolCallSourceLinks = executeRead(database, DOMAIN_REPOSITORIES.domain('ToolCallSourceLink').list({
    where: { model_request_id: modelRequestId },
    orderBy: { column: 'id', direction: 'asc' },
    limit: 500
  }));
  if (!Array.isArray(toolCallSourceLinks)) throw new TypeError('ToolCallSourceLink list did not return rows.');
  // Deliberately do NOT narrow by target_conversation_id so any anomalous delivery targeting this
  // Turn is still observed by the fail-closed fence check.
  const pendingDeliveries = readAllDomainRowsOnConnection(database, 'RuntimeDelivery', {
    target_turn_id: turnId,
    phase: 'current_turn',
    state: 'pending'
  });
  return { fences, turn, modelRequest, toolCallSourceLinks, pendingDeliveries };
}

function executeColdRecoveryInventory(
  database: Database.Database,
  input: ColdRecoveryInventoryInput
): ColdRecoveryInventory {
  if (input.scope !== 'phase_d' && input.scope !== 'phase_f' && input.scope !== 'all') {
    throw new TypeError(`Unsupported cold recovery inventory scope: ${String(input.scope)}`);
  }
  const conversationId = input.conversationId === undefined ? undefined : requireRuntimeId(input.conversationId);
  const result: ColdRecoveryInventory = {};
  if (input.scope === 'phase_d' || input.scope === 'all') {
    result.phaseD = {
      effectReceiptCandidates: input.includeReceiptCandidates === false
        ? []
        : executeEffectReceiptReconciliationCandidates(database),
      dispatchedEffectIntents: readAllDomainRowsOnConnection(database, 'EffectIntent', { dispatch_state: 'dispatched' }),
      pendingFileChangeSets: readAllDomainRowsOnConnection(database, 'FileChangeSet', { status: 'pending' }),
      activeTurns: readAllDomainRowsOnConnection(database, 'Turn', {
        status: 'active',
        ...(conversationId === undefined ? {} : { conversation_id: conversationId })
      })
    };
  }
  if (input.scope === 'phase_f' || input.scope === 'all') {
    result.phaseF = {
      childConversationOriginCandidates: executeChildConversationOriginCandidates(database),
      activeChildTurnLinks: readAllDomainRowsOnConnection(database, 'ChildExecutionActiveTurnLink'),
      waitingOperations: readAllDomainRowsOnConnection(database, 'Operation', { status: 'waiting_answer' }),
      availableInbox: readAllDomainRowsOnConnection(database, 'RuntimeInboxItem', { state: 'available' }),
      pendingDeliveries: readAllDomainRowsOnConnection(database, 'RuntimeDelivery', { state: 'pending' }),
      waitingToolExecutions: readAllDomainRowsOnConnection(database, 'ToolExecution', { status: 'waiting_answer' }),
      interruptingChildren: readAllDomainRowsOnConnection(database, 'ChildExecution', { status: 'interrupting' }),
      interruptedEmptyBridges: readAllDomainRowsOnConnection(database, 'AnswerBridge', {
        status: 'interrupted',
        current_submission_id: null
      })
    };
  }
  return result;
}

function executeInspectConversationSubtree(
  database: Database.Database,
  rootConversationIdInput: string
): ConversationSubtreeInspectionSnapshot | null {
  const rootConversationId = requireRuntimeId(rootConversationIdInput);
  const readEntry = (id: string) => ({
    conversation: readSingleRowOnConnection(database, 'Conversation', id),
    childExecutions: readAllDomainRowsOnConnection(database, 'ChildExecution', { child_conversation_id: id }),
    origins: readAllDomainRowsOnConnection(database, 'ConversationOriginLink', { source_conversation_id: id })
  });

  const rootEntry = readEntry(rootConversationId);
  if (!rootEntry.conversation) return null;

  const conversations: DomainRow[] = [];
  const targetChildExecutions: DomainRow[] = [];
  const agentOrigins: DomainRow[] = [];
  const sourceOrigins: DomainRow[] = [];
  const targetConversationIds = new Set<string>();
  const hasChildExecutionByConversation = new Map<string, boolean>();

  const admitConversation = (
    id: string,
    entry: { conversation: DomainRow; childExecutions: DomainRow[]; origins: DomainRow[] }
  ): void => {
    targetConversationIds.add(id);
    conversations.push(entry.conversation);
    targetChildExecutions.push(...entry.childExecutions);
    sourceOrigins.push(...entry.origins);
    hasChildExecutionByConversation.set(id, entry.childExecutions.length > 0);
  };

  admitConversation(rootConversationId, {
    conversation: rootEntry.conversation,
    childExecutions: rootEntry.childExecutions,
    origins: rootEntry.origins
  });

  let currentOrigins: Array<{ sourceId: string; origins: DomainRow[] }> = [
    { sourceId: rootConversationId, origins: rootEntry.origins }
  ];
  while (currentOrigins.length > 0) {
    const fetched = new Map<string, ReturnType<typeof readEntry>>();
    for (const { sourceId, origins } of currentOrigins) {
      for (const origin of origins) {
        const childConversationId = String(origin.conversation_id);
        if (childConversationId === sourceId) continue;
        if (!hasChildExecutionByConversation.has(childConversationId) && !fetched.has(childConversationId)) {
          const entry = readEntry(childConversationId);
          fetched.set(childConversationId, entry);
          hasChildExecutionByConversation.set(childConversationId, entry.childExecutions.length > 0);
        }
      }
    }
    const nextOrigins: Array<{ sourceId: string; origins: DomainRow[] }> = [];
    for (const { sourceId, origins } of currentOrigins) {
      for (const origin of origins) {
        const childConversationId = String(origin.conversation_id);
        if (childConversationId === sourceId) continue;
        if (!hasChildExecutionByConversation.get(childConversationId)) continue;
        agentOrigins.push(origin);
        if (targetConversationIds.has(childConversationId)) continue;
        const childEntry = fetched.get(childConversationId);
        if (!childEntry?.conversation) continue;
        admitConversation(childConversationId, {
          conversation: childEntry.conversation,
          childExecutions: childEntry.childExecutions,
          origins: childEntry.origins
        });
        if (childEntry.origins.length > 0) {
          nextOrigins.push({ sourceId: childConversationId, origins: childEntry.origins });
        }
      }
    }
    currentOrigins = nextOrigins;
  }

  const scopeConversationIds = [...targetConversationIds];
  const scopeChildExecutionIds = [...new Set(targetChildExecutions.map((row) => String(row.id)))];
  const targetChildExecutionIds = new Set(scopeChildExecutionIds);

  const targetTurns = scopeConversationIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'Turn', { conversation_id: id, status: 'active' })
  );
  const targetLeases = scopeConversationIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'ExecutionLease', { conversation_id: id })
  );
  const activeChildTurnLinks = scopeChildExecutionIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'ChildExecutionActiveTurnLink', { child_execution_id: id })
  );
  const targetPendingIntentLinks = scopeChildExecutionIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'ChildExecutionIntentLink', { child_execution_id: id, state: 'pending' })
  );
  const childTurnLinks = scopeChildExecutionIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'ChildExecutionTurnLink', { child_execution_id: id })
  );
  const parentLinks = scopeChildExecutionIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'ChildExecutionParentLink', { child_execution_id: id })
  );
  const answerBridges = scopeChildExecutionIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'AnswerBridge', { child_execution_id: id })
  );
  const targetDeliveries = scopeConversationIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'RuntimeDelivery', { target_conversation_id: id })
  );
  const targetProcessSources = scopeConversationIds.flatMap((id) =>
    readAllDomainRowsOnConnection(database, 'ProcessCompletionSourceLink', { conversation_id: id })
  );
  const allQueuedUnassignedIntents = readAllDomainRowsOnConnection(database, 'TurnIntent', { turn_id: null, state: 'queued' });
  const allWaitingAnswerOperations = readAllDomainRowsOnConnection(database, 'Operation', { status: 'waiting_answer' });

  const queued = allQueuedUnassignedIntents.filter((intent) =>
    targetConversationIds.has(String(intent.conversation_id))
  );
  const bridgeIds = new Set(answerBridges.map((bridge) => String(bridge.id)));
  const directParentWaits = allWaitingAnswerOperations.filter((operation) =>
    (operation.owner_kind === 'child_execution' && targetChildExecutionIds.has(String(operation.owner_id)))
    || (operation.owner_kind === LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND && bridgeIds.has(String(operation.owner_id)))
  );
  const hasAnyContinuationWaitingOp = scopeChildExecutionIds.length > 0 && allWaitingAnswerOperations.some((operation) =>
    operation.owner_kind === CHILD_INTENT_ANSWER_WAIT_OWNER_KIND
    || operation.owner_kind === CHILD_TURN_ANSWER_WAIT_OWNER_KIND
  );
  const continuationWaits: Array<{ operation: DomainRow; childExecutionId: string }> = hasAnyContinuationWaitingOp
    ? scopeChildExecutionIds.flatMap((childExecutionId) =>
        readChildContinuationWaitFacts(database, { childExecutionId, status: 'waiting_answer' })
          .operations.map((operation) => ({ operation, childExecutionId }))
      )
    : [];
  const parentWaits = [...directParentWaits, ...continuationWaits.map(({ operation }) => operation)];

  const activeTurnIds = targetTurns.filter((row) => row.status === 'active').map((row) => String(row.id));
  const executingToolCalls = activeTurnIds.flatMap((turnId) =>
    readAllDomainRowsOnConnection(database, 'ToolCall', { turn_id: turnId, status: 'executing' })
  );
  const answerSubmissions = answerBridges.flatMap((bridge) =>
    readAllDomainRowsOnConnection(database, 'AnswerSubmission', { answer_bridge_id: String(bridge.id) })
  );
  const queuedIntents: Array<{ intent: DomainRow; revisionSeq: string }> = [];
  for (const intent of queued) {
    const childLinks = readAllDomainRowsOnConnection(database, 'ChildExecutionIntentLink', {
      turn_intent_id: String(intent.id)
    });
    if (childLinks.length > 0) continue;
    const revisions = readAllDomainRowsOnConnection(database, 'TurnIntentRevision', {
      intent_id: String(intent.id)
    });
    const revisionSeq = revisions.reduce((maximum, revision) => {
      const seq = BigInt(revision.revision_seq as bigint);
      return seq > maximum ? seq : maximum;
    }, 0n);
    queuedIntents.push({ intent, revisionSeq: revisionSeq.toString() });
  }

  const rootChild = targetChildExecutions.find((row) => row.child_conversation_id === rootConversationId);
  const rootParentLink = rootChild ? parentLinks.find((row) => row.child_execution_id === rootChild.id) : undefined;
  const rootParentTurn = rootParentLink
    ? readSingleRowOnConnection(database, 'Turn', String(rootParentLink.parent_turn_id))
    : null;
  const rootParentTerminations = rootParentTurn?.status === 'terminated'
    ? readAllDomainRowsOnConnection(database, 'TurnTermination', { turn_id: String(rootParentTurn.id) })
    : [];
  const rootChildDetached = rootParentTurn?.status === 'terminated'
    && rootParentTerminations[0]?.terminal_status === 'completed';

  const processIds = [...new Set(targetProcessSources.map((row) => String(row.process_id)))];
  const processes: DomainRow[] = [];
  for (const processId of processIds) {
    const row = readSingleRowOnConnection(database, 'Process', processId);
    if (row) processes.push(row);
  }
  const processReceipts = processIds.flatMap((processId) =>
    readAllDomainRowsOnConnection(database, 'ProcessReceipt', { process_id: processId })
  );
  const processDispatches = processReceipts.flatMap((receipt) =>
    readAllDomainRowsOnConnection(database, 'ProcessCompletionDispatch', { process_receipt_id: String(receipt.id) })
  );

  const answerInboxItems = answerSubmissions.flatMap((submission) =>
    readAllDomainRowsOnConnection(database, 'RuntimeInboxItem', {
      source_kind: 'answer_submission',
      source_id: String(submission.id)
    })
  );
  const answerDeliveries = answerInboxItems.flatMap((inbox) =>
    readAllDomainRowsOnConnection(database, 'RuntimeDelivery', { inbox_item_id: String(inbox.id) })
  );

  const wakesByDeliveryMap = new Map<string, DomainRow[]>();
  const pendingDeliveryIds = new Set<string>();
  for (const row of targetDeliveries) {
    if (row.state === 'pending') pendingDeliveryIds.add(String(row.id));
  }
  for (const row of answerDeliveries) {
    if (row.state === 'pending') pendingDeliveryIds.add(String(row.id));
  }
  for (const deliveryId of pendingDeliveryIds) {
    wakesByDeliveryMap.set(
      deliveryId,
      readAllDomainRowsOnConnection(database, 'RuntimeDeliveryWake', { delivery_id: deliveryId })
    );
  }

  const parentNotices: ConversationSubtreeInspectionSnapshot['parentNotices'] = [];
  const continuationsByDeliveryMap = new Map<string, { intent: DomainRow; childLinks: DomainRow[] }>();
  for (const delivery of answerDeliveries) {
    if (targetConversationIds.has(String(delivery.target_conversation_id))) continue;
    let pendingInput: { link: DomainRow; input: DomainRow } | undefined;
    if (delivery.state === 'consumed') {
      const [link] = readAllDomainRowsOnConnection(database, 'RuntimeDeliveryInputLink', {
        delivery_id: String(delivery.id)
      });
      if (!link || link.handled_at !== null) continue;
      const input = readSingleRowOnConnection(database, 'PendingTurnInput', String(link.pending_turn_input_id));
      if (input?.state !== 'pending' || input.turn_id !== delivery.target_turn_id) continue;
      const occurrence = readAllDomainRowsOnConnection(database, 'ContextSegmentSource', {
        source_kind: 'runtime_context',
        source_id: String(input.id),
        source_revision: 0n
      });
      if (occurrence.length > 0) continue;
      pendingInput = { link, input };
    } else if (delivery.state === 'pending' && delivery.target_turn_id === null) {
      const [intentLink] = readAllDomainRowsOnConnection(database, 'RuntimeDeliveryIntentLink', {
        delivery_id: String(delivery.id)
      });
      const intent = intentLink
        ? readSingleRowOnConnection(database, 'TurnIntent', String(intentLink.turn_intent_id))
        : null;
      if (intent?.state === 'queued' && intent.turn_id === null) {
        const childLinks = readAllDomainRowsOnConnection(database, 'ChildExecutionIntentLink', {
          turn_intent_id: String(intent.id)
        }).filter((link) => link.state === 'pending');
        continuationsByDeliveryMap.set(String(delivery.id), { intent, childLinks });
      }
      continue;
    } else if (delivery.state !== 'pending' || delivery.phase !== 'current_turn' || typeof delivery.target_turn_id !== 'string') {
      continue;
    }
    const targetTurn = readSingleRowOnConnection(database, 'Turn', String(delivery.target_turn_id));
    if (targetTurn?.status !== 'active') continue;
    if (
      !pendingInput
      && readAllDomainRowsOnConnection(database, 'TurnFinalOutputFence', { turn_id: String(targetTurn.id) }).length > 0
    ) continue;
    const inbox = answerInboxItems.find((row) => row.id === delivery.inbox_item_id);
    const submission = answerSubmissions.find((row) => row.id === inbox?.source_id);
    const bridge = answerBridges.find((row) => row.id === submission?.answer_bridge_id);
    if (!submission || !bridge) continue;
    const execution = targetChildExecutions.find((row) => row.id === bridge.child_execution_id);
    const child = conversations.find((row) => row.id === execution?.child_conversation_id);
    parentNotices.push({
      delivery,
      submission,
      bridge,
      title: typeof child?.title === 'string' && child.title.trim() ? child.title : null,
      childConversationId: typeof child?.id === 'string' ? child.id : null,
      ...(pendingInput ? { pendingInput } : {})
    });
  }

  return {
    conversations,
    childExecutions: targetChildExecutions,
    childOrigins: agentOrigins.filter((row) =>
      targetConversationIds.has(String(row.conversation_id))
      && targetConversationIds.has(String(row.source_conversation_id))
    ),
    sourceOrigins,
    turns: targetTurns,
    leases: targetLeases,
    activeChildTurnLinks: activeChildTurnLinks.filter((row) =>
      targetChildExecutionIds.has(String(row.child_execution_id))
    ),
    pendingIntentLinks: targetPendingIntentLinks,
    childTurnLinks,
    parentLinks,
    parentWaits,
    continuationWaits,
    executingToolCalls,
    queuedIntents,
    deliveries: targetDeliveries,
    answerBridges,
    answerSubmissions,
    answerInboxItems,
    answerDeliveries,
    parentNotices,
    continuationsByDelivery: [...continuationsByDeliveryMap.entries()],
    rootChildDetached,
    wakesByDelivery: [...wakesByDeliveryMap.entries()],
    processSources: targetProcessSources,
    processes,
    processReceipts,
    processDispatches
  };
}

function beginMeasuredWrite(database: Database.Database): void {
  const lock: RequestWriteLock = { startedAtMs: performance.now(), stage: 'begin' };
  if (measuringRequest) measuringRequest.writeLock = lock;
  database.exec('BEGIN IMMEDIATE');
  lock.acquiredAtMs = performance.now();
  lock.stage = 'body';
}

function commitMeasuredWrite(database: Database.Database): void {
  const lock = measuringRequest?.writeLock;
  if (lock) lock.stage = 'commit';
  database.exec('COMMIT');
  if (lock) {
    lock.stage = 'committed';
    lock.releasedAtMs = performance.now();
  }
}

/** Metrics are observational: malformed request input must never make them throw. */
function measuredWriteLock(
  request: DatabaseWorkerRequest,
  lock: RequestWriteLock | undefined,
  nowMs: number
): DatabaseWorkerWriteLockTiming | undefined {
  if (!lock) return undefined;
  let domain: string | undefined;
  try {
    domain = request.kind === 'transaction' ? firstMutatedDomain(request.steps, 0) : undefined;
  } catch {
    domain = undefined;
  }
  return {
    waitMs: Math.max(0, (lock.acquiredAtMs ?? nowMs) - lock.startedAtMs),
    holdMs: lock.acquiredAtMs === undefined ? 0 : Math.max(0, (lock.releasedAtMs ?? nowMs) - lock.acquiredAtMs),
    stage: lock.stage,
    ...(domain ? { domain } : {})
  };
}

function firstMutatedDomain(steps: unknown, depth: number): string | undefined {
  if (!Array.isArray(steps) || depth > 8) return undefined;
  for (const step of steps as unknown[]) {
    if (!step || typeof step !== 'object') continue;
    const { kind, domain } = step as { kind?: unknown; domain?: unknown };
    if (typeof kind !== 'string') continue;
    if (kind === 'savepoint') {
      const nested = firstMutatedDomain((step as { steps?: unknown }).steps, depth + 1);
      if (nested) return nested;
      continue;
    }
    if (kind.startsWith('assert')) continue;
    if (typeof domain === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(domain)) return domain;
  }
  return undefined;
}

function postMeasuredResponse(
  response: Extract<DatabaseWorkerResponse, { type: 'response' }>,
  request: DatabaseWorkerRequest,
  receivedAtMs: number | undefined,
  writeLockTiming: RequestWriteLock | undefined,
  transferList: readonly ArrayBuffer[] = []
): void {
  const enqueuedAtMs = request.metricEnqueuedAtMs;
  if (receivedAtMs === undefined || enqueuedAtMs === undefined || !Number.isFinite(enqueuedAtMs)) {
    post(response, transferList);
    return;
  }
  const nowMs = performance.now();
  const writeLock = measuredWriteLock(request, writeLockTiming, nowMs);
  post({
    ...response,
    timing: {
      queueWaitMs: Math.max(0, receivedAtMs - enqueuedAtMs),
      executeDurationMs: Math.max(0, nowMs - receivedAtMs),
      ...(writeLock ? { writeLock } : {})
    }
  }, transferList);
}

function post(message: DatabaseWorkerResponse, transferList: readonly ArrayBuffer[] = []): void {
  port.postMessage(message, transferList);
}

function requireParentPort(): NonNullable<typeof parentPort> {
  if (!parentPort) throw new Error('SQLite database worker requires parentPort.');
  return parentPort;
}

function serializeError(error: unknown): SerializedWorkerError {
  const value = error as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown; domain?: unknown; recordId?: unknown };
  return {
    name: typeof value?.name === 'string' ? value.name : 'Error',
    message: typeof value?.message === 'string' ? value.message : String(error),
    ...(typeof value?.stack === 'string' ? { stack: value.stack } : {}),
    ...(typeof value?.code === 'string' ? { code: value.code } : {}),
    ...(typeof value?.domain === 'string' ? { domain: value.domain } : {}),
    ...(typeof value?.recordId === 'string' ? { recordId: value.recordId } : {})
  };
}
