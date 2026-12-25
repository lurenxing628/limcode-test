import type { SingleResponseMeasurement } from '../../shared/modelRequestMeasurement';
import type { NativePendingWorkInput, NativePendingToolCall, NativeSteeringInFlightEntry } from './nativeWorkTypes';
import type { CurrentTurnTaskSnapshot } from './currentTurnTaskSnapshot';
import type { AttachmentScopeCacheCounters } from './attachmentProjectionScopeCache';
import type { AttachmentProjectionSegmentSnapshot, AttachmentProjectionLinksSnapshot } from './attachmentProjectionSnapshot';
import type { AttachmentProjectionChanges, RootBinding, RuntimeCommitResult, SnapshotBarrier } from './contracts';
import type {
  DomainRow,
  RepositoryInsertMutation,
  RepositoryListRead,
  RepositoryRead,
  RepositoryTransactionStep
} from './repositories';
import type { DatabaseFoundationInspection } from './databaseSchema';
import type { RuntimeStatementCacheCounters } from './runtimeStatementCache';
import type {
  ReliableKernelCollaborationHistoryCursor,
  ActiveTurnWorkEnvironmentProjection,
  ChildConversationBoundaryProjection
} from '../../shared/reliableKernelClientFeed';
import type { ConversationChildTaskFacts } from './childTaskFactsSnapshot';
export type { ConversationChildTaskFacts } from './childTaskFactsSnapshot';
import type { ContextHandleEvidenceFrontier } from './contextHandleEvidenceFrontier';
export type { ContextHandleEvidenceFrontier } from './contextHandleEvidenceFrontier';
import type { RuntimeContentUsageRow } from './runtimeContentUsage';
import type { RelocatedWorkInventory } from './relocatedWorkInventory';
import type { MergeModelAggregate } from './runtimeMergeAggregatePreflight';
import type { RuntimeHistoryRepairInput, RuntimeHistoryRepairResult } from './runtimeHistoryRepairTransaction';
import type { SelectedContextAuthoritySourceInput, SelectedContextAuthoritySource } from './selectedContextAuthoritySource';
export type { SelectedContextAuthoritySourceInput, SelectedContextAuthoritySource } from './selectedContextAuthoritySource';

export const MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT = 33;
export const MODEL_STREAM_OUTPUT_DELTA_CHECKPOINT_LIMIT = 1;
export const MODEL_STREAM_TERMINAL_TAIL = 32;

/** Structured-clone-safe immutable execution token supplied by the Extension Host. */
export interface ExecutionLeaseFencePayload {
  id: string;
  conversationId: string;
  turnId: string;
  ownerId: string;
  hostBootId: string;
  generation: bigint;
}

/** A logical-clock sample plus monotonic elapsed time; never replay stale enqueue-time now. */
export interface ExecutionLeaseRenewalClock {
  now: string;
  sampledAtNs: bigint;
  /** Injected clocks use their logical epoch; production additionally observes wall-clock jumps. */
  systemClock: boolean;
}

export interface ExecutionLeaseRenewalInput {
  fence: ExecutionLeaseFencePayload;
  leaseExpiresAt: string;
  clock: ExecutionLeaseRenewalClock;
  /** A callback's authority can differ from its renewal target and must also remain current. */
  executionFence?: ExecutionLeaseFencePayload;
}

export type ExecutionLeaseRenewalFailureReason =
  | 'requested_expiry_not_future'
  | 'lease_missing'
  | 'fence_replaced'
  | 'lease_expired'
  | 'transaction_conflict';

export type ExecutionLeaseRenewalResult =
  | { renewed: true; observedExpiresAt: string; renewedExpiresAt: string }
  | { renewed: false; reason: ExecutionLeaseRenewalFailureReason;
      observedExpiresAt?: string; observedGeneration?: string };

export interface ContextModelSource {
  providerId: string;
  modelId: string;
}

/** Exact selected producer identity; absent when source links are missing or disagree. */
export interface ContextReminderAuthoritySource {
  modelRequestId: string;
  authoritySnapshotId: string;
  contentObjectId: string;
}

export interface ContextMaterializationRecord {
  node: DomainRow;
  segment: DomainRow;
  contentObject: DomainRow;
  /** Immutable MessageRevision role resolved through ContextSegmentSource; NULL for non-message segments. */
  messageRole: string | null;
  modelSource?: ContextModelSource;
  /** Producing request of a model message or tool-call occurrence. */
  sourceModelRequestId?: string;
  /** Frozen recipe ContentObject of the request that produced this occurrence. */
  sourceRecipeObjectId?: string;
  sourceReminderAuthority?: ContextReminderAuthoritySource;
  /** Claude 保留思考处理：产生这条模型输出的 ModelRequest 实际发出时这个对话已选定的处理（stream_stats 里的持久记录）。 */
  sourceClaudeThinkingBinding?: 'drop_block' | 'strip_thinking';
}

export interface ContextMaterializationSnapshot {
  root: DomainRow;
  records: ContextMaterializationRecord[];
}

export interface ContextContentMaterializationOptions {
  /** Immutable ContentObject IDs already cached by the caller; ordinary segment bytes may be omitted. */
  knownBodyContentObjectIds?: readonly string[];
}

export interface ContextContentMaterializationRecord extends ContextMaterializationRecord {
  content: Uint8Array;
  /** True when ordinary segment bytes were omitted because `contentObject.id` was supplied in `knownBodyContentObjectIds`. */
  contentOmitted?: true;
}

export interface ContextContentMaterializationSnapshot {
  root: DomainRow;
  records: ContextContentMaterializationRecord[];
  /** Deduplicated immutable ContentObject IDs whose raw bytes were omitted from the packed transfer buffer. */
  omittedBodyContentObjectIds?: string[];
}

export interface ModelStreamEventCommitInput {
  modelRequestId: string;
  checkpointId: string;
  attemptSeq: bigint;
  socketGeneration: bigint;
  streamSeq: bigint;
  checkpointKind: 'output_delta' | 'output_item_done' | 'native_control' | 'native_tool_call' | 'partial_summary' | 'terminal_summary';
  terminalFenceId: string | null;
  contentObject: DomainRow;
  contentInsert?: RepositoryInsertMutation;
  /** Frozen native proof dependencies, registered with its existing checkpoint transaction. */
  relatedContentObjects?: readonly import('./contentAddressedStore').PreparedContentObject[];
  usage: unknown | null;
  terminalStats: DomainRow | null;
  now: string;
  executionFence?: ExecutionLeaseFencePayload;
}

export interface ModelStreamEventCommitResult {
  accepted: boolean;
  checkpointed: boolean;
  terminal: boolean;
  ignoredReason?: 'old-attempt' | 'old-socket-generation' | 'terminal' | 'checkpoint-capacity' | 'duplicate';
  commit?: RuntimeCommitResult;
}

export interface ModelStreamActivityInput {
  modelRequestId: string;
  attemptSeq: bigint;
  socketGeneration: bigint;
  streamSeq: bigint;
  observedAt: number;
  now: string;
  executionFence?: ExecutionLeaseFencePayload;
}

export interface ModelStreamActivityResult {
  accepted: boolean;
  terminal: boolean;
  commit?: RuntimeCommitResult;
}

export interface ModelRequestCancelInput {
  modelRequestId: string;
  terminalState: string;
  now: string;
  executionFence?: ExecutionLeaseFencePayload;
}

export interface ModelRequestCancelResult {
  cancelled: boolean;
  terminalState: string | null;
  attemptSeq: string;
  socketGeneration: string;
  commit?: RuntimeCommitResult;
}

export interface ModelRequestOpenSocketGenerationExpectedStats {
  attemptSeq: string;
  socketGeneration: string;
  retryReason: string | null;
  retryMaxAttempts?: number;
  retryDelayMs?: number;
  retryNotBeforeAt?: number;
  retryConfiguredDelayMs?: number;
  retryProviderDelayMs?: number;
  retryForced?: boolean;
}

export interface ModelRequestOpenSocketGenerationInput {
  modelRequestId: string;
  attemptSeq: bigint;
  expectedStats: ModelRequestOpenSocketGenerationExpectedStats;
  now: string;
  executionFence?: ExecutionLeaseFencePayload;
}

export type ModelRequestOpenSocketGenerationResult =
  | {
      opened: true;
      attemptSeq: string;
      socketGeneration: string;
      stats: Record<string, unknown>;
      commit: RuntimeCommitResult;
    }
  | {
      opened: false;
      reason: 'terminal' | 'turn_not_active' | 'identity_changed';
    };

export interface FinalOutputFenceReadInput {
  turnId: string;
  modelRequestId: string;
}

export interface FinalOutputFenceReadBundle {
  fences: DomainRow[];
  turn: DomainRow | null;
  modelRequest: DomainRow | null;
  toolCallSourceLinks: DomainRow[];
  pendingDeliveries: DomainRow[];
}

export interface ColdRecoveryInventoryInput {
  scope: 'phase_d' | 'phase_f' | 'all';
  conversationId?: string;
  /** Phase D option: skip the receipt anti-join when the caller already ran it right before. */
  includeReceiptCandidates?: boolean;
}

export interface ColdRecoveryPhaseDInventory {
  effectReceiptCandidates: EffectReceiptReconciliationCandidate[];
  dispatchedEffectIntents: DomainRow[];
  pendingFileChangeSets: DomainRow[];
  activeTurns: DomainRow[];
}

export interface ColdRecoveryPhaseFInventory {
  childConversationOriginCandidates: ChildConversationOriginCandidate[];
  activeChildTurnLinks: DomainRow[];
  waitingOperations: DomainRow[];
  availableInbox: DomainRow[];
  pendingDeliveries: DomainRow[];
  waitingToolExecutions: DomainRow[];
  interruptingChildren: DomainRow[];
  interruptedEmptyBridges: DomainRow[];
}

export interface ColdRecoveryInventory {
  phaseD?: ColdRecoveryPhaseDInventory;
  phaseF?: ColdRecoveryPhaseFInventory;
}

export interface ConversationSubtreeInspectionSnapshot {
  conversations: DomainRow[];
  childExecutions: DomainRow[];
  childOrigins: DomainRow[];
  sourceOrigins: DomainRow[];
  turns: DomainRow[];
  leases: DomainRow[];
  activeChildTurnLinks: DomainRow[];
  pendingIntentLinks: DomainRow[];
  childTurnLinks: DomainRow[];
  parentLinks: DomainRow[];
  parentWaits: DomainRow[];
  continuationWaits: Array<{ operation: DomainRow; childExecutionId: string }>;
  executingToolCalls: DomainRow[];
  queuedIntents: Array<{ intent: DomainRow; revisionSeq: string }>;
  deliveries: DomainRow[];
  answerBridges: DomainRow[];
  answerSubmissions: DomainRow[];
  answerInboxItems: DomainRow[];
  answerDeliveries: DomainRow[];
  parentNotices: Array<{
    delivery: DomainRow;
    submission: DomainRow;
    bridge: DomainRow;
    title: string | null;
    childConversationId: string | null;
    pendingInput?: { link: DomainRow; input: DomainRow };
  }>;
  continuationsByDelivery: Array<[string, { intent: DomainRow; childLinks: DomainRow[] }]>;
  rootChildDetached: boolean;
  wakesByDelivery: Array<[string, DomainRow[]]>;
  processSources: DomainRow[];
  processes: DomainRow[];
  processReceipts: DomainRow[];
  processDispatches: DomainRow[];
}

export interface ClientProjectionSnapshot {
  navigationSummary: Record<string, unknown>;
  activeConversationWindow: Record<string, unknown> & {
    activeTurnWorkEnvironment: ActiveTurnWorkEnvironmentProjection | null;
    childConversationBoundary: ChildConversationBoundaryProjection | null;
  };
  activeTurnSummary: Record<string, unknown>;
  activeToolAndInteractionSummary: Record<string, unknown>;
  subagentDeliverySummary: Record<string, unknown>;
}

export interface ClientKeysetPageInput {
  query: 'message' | 'conversation';
  sortId: 'message_seq' | 'created_at+id';
  conversationId?: string;
  limit: number;
  afterSortKey?: string;
  afterId?: string;
}

export interface ClientKeysetPageResult {
  rows: Array<Record<string, unknown>>;
  nextSortKey?: string;
  nextId?: string;
  hasMore: boolean;
  responseBytes: number;
}

export type ClientVisibleMessageHistoryPageInput = import('../../shared/reliableKernelClientFeed').ReliableKernelMessageHistoryCursor & {
  conversationId: string;
  limit: number;
};

export interface ClientVisibleMessageHistoryPageResult {
  records: Record<string, DomainRow[]>;
  nextBeforeMessageSeq?: string;
  nextBeforeId?: string;
  nextAfterMessageSeq?: string;
  nextAfterId?: string;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  responseBytes: number;
}

export interface ClientCollaborationHistoryPageInput {
  conversationId: string;
  limit: number;
  cursor?: ReliableKernelCollaborationHistoryCursor;
  direction?: 'before' | 'after';
}

export interface ClientCollaborationHistoryPageResult {
  records: Record<string, DomainRow[]>;
  nextBeforeCursor?: ReliableKernelCollaborationHistoryCursor;
  nextAfterCursor?: ReliableKernelCollaborationHistoryCursor;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  nextCursor?: ReliableKernelCollaborationHistoryCursor;
  hasMore: boolean;
  scanProgress: boolean;
  scannedRows: number;
  responseBytes: number;
}

/** One (updated_at, id) key of the history order; `from` is inclusive, `after`/`before` exclusive. */
export interface ConversationHistoryPageBoundary {
  kind: 'from' | 'after' | 'before';
  updatedAt: string;
  id: string;
}

export interface ConversationHistoryProjectionInput {
  scopeKind: 'all' | 'unbound' | 'project';
  projectFolderUri?: string;
  limit: number;
  /** Requested zero-based page; the worker clamps it to the current last page. */
  pageIndex: number;
  /** Positions pages beyond the exact page-number window; ignored inside that window. */
  boundary?: ConversationHistoryPageBoundary;
}

export interface ConversationHistoryProjectionResult {
  /** The page actually read after clamping to the current data. */
  pageIndex: number;
  seedRows: DomainRow[];
  conversations: DomainRow[];
  origins: DomainRow[];
  turns: DomainRow[];
  leases: DomainRow[];
  agentLinks: DomainRow[];
  messageSummaries: DomainRow[];
  previewTargets: Array<{ conversationId: string; revisionId: string; content: DomainRow }>;
  titleTargets: Array<{ conversationId: string; revisionId: string; content: DomainRow }>;
  childExecutions: DomainRow[];
  activeChildTurnLinks: DomainRow[];
  answerBridges: DomainRow[];
  inboxItems: DomainRow[];
  deliveries: DomainRow[];
  deliveryWakes: DomainRow[];
  deliveryInputLinks: DomainRow[];
  projectContexts: DomainRow[];
  conversationProjectLinks: DomainRow[];
  total: number;
  hasMore: boolean;
}

export interface ProcessOutputRegistrationMismatch {
  processId: string;
  expectedChunks: string;
  registeredChunks: string;
  expectedBytes: string;
  registeredBytes: string;
}

export interface EffectReceiptReconciliationCandidate {
  effectIntentId: string;
  effectReceiptId: string;
}

export interface ChildConversationOriginCandidate {
  childExecutionId: string;
}

export interface ChildProcessCleanupMaterializationCandidate {
  turnLinkId: string;
  interruptionRequestId: string;
  turnId: string;
  sourceLinkId: string;
  processId: string;
}

/** Fixed dependent facts resolved by the worker inside one SQLite read transaction. */
export interface ToolFactsSnapshot {
  toolCall: DomainRow | null;
  executions: DomainRow[];
  turn: DomainRow | null;
  leases: DomainRow[];
  conversation: DomainRow | null;
}

export interface DatabaseWorkerData {
  mode: 'initialize' | 'runtime';
  binding: RootBinding;
  hostBootId: string;
  /**
   * A private instance opened offline for maintenance (RuntimeDatabase.open `maintenance`): only it
   * accepts the maintenance transaction requests.
   */
  maintenance?: true;
}

/**
 * Answer of `maintenanceCommit`. The transaction's changes are not read back or projected (a
 * maintenance instance has no commit listeners): anything that shows this database must take a new
 * snapshot. Allocated writer sequences are only counted.
 */
export interface RuntimeMaintenanceCommitResult {
  commitSeq: string;
  snapshotRequired: true;
  allocatedSequences: number;
}

/** Answer of `maintenanceRollback`: false when no maintenance transaction was open (already rolled back). */
export interface RuntimeMaintenanceRollbackResult {
  rolledBack: boolean;
}

/** Answer of `maintenanceCheckpoint` and `durabilityCheckpoint`: SQLite's wal_checkpoint(TRUNCATE / PASSIVE) row. */
export interface RuntimeWalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export type DatabaseWorkerRequestPayload =
  /** `durable`: this commit is synced before the response (see RuntimeDatabase.transaction). */
  | { kind: 'transaction'; steps: RepositoryTransactionStep[]; durable?: true }
  | { kind: 'renewExecutionLease'; input: ExecutionLeaseRenewalInput }
  | { kind: 'nativePendingWork'; input: NativePendingWorkInput }
  | { kind: 'nativeSteeringInFlight'; conversationId: string }
  | { kind: 'nativeAdmittedProviderCallIds'; conversationId: string; segmentIds: string[] }
  | { kind: 'activeModelRequests'; turnId: string }
  | { kind: 'modelRequestStopCandidates'; turnId: string }
  | { kind: 'currentConversationTurns'; conversationId: string; includeLatest: boolean }
  | { kind: 'nativeSteeringReceipts'; scope: import('./conversationCurrentWorkSnapshot').NativeSteeringReceiptScope }
  | { kind: 'snapshot'; reads: RepositoryRead[] }
  | { kind: 'attachmentProjectionSegments'; conversationId: string; segmentIds: string[] }
  | { kind: 'attachmentProjectionLinks'; revisionIds: string[] }
  | { kind: 'mergeModelAggregates'; ids: string[] }
  | { kind: 'snapshotAll'; read: RepositoryListRead }
  | { kind: 'currentTurnTaskSnapshot'; turnId: string }
  | { kind: 'toolFactsSnapshot'; toolCallId: string }
  | { kind: 'conversationChildTaskSnapshot'; conversationId: string; options?: import('./childTaskFactsSnapshot').ConversationChildTaskSnapshotOptions }
  | { kind: 'childExecutionSnapshot'; childExecutionId: string }
  | { kind: 'childExecutionList'; limit: number }
  | { kind: 'childExecutionSubtreeSnapshot'; childExecutionId: string; includeDescendants: boolean }
  | { kind: 'childContinuationWaitFacts'; input: import('./childExecutionFactsSnapshot').ChildContinuationWaitFactsInput }
  | { kind: 'contextHandleEvidenceFrontier'; conversationId: string }
  | { kind: 'selectedContextAuthoritySource'; input: SelectedContextAuthoritySourceInput }
  | { kind: 'processOutputRegistrationMismatches' }
  | { kind: 'effectReceiptReconciliationCandidates' }
  | { kind: 'childConversationOriginCandidates' }
  | { kind: 'childProcessCleanupMaterializationCandidates' }
  /** ContentObject records per content_type, aggregated on the reader from the covering index only. */
  | { kind: 'contentUsage' }
  | { kind: 'relocatedWorkInventory' }
  | { kind: 'conversationRuntimeWork'; conversationId: string }
  | { kind: 'contextMaterialization'; rootId: string }
  | { kind: 'contextContentMaterialization'; rootId: string; knownBodyContentObjectIds?: string[] }
  | { kind: 'modelStreamEvent'; input: ModelStreamEventCommitInput }
  | { kind: 'modelStreamActivity'; input: ModelStreamActivityInput }
  | { kind: 'cancelCurrentModelRequest'; input: ModelRequestCancelInput }
  | { kind: 'openSocketGeneration'; input: ModelRequestOpenSocketGenerationInput }
  | { kind: 'finalOutputFenceRead'; input: FinalOutputFenceReadInput }
  | { kind: 'coldRecoveryInventory'; input: ColdRecoveryInventoryInput }
  | { kind: 'inspectConversationSubtree'; conversationId: string }
  | { kind: 'singleResponseMeasurement'; requestId: string; expectedIdentity: string }
  | { kind: 'clientProjectionSnapshot'; activeConversationId: string | null }
  | { kind: 'clientKeysetPage'; input: ClientKeysetPageInput }
  | { kind: 'clientVisibleMessageHistoryPage'; input: ClientVisibleMessageHistoryPageInput }
  | { kind: 'clientCollaborationHistoryPage'; input: ClientCollaborationHistoryPageInput }
  | { kind: 'conversationHistoryProjection'; input: ConversationHistoryProjectionInput }
  | { kind: 'externalDataVersion'; attachmentProjectionVersion?: string; attachmentProjectionChanges?: AttachmentProjectionChanges[] | null }
  | { kind: 'clientNavigationChanges' }
  /** Rows over every Runtime domain table, counted in one read transaction of the reader connection. */
  | { kind: 'countDomainRows' }
  /**
   * One write transaction over several requests, only on a maintenance instance (see
   * DatabaseWorkerData.maintenance): begun with synchronous = FULL, steps appended in chunks under
   * the ordinary insert invariants, the touched ModelRequest aggregates asserted once at the commit,
   * no changes read back. While it is open every other write request is refused; a failed append
   * rolls the whole transaction back. `maintenanceCheckpoint` runs wal_checkpoint(TRUNCATE) outside it.
   */
  | { kind: 'maintenanceRepairHistory'; input: RuntimeHistoryRepairInput }
  | { kind: 'maintenanceBegin' }
  | { kind: 'maintenanceAppend'; steps: RepositoryTransactionStep[] }
  | { kind: 'maintenanceCommit' }
  | { kind: 'maintenanceRollback' }
  | { kind: 'maintenanceCheckpoint' }
  /**
   * wal_checkpoint(PASSIVE) on the writer outside any transaction (refused while a maintenance
   * transaction is open): the durability barrier of RuntimeDatabase.durabilityCheckpoint.
   */
  | { kind: 'durabilityCheckpoint' }
  | { kind: 'inspect' }
  | { kind: 'close' };

export interface ConversationRuntimeWorkStatusResult {
  busy: boolean;
  leaseHostBootId: string | null;
}

export interface DatabaseWorkerTiming {
  queueWaitMs: number;
  executeDurationMs: number;
  /**
   * Present only when this very request opened a BEGIN IMMEDIATE writer transaction. A response
   * posted after other requests ran (an online backup) never reports their writer lock.
   */
  writeLock?: DatabaseWorkerWriteLockTiming;
}

export interface DatabaseWorkerWriteLockTiming {
  /** BEGIN IMMEDIATE duration, including SQLite busy_timeout waiting for another connection. */
  waitMs: number;
  /** Lock acquired until COMMIT returned, or until the response when the transaction rolled back. */
  holdMs: number;
  /** Last stage reached; a failure reports where it happened. */
  stage: 'begin' | 'body' | 'commit' | 'committed';
  /** First mutated Repository domain of a `transaction` request; a schema key, never row content. */
  domain?: string;
}

export type DatabaseWorkerRequest = DatabaseWorkerRequestPayload & {
  id: number;
  /** Host monotonic timestamp; present only while development metrics are attached. */
  metricEnqueuedAtMs?: number;
};

export interface DatabaseWorkerDiagnostics extends DatabaseFoundationInspection {
  workerThreadId: number;
  hostBootId: string;
  writerConnectionCount: 1;
  readerConnectionCount: 1;
  readerJournalMode: string;
  readerForeignKeys: bigint;
  readerBusyTimeoutMs: bigint;
  currentCommitSeq: string;
  /** Transactions this worker committed with synchronous = FULL on request (`durable`), read back in effect after the commit. */
  durableCommitCount: number;
  /** Bounded verified Context CAS cache counters; metadata only, never content bytes. */
  contextCasCache: {
    entries: number;
    bytes: number;
    maxEntries: number;
    maxBytes: number;
    hits: number;
    misses: number;
    evictions: number;
  };
  /** Worker-local complete source-scope proofs; bounded metadata only. */
  attachmentScopeCache: AttachmentScopeCacheCounters;
  /** Bounded prepared-statement LRU of each worker connection; counters only, never SQL text. */
  statementCache: {
    writer: RuntimeStatementCacheCounters;
    reader: RuntimeStatementCacheCounters;
  };
}

export type DatabaseWorkerResponse =
  | { type: 'ready'; workerThreadId: number; mode: DatabaseWorkerData['mode'] }
  | ({ type: 'response'; id: number; ok: true; result: SnapshotBarrier<DomainRow[] | import('./conversationCurrentWorkSnapshot').CurrentConversationTurns | import('./conversationCurrentWorkSnapshot').NativeSteeringReceiptFacts | import('./modelRequestWorkSnapshot').ModelRequestStopCandidates | import('./childExecutionFactsSnapshot').ChildExecutionSnapshot | import('./childExecutionFactsSnapshot').ChildExecutionSnapshot[] | import('./childExecutionFactsSnapshot').ChildExecutionSubtreeFacts | import('./childExecutionFactsSnapshot').ChildContinuationWaitFacts> | SingleResponseMeasurement | SnapshotBarrier<CurrentTurnTaskSnapshot> | SnapshotBarrier<ContextHandleEvidenceFrontier> | SnapshotBarrier<SelectedContextAuthoritySource> | SnapshotBarrier<NativePendingToolCall[] | NativeSteeringInFlightEntry[] | string[]> | SnapshotBarrier<AttachmentProjectionSegmentSnapshot | AttachmentProjectionLinksSnapshot> | SnapshotBarrier<FinalOutputFenceReadBundle> | SnapshotBarrier<ColdRecoveryInventory> | SnapshotBarrier<ConversationSubtreeInspectionSnapshot | null> | ExecutionLeaseRenewalResult | RuntimeHistoryRepairResult | MergeModelAggregate[] | RuntimeCommitResult | ModelStreamEventCommitResult | ModelStreamActivityResult | ModelRequestCancelResult | ModelRequestOpenSocketGenerationResult | ClientKeysetPageResult | ClientVisibleMessageHistoryPageResult | ClientCollaborationHistoryPageResult | ConversationHistoryProjectionResult | ConversationRuntimeWorkStatusResult | ProcessOutputRegistrationMismatch[] | EffectReceiptReconciliationCandidate[] | ChildConversationOriginCandidate[] | ChildProcessCleanupMaterializationCandidate[] | RuntimeContentUsageRow[] | RelocatedWorkInventory | SnapshotBarrier<ToolFactsSnapshot> | SnapshotBarrier<ConversationChildTaskFacts> | SnapshotBarrier<ClientProjectionSnapshot> | SnapshotBarrier<Array<DomainRow | DomainRow[] | null>> | SnapshotBarrier<DomainRow[]> | SnapshotBarrier<ContextMaterializationSnapshot> | SnapshotBarrier<ContextContentMaterializationSnapshot> | DatabaseWorkerDiagnostics | RuntimeMaintenanceCommitResult | RuntimeMaintenanceRollbackResult | RuntimeWalCheckpointResult | boolean | string | null;
      /**
       * Answer of a committed `transaction`: its RuntimeCommitResult is the `commit` message posted
       * right before this response (with this commitSeq) and `result` is null, so a large commit is
       * structured-cloned once and the caller gets the object the commit listeners saw.
       */
      committed?: string;
      timing?: DatabaseWorkerTiming })
  | ({ type: 'response'; id: number; ok: false; error: SerializedWorkerError; timing?: DatabaseWorkerTiming })
  | { type: 'commit'; result: RuntimeCommitResult }
  | { type: 'fatal'; error: SerializedWorkerError };

export interface SerializedWorkerError {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  domain?: string;
  recordId?: string;
}
