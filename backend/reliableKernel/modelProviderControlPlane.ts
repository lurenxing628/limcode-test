import { readOrderedTurnInputMessages } from './turnInputMessages';
import {
  LogicalMessageContentReader,
  logicalMessageContentType,
  NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE
} from './logicalMessageContent';
import { resolveFrozenToolDefinitions } from './frozenToolDefinitions';
import type { ReliableAgentToolDefinition } from './agentLoop';
import { frozenRecipeAttachmentHandles, preparedFrozenModelHandleCatalog,
  rememberPreparedFrozenModelHandleCatalog, resolveFrozenModelHandleCatalog,
  retainPreparedModelHandleBase } from './frozenModelHandleCatalog';
import type { ModelProjectionWorkControls } from './modelProjectionWork';
import { prepareConversationContextHandleUpdate, rethrowContextHandleStateRace } from './conversationContextHandleState';
import type { CurrentContextHandleState } from './conversationContextHandleState';
import { sessionThinkingDisplayLabel } from '../../shared/sessionThinking';
import { canonicalLlmProviderKind, type LlmThinkingConfigRecord, type LlmProviderKind } from '../../shared/protocol';

import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { LocalExecutionRecoveryExhaustedError, markRestoredTerminalFailure, retryLocalExecution } from './localExecutionRecovery';
import { compressionExecutionMetadata, readProviderRequestFailure, readProviderRetryFailure, safeProviderFailureMessage,
  type CompressionRequestPurpose, type CompressionRecoveryDecision, type ProviderRequestFailureFact, type ProviderRetryFailure
} from '../../shared/compressionExecution';
import { performance } from 'node:perf_hooks';
import { normalizeLlmCompressionMaxDurationMinutes, type AttachmentCatalogEntry } from '../../shared/protocol';
import {
  collectAttachmentCatalogFromStoredItems,
  mergeAttachmentCatalog,
  normalizeAttachmentCatalogState,
  renderAttachmentCatalogPlacement,
  type AttachmentCatalogState
} from './attachmentCatalog';
import {
  AttachmentCatalogProjection,
  type AttachmentCatalogProjectionSegment,
  type PreparedAttachmentCatalogProjection
} from './attachmentCatalogProjection';
import {
  ConversationAttachmentHandleRegistry,
  type ConversationAttachmentHandleProjection
} from './conversationAttachmentHandles';
import {
  ContentAddressedStore,
  type ContentObjectMetadata
} from './contentAddressedStore';
import { preparedContentObjectSteps } from './contentObjectTransaction';
import { ContextSequenceControlPlane, type MaterializedContext, type MaterializedContextSegment } from './contextSequence';
import {
  claudeTurnScopedCompaction,
  claudeTurnScopedRemindersEnabled,
  projectTurnReminder,
  recipeCurrentTurnInputs,
  recipeReinjectedCurrentTurnInputs,
  recipeTurnReminderDelivery,
  reminderHistoryForRequest,
  USER_HISTORY_REMINDER_DELIVERY,
  type ReinjectedCurrentTurnInputReference,
  type TurnReminderDeliveryMode,
  type TurnReminderIdentitySplit
} from './turnReminderProjection';
import { modelHandleRef, prepareModelHandleCatalog, type ModelHandleCatalog, type PreparedModelHandleCatalog } from './modelHandleCatalog';
import { expandTextCompressionSources } from './compressionSourceReplay';
import { assertCopiedProjection } from './historicalCompressionHandleCatalog';
import {
  estimateRequestAuthorityTokens,
  ReliableContextTokenEstimator
} from './contextTokenEstimator';
import {
  calculateFullRequestPlanningBudget,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  preflightCompressionRequest,
  type ContextPlanningFailureCode,
  type FullRequestPlanningBudget,
  type ProjectedRequestTokenBreakdown
} from './modelFacingContextProjection';
import { canonicalPlainJson, normalizePlainJson, type PlainJsonValue } from './plainJson';
import {
  DOMAIN_REPOSITORIES,
  type DomainRow,
  type RepositoryTransactionStep
} from './repositories';
import { listAllDomainRows } from './repositoryPagination';
import { RuntimeDatabase } from './runtimeDatabase';
import { NATIVE_TOOL_CALL_PROOF_CONTENT_TYPE } from './nativeToolFacts';
import type { PreparedContentObject } from './contentAddressedStore';
import {
  MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT,
  MODEL_STREAM_OUTPUT_DELTA_CHECKPOINT_LIMIT,
  type ContextModelSource,
  type ContextReminderAuthoritySource,
  type ModelRequestCancelResult
} from './databaseWorkerProtocol';
import {
  frozenCompressionPolicy,
  frozenContextProfile,
  frozenModelIdentity,
  frozenModelSelection,
  frozenProviderRetryPolicy,
  readFrozenTurnAuthority,
  type FrozenProviderRetryPolicy
} from './frozenAuthority';
import {
  applyRequestCompressionSettings,
  readRequestSettings,
  readRequestTurnAuthority,
  type CompressionSettingsAuthority,
  type RequestCompressionSettings,
  type RequestGenerationSettings
} from './requestCompressionSettings';
import {
  ExecutionHandoffError,
  currentExecutionLeaseFence,
  handoffReason,
  isExecutionHandoffError,
  runWithExecutionLeaseFence,
  type ExecutionLeaseFence
} from './executionLeaseFence';
import type { OpenAIResponsesNativeHooks } from '../capabilities/openAIResponsesNativeControl';
import type {
  OpenAIResponsesNativeCapabilities,
  OpenAIResponsesToolOutput
} from '../../shared/openAIResponsesNative';
import type { MessageContent, ModelResponseMetrics, ModelResponseTiming } from '../../shared/protocol';
import {
  NativeSteeringStore,
  type NativeSteeringReceipt,
  type NativeSteeringUpdate
} from './nativeSteering';
import { foldNativeResponseMetrics, parseNativeResponseMetrics, parseNativeResponseTiming } from './nativeResponseMetrics';
import type { AttachmentIngestService } from './attachmentIngest';

export interface CreateModelRequestCommand {
  turnId: string;
  contextRootId: string;
  /** Optional creation fence for an automatic compression selected from this active head. */
  expectedContextHeadRootId?: string;
  authoritySnapshotId: string;
  recipe: PlainJsonValue;
  settingsSnapshotContentObjectId?: string;
  /** Exact adapter projection estimate frozen by the ordinary request planner. */
  projectedEstimatedTokens?: number;
  /** Context handle state already read while freezing the same request recipe. */
  preparedContextHandleState?: CurrentContextHandleState;
  idempotencyKey: string;
}

export interface ModelRequestCreationResult {
  modelRequestId: string;
  projectionId: string;
  operationId: string;
  attemptId: string;
  requestSeq: string;
  commitSeq?: string;
  deduplicated: boolean;
  /** Exact committed or replayed immutable ModelRequest row for immediate same-Host dispatch. */
  modelRequest?: DomainRow;
}

export interface FullProviderContextItem {
  segmentId: string;
  segmentKind: string;
  messageRole: string | null;
  modelSource?: ContextModelSource;
  sourceRecipeObjectId?: string;
  sourceModelRequestId?: string;
  contentType: string;
  content: string;
}

export interface FullProviderRequest {
  kind: 'full-model-request';
  modelRequestId: string;
  conversationId: string;
  attemptSeq: string;
  socketGeneration: string;
  requestCreatedAt?: number;
  /** Attempt-local control metadata derived from durable failure facts; never sent to the provider. */
  modelOutputRepair?: true;
  providerId: string;
  modelId: string;
  authoritySnapshot: PlainJsonValue;
  settingsSnapshot?: PlainJsonValue;
  recipe: PlainJsonValue;
  /** Resolved immutable identity facts, separate from the unmodified frozen recipe. */
  resolvedModelHandleCatalog: ModelHandleCatalog;
  /** Original immutable tool snapshot, separate from the frozen recipe bytes. */
  resolvedTools?: readonly ReliableAgentToolDefinition[];
  context: FullProviderContextItem[];
  /** Read-only native-source expansion for text summaries; the canonical head is unchanged. */
  compressionSourceContext?: FullProviderContextItem[];
  /** Frozen relation-derived model state; never persisted in Context or compression envelopes. */
  attachmentCatalogState: AttachmentCatalogState;
  /**
   * Provider call ids of durably native-admitted ToolCalls of this Conversation. The Provider
   * requires capability + historical async evidence + membership in this list before projecting
   * async-marked call items; populated only for native-frozen requests.
   */
  nativeAsyncAdmittedCallIds?: readonly string[];
  /**
   * 这个对话已经选定的 Claude 保留思考处理（官方要求随会话保存、重启后也带上、去掉的思考块不再放回）：
   * 取发送窗口里各条模型输出所属请求终态里记下的处理中最强的一种。fork 复制请求时一并复制；压缩掉的输出不在窗口里，
   * 它们的思考块也不会再发送。
   */
  claudeThinkingBinding?: 'drop_block' | 'strip_thinking';
  requestAddenda?: {
    currentTurnInputs?: Array<{
      messageId: string;
      messageRevisionId: string;
      contentObjectId: string;
      reinject: boolean;
      contentType: string;
      content: string;
    }>;
    turnReminder?: {
      content: string;
      /** 有运行状态卡时才有：轮内系统消息模式下运行状态卡保持 user 身份，只有其余部分作为系统消息。 */
      identitySplit?: TurnReminderIdentitySplit;
      taskCardSha256?: string;
      unfinishedTaskCount: number;
      activeChildCount: number;
      runningProcessCount: number;
    };
    /**
     * 之前每次请求发过、之后仍要原样放回的内容，按那次请求冻结的
     * recipe 逐字节重新生成，挂在那次请求模型输出所在的 Context 片段上，发送时放回它的前面。
     * - content：那次请求的提醒；
     * - reinjectedInputs：那次请求作为易失尾巴重新注入的当前 Turn 输入。同一窗口里同一条输入只在第一次出现时带上：
     *   之后的请求看到它已在窗口里，尾巴不再重发，因此也就没有要放回的副本。
     * 没有模型输出进入 Context 的请求（失败、取消）不会出现在这里；未冻结历史发送方式的请求也不会。
     * Responses user 快照在普通请求与原生压缩中保持 user；Claude 轮内系统消息按其既有开关与同模型压缩规则重放。
     */
    turnReminderHistory?: TurnReminderHistoryEntry[];
  };
}

export interface TurnReminderHistoryEntry {
  segmentId: string;
  /** Process-local budget owner: the snapshot survives until its last producing output is removed. */
  budgetSegmentId?: string;
  delivery: TurnReminderDeliveryMode;
  content?: string;
  /** 那次请求提醒的身份拆分（有运行状态卡时）；与那次请求发出时相同。 */
  identitySplit?: TurnReminderIdentitySplit;
  reinjectedInputs?: Array<{
    messageRevisionId: string;
    budgetSegmentId?: string;
    contentType: string;
    content: string;
    /** 那次请求随重新注入的输入一起渲染的本 Turn 附件目录增量（current_turn_delta）。 */
    currentTurnAttachmentState?: MessageContent;
  }>;
}

/** 一次历史请求要原样放回的内容，只取决于它不可变的 recipe。 */
interface HistoricalRequestFacts {
  readonly delivery: TurnReminderDeliveryMode;
  readonly reminder?: string;
  readonly reminderIdentitySplit?: Readonly<TurnReminderIdentitySplit>;
  // The renderer produces one user text part. Keep only that immutable scalar in the cache,
  // then reconstruct the tiny MessageContent envelope for each request.
  readonly reinjectedInputs: readonly Readonly<ReinjectedCurrentTurnInputReference & { currentTurnAttachmentText?: string }>[];
}

export type ProviderOutputStreamEventKind = 'output_delta' | 'output_item_done' | 'completed' | 'native_control';
export const PROVIDER_PARTIAL_OUTPUT_SNAPSHOT_TYPE = 'partial_output_snapshot';
/** Terminal state of a native logical request closed locally after a Host change (see sealNativeChainForRebase). */
export const NATIVE_CHAIN_REBASED_TERMINAL_STATE = 'native_chain_rebased';
export type ProviderTransientTerminalEventKind = 'failed' | 'cancelled';
export type ProviderStreamEventKind = ProviderOutputStreamEventKind | ProviderTransientTerminalEventKind;

export interface ProviderStreamEvent {
  kind: ProviderStreamEventKind;
  streamSeq: string | bigint;
  content: PlainJsonValue;
  usage?: PlainJsonValue;
  timing?: ProviderStreamTiming;
  /** completed 才有：这次请求实际使用的 Claude 保留思考处理，写进请求终态，之后的请求按对话沿用。 */
  claudeThinkingBinding?: 'drop_block' | 'strip_thinking';
  /** Process-local signal: false for synthetic clocks such as thought_progress. Never persisted. */
  semanticProgress?: boolean;
}

/** Native control is durable authority, never a client transient replay event. */
export type ProviderTransientStreamEvent = Omit<ProviderStreamEvent, 'kind'> & {
  kind: Exclude<ProviderStreamEventKind, 'native_control'>;
};

export interface ProviderStreamTiming {
  providerStartedAt?: number;
  firstOutputAt?: number;
  completedAt?: number;
  streamOutputDurationMs?: number;
}

export interface ProviderOutputStreamEvent extends ProviderStreamEvent {
  kind: ProviderOutputStreamEventKind;
}

export interface ProviderTransientTerminalObservation {
  attemptSeq: string;
  socketGeneration: string;
  event: ProviderStreamEvent & { kind: ProviderTransientTerminalEventKind };
}

export interface ProviderDispatchControls {
  signal?: AbortSignal;
  /** Process-local Astra native hooks; forwarded by the Provider adapter, never serialized. */
  native?: OpenAIResponsesNativeHooks;
  onEvent(event: ProviderOutputStreamEvent): Promise<StreamEventResult>;
  onCompressionProgress?(streamSeq: string | bigint): Promise<void>;
  /** Captures display-only failure output synchronously; dispatch owns its bounded finalization. */
  onFailedPartialOutput?(event: ProviderOutputStreamEvent): void;
  /** Native background local work reports failure to this dispatch, never the Provider retry layer. */
  onLocalFailure?(error: unknown): void;
}

export interface FullRequestProviderAdapter {
  /** Identifies the frozen provider configuration this adapter serves. */
  providerId: string;
  /** Optional exact projection hook. Production adapters use the same projected input for this and send. */
  estimateFullRequestInput?(request: FullProviderRequest): ProjectedRequestTokenBreakdown;
  /** Optional cooperative ordinary preparation; synchronous callers keep their existing API. */
  estimateFullRequestInputAsync?(request: FullProviderRequest, controls?: ModelProjectionWorkControls): Promise<ProjectedRequestTokenBreakdown>;
  /** One attempt's projected payload supplies both preflight and the actual send. */
  prepareFullRequest?(request: FullProviderRequest, prepared?: PreparedProviderRequest): PreparedProviderRequest | undefined;
  /** Request-local ordinary projection shared by planning and the first dispatch. */
  prepareFullRequestAsync?(request: FullProviderRequest, controls?: ModelProjectionWorkControls): Promise<PreparedProviderRequest | undefined>;
  sendFullRequestAsync?(request: FullProviderRequest, controls: ProviderDispatchControls): Promise<void>;
  sendFullRequest(request: FullProviderRequest, controls: ProviderDispatchControls): Promise<void>;
  /**
   * Astra native tool-result wire conversion with original call identity. Required on the native
   * path: managed image/file blocks become valid Responses input blocks; text passes through;
   * unresolvable references throw (never a silent JSON.stringify fallback).
   */
  materializeNativeToolOutput?(
    outputs: readonly OpenAIResponsesToolOutput[]
  ): Promise<readonly OpenAIResponsesToolOutput[]>;
}

export interface PreparedProviderRequest {
  breakdown: ProjectedRequestTokenBreakdown;
  send(controls: ProviderDispatchControls): Promise<void>;
}

/** A request-local, owned recipe read from this control plane's registered CAS object. */
export interface PreparedModelRequestRecipe {
  readonly modelRequestId: string;
  readonly recipeObjectId: string;
  readonly recipe: PlainJsonValue;
  readonly modelHandleCatalog: PreparedModelHandleCatalog;
}

type ContextSegmentMetadata = Omit<MaterializedContextSegment, 'content'>;

/** One ordinary request's immutable root; the holder is emptied before provider I/O or compression. */
export interface PreparedCurrentTurnInputFacts {
  turnId: string;
  orderedMessageIds: string[];
  inputsByRevisionId: Map<string, {
    messageId: string;
    messageRevisionId: string;
    contentObjectId: string;
    contentType: string;
    content: string;
  }>;
}

export interface PreparedOrdinaryRequestContext {
  /** Current immutable handle state read while freezing the same recipe. */
  contextHandleState?: CurrentContextHandleState;
  value?: {
    root: DomainRow;
    segments: ContextSegmentMetadata[];
    context: FullProviderRequest['context'];
    providerRequest?: PreparedProviderRequest;
    currentTurnInputFacts?: PreparedCurrentTurnInputFacts;
    preparedAttachments?: {
      conversationId: string;
      segmentCount: number;
      projection: PreparedAttachmentCatalogProjection;
      handles: ConversationAttachmentHandleProjection;
    };
    previewAddenda?: {
      key: string;
      value: Pick<FullProviderRequest, 'requestAddenda'>;
    };
  };
}

/** Only these scalar/policy facts survive an adapter's ownership of the request body. */
interface ProviderAttemptContinuation {
  retryPolicy: FrozenProviderRetryPolicy;
  priorNativeFailures: { kind: 'ready'; value: number } | { kind: 'invalid'; error: unknown };
  modelOutputRepair: boolean;
  compression: boolean;
  nativeRequest: boolean;
  configuredTimeoutMs: number;
}

/**
 * A completed preparation promise may itself remain reachable in an awaiting caller. Transfer the
 * body out of this holder before starting the adapter, so that promise cannot retain the history.
 */
interface PreparedProviderAttempt {
  request: FullProviderRequest | undefined;
  projectedRequest?: PreparedProviderRequest;
  continuation: ProviderAttemptContinuation;
}

export class ModelRequestPreflightError extends Error {
  public constructor(
    public readonly code: ContextPlanningFailureCode,
    message: string,
    public readonly estimatedTokens: number,
    public readonly limitTokens: number
  ) {
    super(message);
    this.name = 'ModelRequestPreflightError';
  }
}

export interface ProviderDispatchOptions {
  signal?: AbortSignal;
  reconnect?: boolean;
  initialRequest?: DomainRow;
  preparedRecipe?: PreparedModelRequestRecipe;
  preparedContext?: PreparedOrdinaryRequestContext;
  /** Last-resort adapter deadline; transport-specific watchdogs should normally fire first. */
  timeoutMs?: number;
  /** Memory-only terminal overlay, emitted only after the matching durable failure/cancel fact. */
  onTransientTerminal?(observation: ProviderTransientTerminalObservation): void;
  /**
   * Native logical requests only: true once the chain has durable progress (admitted calls,
   * streamed item revisions, applied steering) or an unverified result admission. A transient
   * failure then never opens a new Attempt that re-sends the frozen input; dispatch rejects with
   * NativeChainReplayUnsafeError and leaves the request open for the caller's local rebase.
   */
  nativeReplayUnsafe?(): boolean;
}

/**
 * A transient transport failure hit a native chain whose frozen input no longer describes the
 * conversation. The ModelRequest stays open (never failed, never retried); the Agent loop closes
 * its settled results into Context, seals it as native_chain_rebased and continues the Turn.
 */
export class NativeChainReplayUnsafeError extends Error {
  public readonly code = 'NATIVE_CHAIN_REPLAY_UNSAFE';

  public constructor(public readonly transient: ProviderTransientError) {
    super(`${transient.message} (native chain has durable progress; it is rebased from Context instead of replayed)`);
    this.name = 'NativeChainReplayUnsafeError';
  }
}

export function isNativeChainReplayUnsafeError(error: unknown): error is NativeChainReplayUnsafeError {
  return error instanceof NativeChainReplayUnsafeError;
}

/** Every callback path uses the dispatch signal, including native proofs outside onEvent. */
export function assertProviderCallbackAuthority(signal: AbortSignal | undefined, modelRequestId: string): void {
  if (!signal?.aborted) return;
  throw handoffReason(signal) ?? new ExecutionHandoffError(
    `Provider callback for ModelRequest ${modelRequestId} belongs to an aborted dispatch.`
  );
}

const DEFAULT_PROVIDER_DISPATCH_TIMEOUT_MS = 20 * 60 * 1_000;
// 思考型模型（kimi-k3 等）在大上下文 prefill / 反代网关缓冲下，首个语义事件与思考间隙可长达数分钟。
// 误杀会丢弃本次未提交输出并消耗一次恢复预算；已有原生工具效果只能安全重建，不能重放。
// 真死连接仍由 20 分钟 dispatch 超时兜底，用户也可手动取消。因此默认值向宽容侧倾斜。
const DEFAULT_PROVIDER_FIRST_SEMANTIC_TIMEOUT_MS = 300_000;
const DEFAULT_PROVIDER_SEMANTIC_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_PROVIDER_ACTIVITY_HEARTBEAT_MS = 5_000;
const DEFAULT_COMPRESSION_COMPLETION_TIMEOUT_MS = 4.5 * 60 * 1_000;
const DEFAULT_PROVIDER_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const DEFAULT_ADAPTER_DRAIN_TIMEOUT_MS = 1_000;
/**
 * Display-only partial output is best effort during user cancellation. Waiting several seconds for
 * this secondary transcript decoration keeps the authoritative ModelRequest/Turn cancellation
 * behind a slow CAS/SQLite write, even though the transport has already been aborted.
 */
const USER_CANCELLED_PARTIAL_OUTPUT_FINALIZATION_TIMEOUT_MS = 750;
const DEFAULT_PARTIAL_OUTPUT_FINALIZATION_TIMEOUT_MS = 5_000;

export interface ProviderSemanticTimeouts {
  firstSemanticMs: number;
  semanticIdleMs: number;
  compressionCompletionMs: number;
}

/** Public machine-readable defaults; formal validators keep these aligned with the contracts. */
export const RELIABLE_PROVIDER_SEMANTIC_DEADLINES_MS = Object.freeze({
  ordinaryFirst: DEFAULT_PROVIDER_FIRST_SEMANTIC_TIMEOUT_MS,
  ordinaryIdle: DEFAULT_PROVIDER_SEMANTIC_IDLE_TIMEOUT_MS,
  compressionCompletion: DEFAULT_COMPRESSION_COMPLETION_TIMEOUT_MS
});

export interface ProviderDispatchResult {
  modelRequestId: string;
  attemptSeq: string;
  socketGeneration: string;
  terminalState?: string;
  superseded?: true;
}

/** One independent native Responses physical response, never the logical chain's billing total. */
export interface NativePhysicalResponseUsageObservation {
  responseId: string;
  previousResponseId?: string;
  streamSeq: string | bigint;
  usage?: Record<string, unknown>;
  /** A frozen local Context root, not by itself evidence of the whole provider-visible prompt. */
  contextRootId?: string;
  /** Only an adapter proving complete actual wire coverage may assert this. */
  contextCovered?: boolean;
  /** Measured by the capability while decoding this response; absent for a replayed response. */
  timing?: ModelResponseTiming;
}

/** Bounded latest physical observation, stored inside existing ModelRequest.stream_stats_json. */
export interface NativeLatestResponseUsage {
  responseId: string;
  previousResponseId?: string;
  streamSeq: string;
  attemptSeq: string;
  socketGeneration: string;
  physicalResponseCount: number;
  inputTokens?: number;
  outputTokens?: number;
  contextRootId?: string;
  contextCovered?: true;
}

export interface StreamEventResult {
  accepted: boolean;
  checkpointed: boolean;
  terminal: boolean;
  ignoredReason?: 'old-attempt' | 'old-socket-generation' | 'terminal' | 'checkpoint-capacity' | 'duplicate' | 'coalesced';
}

export interface CompletedModelRequestEvent {
  content: PlainJsonValue;
  usage?: PlainJsonValue;
}

/** One-object steering command; content is a single full MessageContent (composer attachments included). */
export interface NativeSteerCommand {
  commandId: string;
  conversationId: string;
  turnId: string;
  /** ExecutionLease generation captured by the caller's Turn view; proves the command targets the live owner. */
  leaseEpoch: string | bigint;
  content: MessageContent;
}

/** Registered by the Agent loop's native session while its dispatch owns a live native chain. */
export interface NativeSteeringSessionHandle {
  conversationId: string;
  turnId: string;
  modelRequestId: string;
  /** Execution authority captured when the native controller registered; never re-read later. */
  fence: ExecutionLeaseFence;
  steer(command: NativeSteerCommand): Promise<NativeSteeringReceipt>;
}

export type { NativeSteeringReceipt, NativeSteeringUpdate };

export type ProviderTransientReason =
  | 'connection_interrupted'
  | 'rate_limited'
  | 'temporary_service_error'
  | 'first_semantic_timeout'
  | 'stream_stalled'
  | 'compression_timeout';

export class ProviderTransientError extends Error {
  public constructor(
    public readonly reason: ProviderTransientReason,
    message: string,
    /** A new Attempt may replace partial output from the failed Attempt instead of appending to it. */
    public readonly retryAfterOutput = false,
    /** Provider-only hints; the durable Attempt budget and native effect fence remain authoritative. */
    public readonly retryOptions: { retryAfterMs?: number; maxRetries?: number } = {}
  ) {
    super(message);
    this.name = 'ProviderTransientError';
  }
}

export type ProviderCapabilityFailureReason =
  | 'native_compaction_unsupported'
  | 'unsupported_parameter'
  | 'unsupported_reasoning_mode'
  | 'provider_contract_violation';

/** Permanent Provider capability mismatch. It must not consume transient retry budget. */
export class ProviderCapabilityError extends Error {
  public readonly code = 'PROVIDER_CAPABILITY_MISMATCH';
  public readonly retryable = false;

  public constructor(
    public readonly reason: ProviderCapabilityFailureReason,
    message: string,
    public readonly status?: number,
    public readonly endpointKind?: string
  ) {
    super(message);
    this.name = 'ProviderCapabilityError';
  }
}

type ModelStreamCheckpointKind =
  | 'output_delta'
  | 'output_item_done'
  | 'native_control'
  | 'native_tool_call'
  | 'partial_summary'
  | 'terminal_summary';

interface StreamStats {
  compressionPurpose?: CompressionRequestPurpose;
  compressionDecision?: CompressionRecoveryDecision;
  failure?: ProviderRequestFailureFact;
  lastRetryFailure?: ProviderRetryFailure;
  thinkingSelection?: string;
  attemptSeq: string;
  socketGeneration: string;
  retryReason: ProviderTransientReason | null;
  retryMaxAttempts?: number;
  retryDelayMs?: number;
  retryConfiguredDelayMs?: number;
  retryProviderDelayMs?: number;
  retryForced?: boolean;
  retryNotBeforeAt?: number;
  providerStartedAt?: number;
  firstOutputAt?: number;
  completedAt?: number;
  streamOutputDurationMs?: number;
  /** Low-frequency metadata-only liveness marker; never contains Provider output bytes. */
  lastStreamSeq?: string;
  lastStreamEventAt?: number;
  /** Frozen native capability summary persisted from an accepted response.created; UI gating only. */
  nativeCapabilities?: OpenAIResponsesNativeCapabilities;
  /**
   * The FIRST physical response's actual usage.input_tokens of a native logical chain. Calibrates
   * the original ModelContextProjection root; never substituted by later/cumulative usage.
   */
  nativeInitialPromptTokenCount?: number;
  /** Constant-size last physical usage plus saturating distinct-response count; not cumulative billing. */
  nativeLatestResponseUsage?: NativeLatestResponseUsage;
  /** Per-response first-token time and output speed of a native chain, for the message footer. */
  nativeResponseMetrics?: ModelResponseMetrics;
  /** 终态才写：这次请求实际使用的 Claude 保留思考处理（按对话沿用，见 FullProviderRequest.claudeThinkingBinding）。 */
  claudeThinkingBinding?: 'drop_block' | 'strip_thinking';
}

interface StreamIdentity {
  attemptSeq: bigint;
  socketGeneration: bigint;
  stats: StreamStats;
}

interface StreamDurabilityState {
  outputDeltaCheckpointed: boolean;
  lastActivityPersistedAt: number;
}

interface FrozenAuthority {
  providerId: string;
  modelId: string;
  contextWindowTokens: number;
  compressionThresholdTokens: number;
  document: PlainJsonValue;
  compressionProviderId?: string;
  compressionModelId?: string;
  retryPolicy: FrozenProviderRetryPolicy;
  compressionRetryPolicy?: FrozenProviderRetryPolicy;
}

interface RequestBundle {
  request: DomainRow;
  operation: DomainRow;
  attempt: DomainRow;
  fence: DomainRow | null;
  turn: DomainRow;
}

interface CreationIdentity {
  turnId: string;
  contextRootId: string;
  authoritySnapshotId: string;
  providerId: string;
  modelId: string;
  contextWindowTokens: number;
  compressionThresholdTokens: number;
  estimatedContextTokens: number;
  settingsSnapshotContentObjectId: string | null;
  recipeObjectId: string;
}

const CONTENT_TYPE_RECIPE = 'application/vnd.limcode.model-request-recipe+json';
const CONTENT_TYPE_CHECKPOINT = 'application/vnd.limcode.model-stream-checkpoint+json';

/** First-release provider path: each socket dispatch is rebuilt from one frozen root and immutable recipe. */
export class ModelProviderControlPlane {
  private readonly context: ContextSequenceControlPlane;
  private readonly messageContents: LogicalMessageContentReader;
  private readonly attachmentCatalog: AttachmentCatalogProjection;
  private readonly attachmentHandles: ConversationAttachmentHandleRegistry;
  private readonly tokenEstimator: ReliableContextTokenEstimator;
  private readonly now: () => string;
  private readonly epochNow: () => number;
  private readonly semanticTimeouts: ProviderSemanticTimeouts;
  private readonly retryDelaysMs: readonly number[];
  private readonly adapterDrainTimeoutMs: number;
  private readonly compressionSettingsAuthority?: CompressionSettingsAuthority;
  private readonly activeSockets = new Map<string, Set<AbortController>>();
  private readonly cancelledPartialClosures = new WeakMap<AbortController, () => Promise<void>>();
  private readonly requestCancellations = new Map<string, Promise<ModelRequestCancelResult>>();
  private readonly activeDispatches = new Set<Promise<ProviderDispatchResult>>();
  private readonly preparedRecipes = new WeakSet<PreparedModelRequestRecipe>();
  private readonly activePreparedRecipes = new Map<string, { turnId: string; prepared: PreparedModelRequestRecipe;
    releaseBase?: () => void }>();
  private readonly preparedContexts = new WeakSet<PreparedOrdinaryRequestContext>();
  private readonly nativeSessions = new Map<string, NativeSteeringSessionHandle>();
  private readonly steeringListeners = new Set<(update: NativeSteeringUpdate) => void>();
  private readonly historicalTurnReminders = new HistoricalTurnReminderCache();
  private readonly historicalReminderEligibility = new HistoricalReminderEligibilityCache();
  /** Durable Astra steering submissions/receipts; shared with the Agent loop's native session. */
  public readonly nativeSteering: NativeSteeringStore;
  private handoff: ExecutionHandoffError | undefined;

  public constructor(
    private readonly database: RuntimeDatabase,
    private readonly contentStore: ContentAddressedStore,
    options: {
      now?: () => string;
      epochNow?: () => number;
      semanticTimeouts?: Partial<ProviderSemanticTimeouts>;
      retryDelaysMs?: readonly number[];
      adapterDrainTimeoutMs?: number;
      compressionSettingsAuthority?: CompressionSettingsAuthority;
      attachments?: AttachmentIngestService;
    } = {}
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.compressionSettingsAuthority = options.compressionSettingsAuthority;
    this.epochNow = options.epochNow ?? Date.now;
    this.semanticTimeouts = normalizeSemanticTimeouts(options.semanticTimeouts);
    this.retryDelaysMs = normalizeRetryDelays(options.retryDelaysMs);
    this.adapterDrainTimeoutMs = positiveSafeInteger(
      options.adapterDrainTimeoutMs ?? DEFAULT_ADAPTER_DRAIN_TIMEOUT_MS,
      'adapterDrainTimeoutMs'
    );
    this.context = new ContextSequenceControlPlane(database, contentStore, { now: this.now });
    this.messageContents = new LogicalMessageContentReader(database, contentStore);
    this.attachmentCatalog = new AttachmentCatalogProjection(database);
    this.attachmentHandles = new ConversationAttachmentHandleRegistry(database, { now: this.now, contentStore });
    this.tokenEstimator = new ReliableContextTokenEstimator(database, contentStore);
    this.nativeSteering = new NativeSteeringStore(database, contentStore, {
      now: this.now,
      ...(options.attachments ? { attachments: options.attachments } : {})
    });
  }

  public prepareAttachmentCatalogProjection(
    conversationId: string,
    segments: readonly AttachmentCatalogProjectionSegment[],
    additionalMessageRevisionIds: readonly string[] = []
  ): Promise<PreparedAttachmentCatalogProjection> {
    return this.attachmentCatalog.prepare(conversationId, segments, additionalMessageRevisionIds);
  }

  public projectAttachmentCatalogState(
    conversationId: string,
    segments: readonly AttachmentCatalogProjectionSegment[],
    additionalMessageRevisionIds: readonly string[] = []
  ): Promise<AttachmentCatalogState> {
    return this.attachmentCatalog.projectState(conversationId, segments, additionalMessageRevisionIds);
  }

  public ensureAttachmentHandles(
    conversationId: string,
    catalog: readonly AttachmentCatalogEntry[]
  ): Promise<ConversationAttachmentHandleProjection> {
    return this.attachmentHandles.ensure(conversationId, catalog);
  }

  /**
   * The request settings a new request of this authority would freeze now: the current generation
   * and compression settings for its model selection. Read-only; freezeRequestSettings stores them.
   */
  public async resolveCurrentRequestSettings(
    authority: PlainJsonValue,
    conversationId: string
  ): Promise<PlainJsonValue | undefined> {
    if (!this.compressionSettingsAuthority) return undefined;
    const model = frozenModelSelection(authority);
    const combinedAuthority = this.compressionSettingsAuthority as CompressionSettingsAuthority & {
      loadRequestGenerationAndCompressionSettings?(
        model: ReturnType<typeof frozenModelSelection>,
        conversationId: string
      ): Promise<{ generation: RequestGenerationSettings; compression: RequestCompressionSettings }>;
    };
    let generation: RequestGenerationSettings | undefined;
    let selected: RequestCompressionSettings;
    if (typeof combinedAuthority.loadRequestGenerationAndCompressionSettings === 'function') {
      const combined = await combinedAuthority.loadRequestGenerationAndCompressionSettings(
        model,
        requireId(conversationId, 'conversationId')
      );
      generation = combined.generation;
      selected = combined.compression;
    } else {
      generation = await this.compressionSettingsAuthority.loadRequestGenerationSettings?.(
        model,
        requireId(conversationId, 'conversationId')
      );
      selected = await this.compressionSettingsAuthority.loadRequestCompressionSettings(model, generation?.generationConfig);
    }
    const snapshot = normalizePlainJson({ requestCompression: selected, ...(generation ? { requestGeneration: generation } : {}) }, '请求设置');
    applyRequestCompressionSettings(authority, snapshot);
    return snapshot;
  }

  public async freezeRequestSettings(turnId: string, authoritySnapshotId: string): Promise<string | undefined> {
    if (!this.compressionSettingsAuthority) return undefined;
    const lastRead = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ModelRequest').list({
        where: { turn_id: turnId }, orderBy: { column: 'request_seq', direction: 'desc' }, limit: 1
      })
    ]);
    const last = rows(lastRead.snapshot[0])[0];
    if (last && last.terminal_state !== 'cancelled') {
      const lastId = requireId(last.id, 'ModelRequest.id');
      const lastRecipeObjectId = requireId(last.recipe_object_id, 'ModelRequest.recipe_object_id');
      const retained = this.activePreparedRecipes.get(lastId)?.prepared;
      let recipe: PlainJsonValue;
      if (retained?.recipeObjectId === lastRecipeObjectId) {
        recipe = retained.recipe;
      } else {
        const recipeRow = await this.requireDomain('ContentObject', lastRecipeObjectId);
        recipe = parsePlainJson(await this.contentStore.read(asContentObjectMetadata(recipeRow)), 'ModelRequest recipe');
      }
      // 普通请求尚未建立时的恢复，必须继续使用先行压缩已经固定的设置。
      if (isCompressionRecipe(recipe)) {
        return optionalId(last.settings_snapshot_object_id, 'ModelRequest.settings_snapshot_object_id') ?? undefined;
      }
    }
    const frozen = await readFrozenTurnAuthority(this.database, this.contentStore, authoritySnapshotId, turnId);
    const snapshot = await this.resolveCurrentRequestSettings(
      frozen.document,
      frozen.conversationId
    );
    if (snapshot === undefined) return undefined;
    const content = await this.contentStore.ingest(
      this.database, canonicalPlainJson(snapshot), 'application/vnd.limcode.model-request-settings+json'
    );
    return content.id;
  }

  public async createModelRequest(command: CreateModelRequestCommand): Promise<ModelRequestCreationResult> {
    const turnId = requireId(command.turnId, 'turnId');
    const contextRootId = requireId(command.contextRootId, 'contextRootId');
    const authoritySnapshotId = requireId(command.authoritySnapshotId, 'authoritySnapshotId');
    const idempotencyKey = requireText(command.idempotencyKey, 'idempotencyKey');
    const settingsSnapshotContentObjectId = command.settingsSnapshotContentObjectId === undefined
      ? null
      : requireId(command.settingsSnapshotContentObjectId, 'settingsSnapshotContentObjectId');
    const recipe = normalizeModelRequestRecipe(command.recipe, 'ModelRequest recipe');
    const modelHandleCatalog = await resolveFrozenModelHandleCatalog(this.database, this.contentStore, recipe);
    const resolvedTools = await resolveFrozenToolDefinitions(this.database, this.contentStore, recipe);
    const recipeBytes = canonicalPlainJson(recipe, 'ModelRequest recipe');
    const modelRequestId = modelRequestIdFor(turnId, idempotencyKey);
    const projectionId = stableId('model_request_projection', modelRequestId);
    const operationId = stableId('model_request_operation', modelRequestId);
    const attemptId = stableId('model_request_attempt', modelRequestId, '1');

    const frozen = await this.readFrozenAuthority(authoritySnapshotId, turnId, settingsSnapshotContentObjectId ?? undefined);
    const compressionRequest = isCompressionRecipe(recipe);
    const compressionPolicy = compressionRequest ? frozenCompressionPolicy(frozen.document) : undefined;
    if (compressionRequest && !compressionPolicy) {
      throw new Error('Compression ModelRequest requires a frozen compression policy.');
    }
    const frozenProviderId = compressionRequest
      ? requireText(frozen.compressionProviderId, 'Frozen compression providerId')
      : frozen.providerId;
    const frozenModelId = compressionRequest
      ? requireText(frozen.compressionModelId, 'Frozen compression modelId')
      : frozen.modelId;
    const projectedEstimatedTokens = command.projectedEstimatedTokens === undefined
      ? undefined
      : requireNonNegativeSafeNumber(command.projectedEstimatedTokens, 'projectedEstimatedTokens');
    const identityBase = {
      turnId,
      contextRootId,
      authoritySnapshotId,
      providerId: frozenProviderId,
      modelId: frozenModelId,
      contextWindowTokens: compressionPolicy?.provider.contextWindowTokens ?? frozen.contextWindowTokens,
      compressionThresholdTokens: frozen.compressionThresholdTokens
    };
    const snapshot = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('Turn').get(turnId),
      DOMAIN_REPOSITORIES.domain('ContextSequenceRoot').get(contextRootId),
      DOMAIN_REPOSITORIES.domain('ModelRequest').get(modelRequestId)
    ]);
    const turn = requireRow(snapshot.snapshot[0], `Turn ${turnId}`);
    const contextRoot = requireRow(snapshot.snapshot[1], `ContextSequenceRoot ${contextRootId}`);
    if (contextRoot.conversation_id !== turn.conversation_id) {
      throw new Error('ContextSequenceRoot belongs to another Conversation.');
    }

    const contextEstimate: number = projectedEstimatedTokens ?? (compressionRequest
      ? await this.tokenEstimator.estimateRootPrefix(
          contextRootId,
          compressionSourceSegmentCount(recipe)
        )
      : await this.tokenEstimator.estimateRoot(contextRootId).then((estimate) =>
          estimate.estimatedTokens + (estimate.source === 'provider-observed-delta'
            ? 0
            : estimateRequestAuthorityTokens(frozen.document, recipe, resolvedTools))
        ));
    const identity = {
      ...identityBase,
      estimatedContextTokens: contextEstimate,
      settingsSnapshotContentObjectId
    };
    const existing = snapshot.snapshot[2] && !Array.isArray(snapshot.snapshot[2])
      ? snapshot.snapshot[2]
      : null;
    if (existing) {
      return this.replayCreation(existing, modelRequestId, projectionId, operationId, attemptId, {
        ...identity,
        recipeObjectId: this.contentStore.identity(recipeBytes, CONTENT_TYPE_RECIPE).id
      });
    }
    const recipeContent = await this.contentStore.prepare(this.database, recipeBytes, CONTENT_TYPE_RECIPE);
    const now = this.timestamp();
    const generationModel = isRecord(frozen.document) && isRecord(frozen.document.model) ? frozen.document.model : undefined;
    const initialStats: StreamStats = {
      attemptSeq: '1', socketGeneration: '0', retryReason: null,
      ...compressionExecutionMetadata(recipe),
      ...(!compressionRequest && generationModel?.generationConfig ? { thinkingSelection: `${frozenModelId}: ${generationModel.thinkingControlledByBody ? '由自定义请求体控制' : sessionThinkingDisplayLabel(generationModel.provider as LlmProviderKind, frozenModelId, generationModel.thinkingConfig as LlmThinkingConfigRecord)}` } : {})
    };
    const expectedHead = command.expectedContextHeadRootId === undefined ? undefined
      : rows((await this.database.snapshot([DOMAIN_REPOSITORIES.domain('ConversationContextHeadLink').list({
          where: { conversation_id: requireId(turn.conversation_id, 'Turn.conversation_id') }, limit: 1
        })])).snapshot[0])[0];
    if (command.expectedContextHeadRootId !== undefined
      && (command.expectedContextHeadRootId !== contextRootId || !expectedHead)) {
      throw new Error('Automatic compression creation requires its exact active Context head.');
    }
    const contextHandleSteps = isRecord(recipe) && (recipe.kind === 'reliable-agent-turn' || recipe.kind === 'reliable-context-compression')
      ? await prepareConversationContextHandleUpdate({ database: this.database, contentStore: this.contentStore,
          conversationId: requireId(turn.conversation_id, 'Turn.conversation_id'), catalog: modelHandleCatalog,
          current: command.preparedContextHandleState,
          ...(isRecord(recipe.modelHandleCatalogReference) ? { baseContentObjectId: recipe.modelHandleCatalogReference.baseContentObjectId } : {}),
          contextRootId, scope: recipe.contextHandleScope, source: compressionRequest ? 'compression' : 'ordinary', now }) : [];
    const modelRequestRowBase: DomainRow = {
      id: modelRequestId,
      turn_id: turnId,
      status: 'prepared',
      terminal_state: null,
      provider_id: frozenProviderId,
      model_id: frozenModelId,
      context_window_tokens: BigInt(identity.contextWindowTokens),
      compression_threshold_tokens: BigInt(frozen.compressionThresholdTokens),
      estimated_context_tokens: BigInt(contextEstimate),
      authority_snapshot_id: authoritySnapshotId,
      settings_snapshot_object_id: settingsSnapshotContentObjectId,
      recipe_object_id: recipeContent.metadata.id,
      usage_json: null,
      stream_stats_json: initialStats,
      created_at: now,
      updated_at: now
    };
    const steps: RepositoryTransactionStep[] = [
      ...contextHandleSteps,
      DOMAIN_REPOSITORIES.domain('Turn').assert(turnId, { status: 'active', conversation_id: turn.conversation_id }),
      ...(expectedHead ? [DOMAIN_REPOSITORIES.domain('ConversationContextHeadLink').assert(
        requireId(expectedHead.id, 'Context head id'), { conversation_id: requireId(turn.conversation_id, 'Turn.conversation_id'), root_id: contextRootId }
      ), ...['interrupt_request', 'interrupt_current_turn', 'termination_request'].map(inputKind =>
        DOMAIN_REPOSITORIES.domain('PendingTurnInput').assertNone({ turn_id: turnId, state: 'pending', input_kind: inputKind })
      )] : []),
      ...preparedContentObjectSteps([recipeContent], 'model_request_recipe'),
      DOMAIN_REPOSITORIES.domain('ModelRequest').insertWithNextSequence(modelRequestRowBase, { column: 'request_seq', scope: { turn_id: turnId } }),
      DOMAIN_REPOSITORIES.domain('ModelContextProjection').insert({
        id: projectionId,
        owner_kind: 'model_request',
        owner_id: modelRequestId,
        root_id: contextRootId,
        purpose: 'provider-request',
        created_at: now
      }),
      DOMAIN_REPOSITORIES.domain('Operation').insertWithNextSequence({
        id: operationId,
        owner_kind: 'model_request',
        owner_id: modelRequestId,
        tool_call_id: null,
        status: 'pending',
        created_at: now,
        updated_at: now
      }, { column: 'operation_seq', scope: { owner_kind: 'model_request', owner_id: modelRequestId } }),
      DOMAIN_REPOSITORIES.domain('Attempt').insertWithNextSequence({
        id: attemptId,
        operation_id: operationId,
        status: 'pending',
        created_at: now,
        updated_at: now,
        completed_at: null
      }, { column: 'attempt_seq', scope: { operation_id: operationId } }),
      DOMAIN_REPOSITORIES.domain('Attempt').assert(attemptId, { attempt_seq: 1n })
    ];
    try {
      const commit = await this.database.transaction(steps);
      this.holdModelRequestRecipe(modelRequestId, turnId, recipeContent.metadata.id, recipe, modelHandleCatalog);
      const requestSeq = allocatedValue(commit.allocatedSequences, 'ModelRequest', modelRequestId, 'request_seq');
      return {
        modelRequestId,
        projectionId,
        operationId,
        attemptId,
        requestSeq,
        commitSeq: commit.commitSeq,
        deduplicated: false,
        modelRequest: { ...modelRequestRowBase, request_seq: BigInt(requestSeq) }
      };
    } catch (error) {
      if (!isRecoverableProviderRace(error)) throw error;
      const raced = await this.getOptional('ModelRequest', modelRequestId);
      if (!raced) return rethrowContextHandleStateRace(this.database, contextHandleSteps, error);
      return this.replayCreation(raced, modelRequestId, projectionId, operationId, attemptId, {
        ...identity,
        recipeObjectId: recipeContent.metadata.id
      });
    }
  }

  private async buildFullRequest(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    preparedRecipe?: PreparedModelRequestRecipe,
    preparedContext?: PreparedOrdinaryRequestContext
  ): Promise<FullProviderRequest> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    const attemptSeq = decimalBigInt(attemptSeqInput, 'attemptSeq');
    const socketGeneration = decimalBigInt(socketGenerationInput, 'socketGeneration');
    const headSnap = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ModelRequest').get(modelRequestId),
      DOMAIN_REPOSITORIES.domain('ModelContextProjection').list({
        where: { owner_kind: 'model_request', owner_id: modelRequestId }, limit: 2
      })
    ]);
    const request = requireRow(headSnap.snapshot[0], `ModelRequest ${modelRequestId}`);
    const loadedRecipe = preparedRecipe ?? await this.readModelRequestRecipe(request);
    if (!this.preparedRecipes.has(loadedRecipe)
      || loadedRecipe.modelRequestId !== modelRequestId
      || loadedRecipe.recipeObjectId !== request.recipe_object_id) {
      throw new Error('Prepared ModelRequest recipe differs from its registered request identity.');
    }
    // Fork copies retain the owner relation under a copy-derived row id. The unique owner index
    // identifies both original and copied projections without assuming their creation-time id.
    const projections = rows(headSnap.snapshot[1]);
    if (projections.length !== 1) throw new Error(`ModelRequest ${modelRequestId} must own exactly one frozen Context projection.`);
    const projection = projections[0];
    const turnId = requireId(request.turn_id, 'ModelRequest.turn_id');
    const authoritySnapshotId = requireId(request.authority_snapshot_id, 'ModelRequest.authority_snapshot_id');
    const settingsId = optionalId(request.settings_snapshot_object_id, 'ModelRequest.settings_snapshot_object_id') ?? undefined;
    const [frozen, settingsSnapshot] = await Promise.all([
      readRequestTurnAuthority(this.database, this.contentStore, authoritySnapshotId, turnId, settingsId),
      settingsId ? readRequestSettings(this.database, this.contentStore, settingsId) : undefined
    ]);
    const rootId = requireId(projection.root_id, 'ModelContextProjection.root_id');
    const reusable = this.ordinaryRequestContext(rootId, preparedContext);
    if (reusable && isCompressionRecipe(loadedRecipe.recipe)) {
      throw new TypeError('Ordinary prepared Context cannot supply a compression request.');
    }
    const materializeStartedAt = !reusable && this.database.performanceMetrics ? performance.now() : undefined;
    const pinnedBodies = reusable ? undefined : this.pinDecodedContextBodies();
    const materialized = reusable ?? await this.context.materialize(
      rootId,
      pinnedBodies && pinnedBodies.size > 0
        ? { knownBodyContentObjectIds: [...pinnedBodies.keys()] }
        : undefined
    );
    if (materializeStartedAt !== undefined) {
      this.database.recordPerformanceMetric({
        kind: 'context.materialize',
        mode: 'content',
        segmentCount: materialized.segments.length,
        durationMs: performance.now() - materializeStartedAt
      });
    }
    const recipe = loadedRecipe.recipe;
    const frozenAuthority = frozen.document;
    const contextConversationId = requireId(
      materialized.root.conversation_id,
      'ContextSequenceRoot.conversation_id'
    );
    if (contextConversationId !== frozen.conversationId) {
      throw new Error('Frozen Context projection belongs to another Conversation.');
    }
    const primaryModel = frozenModelIdentity(frozenAuthority);
    const compressionPolicy = isCompressionRecipe(recipe)
      ? frozenCompressionPolicy(frozenAuthority)
      : undefined;
    const frozenModel = compressionPolicy
      ? {
          providerId: compressionPolicy.provider.providerConfigId,
          modelId: compressionPolicy.provider.modelId
        }
      : primaryModel;
    if (frozenModel.providerId !== request.provider_id || frozenModel.modelId !== request.model_id) {
      throw new Error('Persisted ModelRequest provider/model no longer matches its frozen AuthoritySnapshot.');
    }
    let compressionSourceRootId = requireId(projection.root_id, 'ModelContextProjection.root_id');
    if (isRecord(recipe) && recipe.kind === 'reliable-context-compression' && recipe.sourceRootId !== compressionSourceRootId) {
      const originalRootId = requireId(recipe.sourceRootId, 'Compression recipe.sourceRootId');
      // A copied projection is re-homed, while the recipe keeps its immutable original root.
      // Reuse the historical reader's exact fork timestamp, root shape and ordered-source proof.
      await assertCopiedProjection(this.database, this.contentStore, contextConversationId, originalRootId,
        await this.context.materializeStructure(compressionSourceRootId));
      compressionSourceRootId = originalRootId;
    }
    const providerSegments = compressionRequestSegments(recipe, compressionSourceRootId, materialized.segments);
    const requestCreatedAt = domainTimestampMs(request.created_at);
    const addendaKey = reusable && providerSegments === materialized.segments
      ? requestAddendaReuseKey(turnId, authoritySnapshotId, settingsId, recipe)
      : undefined;
    const requestAddenda = addendaKey !== undefined && reusable?.previewAddenda?.key === addendaKey
      ? reusable.previewAddenda.value
      : withTurnReminderHistory(
          await this.materializeRequestAddenda(recipe, turnId, reusable?.currentTurnInputFacts, frozen.conversationId),
          await this.materializeTurnReminderHistory(frozenAuthority, recipe, providerSegments)
        );
    const attachmentCatalogState = normalizeAttachmentCatalogState(
      isRecord(recipe) ? recipe.attachmentCatalogState : undefined,
      'ModelRequest recipe.attachmentCatalogState'
    );
    const nativeAdmittedCallIds = isRecord(recipe) && isRecord(recipe.nativeResponses)
      ? await this.listNativeAdmittedProviderCallIds(contextConversationId, providerSegments)
      : undefined;
    const providerContext = reusable?.context ?? resolveProviderContextSegments(
      this.database,
      providerSegments as readonly MaterializedContextSegment[],
      pinnedBodies
    );
    if (isRecord(recipe) && recipe.sourceReplay !== undefined
      && recipe.sourceReplay !== 'immutable_provenance') {
      throw new TypeError('Unsupported compression source replay policy.');
    }
    const sourceReplay = isRecord(recipe) && recipe.sourceReplay === 'immutable_provenance'
      ? 'immutable_provenance' as const
      : undefined;
    if (sourceReplay && (!compressionPolicy || !isRecord(recipe) || recipe.trigger !== 'manual')) {
      throw new TypeError('Immutable compression source replay requires an explicit manual compression request.');
    }
    const compressionSourceContext = compressionPolicy && isRecord(recipe)
      && (recipe.compressionMethodKind !== 'provider_native' || sourceReplay)
      ? await expandTextCompressionSources(this.database, this.contentStore, frozen.conversationId, providerContext,
          sourceReplay ? { sourceReplay } : {})
      : undefined;
    assertAttachmentProjectionCoverage(attachmentCatalogState.catalog, [
      ...providerContext,
      ...(requestAddenda.requestAddenda?.currentTurnInputs ?? [])
    ]);
    return {
      kind: 'full-model-request',
      modelRequestId,
      conversationId: frozen.conversationId,
      attemptSeq: attemptSeq.toString(),
      socketGeneration: socketGeneration.toString(),
      ...(requestCreatedAt === undefined ? {} : { requestCreatedAt }),
      providerId: frozenModel.providerId,
      modelId: frozenModel.modelId,
      authoritySnapshot: frozenAuthority,
      ...(settingsSnapshot === undefined ? {} : { settingsSnapshot }),
      recipe,
      resolvedModelHandleCatalog: loadedRecipe.modelHandleCatalog,
      resolvedTools: await resolveFrozenToolDefinitions(this.database, this.contentStore, recipe),
      context: providerContext,
      ...(compressionSourceContext ? { compressionSourceContext } : {}),
      attachmentCatalogState,
      ...(nativeAdmittedCallIds !== undefined && nativeAdmittedCallIds.length > 0
        ? { nativeAsyncAdmittedCallIds: nativeAdmittedCallIds }
        : {}),
      ...conversationClaudeThinkingBinding(providerSegments),
      ...requestAddenda
    };
  }

  public async readModelRequestRecipe(request: DomainRow): Promise<PreparedModelRequestRecipe> {
    const modelRequestId = requireId(request.id, 'ModelRequest.id');
    const recipeObjectId = requireId(request.recipe_object_id, 'ModelRequest.recipe_object_id');
    const retained = this.activePreparedRecipes.get(modelRequestId)?.prepared;
    if (retained?.recipeObjectId === recipeObjectId) return retained;
    const metadata = await this.requireDomain('ContentObject', recipeObjectId);
    const recipe = parsePlainJson(await this.contentStore.read(asContentObjectMetadata(metadata)), 'ModelRequest recipe');
    const catalog = await resolveFrozenModelHandleCatalog(this.database, this.contentStore, recipe);
    return this.holdModelRequestRecipe(modelRequestId, request.status === 'terminal' ? undefined
      : requireId(request.turn_id, 'ModelRequest.turn_id'), recipeObjectId, recipe, catalog);
  }

  /** The producer finishes one frozen recipe before preview; subsequent consumers reuse its view. */
  public prepareModelRequestRecipe(recipeValue: PlainJsonValue, catalog: ModelHandleCatalog): PlainJsonValue {
    const recipe = normalizeModelRequestRecipe(recipeValue, 'ModelRequest recipe');
    freezeRecipeValue(recipe);
    rememberPreparedFrozenModelHandleCatalog(recipe as object, catalog);
    return recipe;
  }

  public refreezeModelRequestRecipe(recipe: PlainJsonValue, fields: Record<string, PlainJsonValue>): PlainJsonValue {
    const catalog = preparedFrozenModelHandleCatalog(recipe);
    if (!catalog || !isRecord(recipe)) throw new Error('Recipe refinement requires its producer-owned prepared catalog.');
    return this.prepareModelRequestRecipe({ ...recipe, ...fields }, catalog);
  }

  private holdModelRequestRecipe(modelRequestId: string, turnId: string | undefined, recipeObjectId: string,
    recipe: PlainJsonValue, catalog: ModelHandleCatalog): PreparedModelRequestRecipe {
    freezeRecipeValue(recipe);
    const modelHandleCatalog = rememberPreparedFrozenModelHandleCatalog(recipe as object, catalog);
    const prepared = Object.freeze({ modelRequestId, recipeObjectId, recipe, modelHandleCatalog });
    this.preparedRecipes.add(prepared);
    const releaseBase = turnId ? retainPreparedModelHandleBase(this.database, this.contentStore, modelHandleCatalog) : undefined;
    this.releasePreparedRequestRecipe(modelRequestId);
    if (turnId) this.activePreparedRecipes.set(modelRequestId, { turnId, prepared, releaseBase });
    return prepared;
  }

  private releasePreparedRequestRecipe(modelRequestId: string): void {
    this.activePreparedRecipes.get(modelRequestId)?.releaseBase?.();
    this.activePreparedRecipes.delete(modelRequestId);
  }

  public releasePreparedTurnRecipes(turnId: string): void {
    for (const [requestId, held] of this.activePreparedRecipes) {
      if (held.turnId === turnId) this.releasePreparedRequestRecipe(requestId);
    }
  }

  /** Explicit dry-run/replay; it reads only the immutable request projection and CAS objects. */
  public async replay(modelRequestIdInput: string): Promise<FullProviderRequest> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    const request = await this.requireDomain('ModelRequest', modelRequestId);
    const stats = parseStreamStats(request.stream_stats_json);
    return this.buildFullRequest(modelRequestId, stats.attemptSeq, stats.socketGeneration);
  }

  /** Pin current decoded immutable ordinary segment strings before requesting incremental Context materialization. */
  public pinDecodedContextBodies(): ReadonlyMap<string, string> {
    return decodedContextBodyCacheFor(this.database)?.snapshot() ?? new Map<string, string>();
  }

  /** Decode once, retaining strings and metadata, never a second copy of the Context bytes. */
  public prepareOrdinaryRequestContext(
    materialized: MaterializedContext,
    prepared: PreparedOrdinaryRequestContext = {},
    pinnedBodies?: ReadonlyMap<string, string>
  ): PreparedOrdinaryRequestContext {
    prepared.value = {
      root: materialized.root,
      segments: materialized.segments.map(({ content: _content, ...metadata }) => metadata),
      context: resolveProviderContextSegments(this.database, materialized.segments, pinnedBodies)
    };
    this.preparedContexts.add(prepared);
    return prepared;
  }

  public preparedContextForEstimation(prepared?: PreparedOrdinaryRequestContext) {
    if (!prepared?.value) return undefined;
    const value = this.ordinaryRequestContext(String(prepared.value.root.id), prepared)!;
    return {
      root: value.root,
      segments: value.segments.map((segment, index) => ({ ...segment, content: value.context[index]!.content })),
      ...(value.preparedAttachments ? { preparedAttachments: value.preparedAttachments } : {})
    };
  }

  private ordinaryRequestContext(rootId: string, prepared?: PreparedOrdinaryRequestContext) {
    if (!prepared?.value) return undefined;
    if (!this.preparedContexts.has(prepared) || prepared.value.root.id !== rootId) {
      throw new Error('Prepared ordinary Context differs from the immutable request root.');
    }
    return prepared.value;
  }

  /** Builds a deterministic ordinary request preview without allocating a ModelRequest sequence. */
  public async previewOrdinaryRequest(
    command: CreateModelRequestCommand, preparedContext?: PreparedOrdinaryRequestContext
  ): Promise<FullProviderRequest> {
    const turnId = requireId(command.turnId, 'turnId');
    const contextRootId = requireId(command.contextRootId, 'contextRootId');
    const authoritySnapshotId = requireId(command.authoritySnapshotId, 'authoritySnapshotId');
    const idempotencyKey = requireText(command.idempotencyKey, 'idempotencyKey');
    const recipe = normalizeModelRequestRecipe(command.recipe, 'ModelRequest preview recipe');
    if (isCompressionRecipe(recipe)) throw new TypeError('Ordinary request preview cannot use a compression recipe.');
    const reusable = this.ordinaryRequestContext(contextRootId, preparedContext);
    const pinnedBodies = reusable ? undefined : this.pinDecodedContextBodies();
    const [frozen, materialized] = await Promise.all([
      readRequestTurnAuthority(this.database, this.contentStore, authoritySnapshotId, turnId, command.settingsSnapshotContentObjectId),
      reusable ?? this.context.materialize(
        contextRootId,
        pinnedBodies && pinnedBodies.size > 0
          ? { knownBodyContentObjectIds: [...pinnedBodies.keys()] }
          : undefined
      )
    ]);
    if (requireId(materialized.root.conversation_id, 'ContextSequenceRoot.conversation_id') !== frozen.conversationId) {
      throw new Error('Preview Context projection belongs to another Conversation.');
    }
    const model = frozenModelIdentity(frozen.document);
    const requestAddenda = withTurnReminderHistory(
      await this.materializeRequestAddenda(recipe, turnId, reusable?.currentTurnInputFacts, frozen.conversationId),
      await this.materializeTurnReminderHistory(frozen.document, recipe, materialized.segments)
    );
    if (reusable) {
      reusable.previewAddenda = {
        key: requestAddendaReuseKey(turnId, authoritySnapshotId, command.settingsSnapshotContentObjectId, recipe),
        value: requestAddenda
      };
    }
    const attachmentCatalogState = normalizeAttachmentCatalogState(
      isRecord(recipe) ? recipe.attachmentCatalogState : undefined,
      'ModelRequest preview recipe.attachmentCatalogState'
    );
    const providerContext = reusable?.context
      ?? resolveProviderContextSegments(
        this.database,
        materialized.segments as readonly MaterializedContextSegment[],
        pinnedBodies
      );
    assertAttachmentProjectionCoverage(attachmentCatalogState.catalog, [
      ...providerContext,
      ...(requestAddenda.requestAddenda?.currentTurnInputs ?? [])
    ]);
    return {
      kind: 'full-model-request',
      modelRequestId: modelRequestIdFor(turnId, idempotencyKey),
      conversationId: frozen.conversationId,
      attemptSeq: '1',
      socketGeneration: '1',
      providerId: model.providerId,
      modelId: model.modelId,
      authoritySnapshot: frozen.document,
      recipe,
      resolvedModelHandleCatalog: await resolveFrozenModelHandleCatalog(this.database, this.contentStore, recipe),
      resolvedTools: await resolveFrozenToolDefinitions(this.database, this.contentStore, recipe),
      context: providerContext,
      attachmentCatalogState,
      ...conversationClaudeThinkingBinding(materialized.segments),
      ...requestAddenda
    };
  }

  /** Planning and dispatch both invoke the adapter's exact projection hook. */
  public planFullRequest(
    fullRequest: FullProviderRequest,
    adapter: FullRequestProviderAdapter
  ): FullRequestPlanningBudget {
    if (adapter.providerId !== fullRequest.providerId) {
      throw providerConflict('Request preview adapter does not match its frozen provider.');
    }
    const compression = isCompressionRecipe(fullRequest.recipe)
      ? frozenCompressionPolicy(fullRequest.authoritySnapshot)
      : undefined;
    const context = frozenContextProfile(fullRequest.authoritySnapshot);
    const breakdown = adapter.estimateFullRequestInput?.(fullRequest)
      ?? fallbackRequestBreakdown(estimateFullProviderContextFallback(fullRequest));
    return calculateFullRequestPlanningBudget({
      contextWindowTokens: compression?.provider.contextWindowTokens ?? context.contextWindowTokens,
      maxOutputTokens: compression?.provider.maxOutputTokens
        ?? frozenPrimaryMaxOutputTokens(fullRequest.authoritySnapshot),
      compressionThresholdTokens: compression ? context.contextWindowTokens : context.compressionThresholdTokens,
      breakdown
    });
  }

  /** Kernel opt-in; same validation/estimation order, without changing synchronous planning callers. */
  public async planFullRequestAsync(
    fullRequest: FullProviderRequest,
    adapter: FullRequestProviderAdapter,
    controls: ModelProjectionWorkControls = {},
    preparedContext?: PreparedOrdinaryRequestContext
  ): Promise<FullRequestPlanningBudget> {
    if (adapter.providerId !== fullRequest.providerId) {
      throw providerConflict('Request preview adapter does not match its frozen provider.');
    }
    const compression = isCompressionRecipe(fullRequest.recipe)
      ? frozenCompressionPolicy(fullRequest.authoritySnapshot)
      : undefined;
    const context = frozenContextProfile(fullRequest.authoritySnapshot);
    const workControls = { ...controls, checkpoint: async () => {
      this.assertNotHandingOff(); await controls.checkpoint?.(); this.assertNotHandingOff();
    } };
    const shared = preparedContext?.value;
    const prepared = !compression && shared && adapter.prepareFullRequestAsync
      ? await adapter.prepareFullRequestAsync(fullRequest, workControls) : undefined;
    if (prepared && shared) shared.providerRequest = prepared;
    const breakdown = prepared?.breakdown ?? (adapter.estimateFullRequestInputAsync
      ? await adapter.estimateFullRequestInputAsync(fullRequest, workControls)
      : adapter.estimateFullRequestInput?.(fullRequest)
        ?? fallbackRequestBreakdown(estimateFullProviderContextFallback(fullRequest)));
    return calculateFullRequestPlanningBudget({
      contextWindowTokens: compression?.provider.contextWindowTokens ?? context.contextWindowTokens,
      maxOutputTokens: compression?.provider.maxOutputTokens
        ?? frozenPrimaryMaxOutputTokens(fullRequest.authoritySnapshot),
      compressionThresholdTokens: compression ? context.contextWindowTokens : context.compressionThresholdTokens,
      breakdown
    });
  }

  /** Reads the single fenced terminal checkpoint; callers never reconstruct results from transient deltas. */
  public async completedEvent(modelRequestIdInput: string): Promise<CompletedModelRequestEvent> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    const request = await this.requireDomain('ModelRequest', modelRequestId);
    if (request.status !== 'terminal' || request.terminal_state !== 'completed') {
      throw new Error(`ModelRequest ${modelRequestId} is not durably completed.`);
    }
    const snapshot = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ModelStreamCheckpoint').list({
        where: { model_request_id: modelRequestId },
        limit: MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT + 1
      })
    ]);
    const terminal = rows(snapshot.snapshot[0])
      .filter((row) => row.checkpoint_kind === 'terminal_summary')
      .sort((left, right) => {
        const a = decimalBigInt(left.stream_seq, 'stream_seq');
        const b = decimalBigInt(right.stream_seq, 'stream_seq');
        return a < b ? 1 : a > b ? -1 : 0;
      })[0];
    if (!terminal) throw new Error(`ModelRequest ${modelRequestId} has no terminal checkpoint.`);
    const contentObject = await this.requireDomain(
      'ContentObject',
      requireId(terminal.content_object_id, 'ModelStreamCheckpoint.content_object_id')
    );
    const envelope = parsePlainJson(
      await this.contentStore.read(asContentObjectMetadata(contentObject)),
      'Model terminal checkpoint'
    );
    if (!isRecord(envelope) || envelope.kind !== 'completed') {
      throw new Error(`ModelRequest ${modelRequestId} terminal checkpoint is not completed.`);
    }
    return {
      content: normalizePlainJson(envelope.content, 'Model terminal checkpoint content'),
      ...(envelope.usage === undefined
        ? {}
        : { usage: normalizePlainJson(envelope.usage, 'Model terminal checkpoint usage') })
    };
  }

  public async dispatch(
    modelRequestIdInput: string,
    adapter: FullRequestProviderAdapter,
    options: ProviderDispatchOptions = {}
  ): Promise<ProviderDispatchResult> {
    if (this.handoff) throw this.handoff;
    const task = this.dispatchRequest(modelRequestIdInput, adapter, options);
    this.activeDispatches.add(task);
    try {
      return await task;
    } finally {
      this.activeDispatches.delete(task);
      this.releasePreparedRequestRecipe(modelRequestIdInput);
    }
  }

  /** Cancels only non-terminal ModelRequests owned by one Turn; sibling Turns keep streaming. */
  public async cancelTurnDispatches(turnIdInput: string, reason = 'turn-interrupt-requested'): Promise<number> {
    const turnId = requireId(turnIdInput, 'turnId');
    const active = (await this.database.activeModelRequests(turnId)).snapshot;
    await Promise.all(active.map((row) => this.cancel(
      requireId(row.id, 'ModelRequest.id'),
      requireText(reason, 'cancel reason')
    )));
    return active.length;
  }

  /** Stops transient provider work and waits until every dispatch has durably observed cancellation. */
  public async abortAllActiveDispatches(): Promise<void> {
    for (const sockets of this.activeSockets.values()) {
      for (const controller of sockets) controller.abort();
    }
    await Promise.allSettled([...this.activeDispatches]);
  }

  /** Aborts only process-local sockets; the ModelRequest remains resumable for another Host. */
  public async quiesceTurnDispatches(
    turnIdInput: string,
    reason = new ExecutionHandoffError()
  ): Promise<number> {
    const turnId = requireId(turnIdInput, 'turnId');
    const requests = (await this.database.activeModelRequests(turnId)).snapshot;
    let aborted = 0;
    for (const request of requests) {
      const active = this.activeSockets.get(requireId(request.id, 'ModelRequest.id'));
      for (const controller of active ?? []) {
        if (controller.signal.aborted) continue;
        controller.abort(reason);
        aborted += 1;
      }
    }
    return aborted;
  }

  /** Host shutdown uses handoff, never persistent Provider cancellation. */
  public assertNotHandingOff(): void {
    if (this.handoff) throw this.handoff;
  }

  public async quiesceAllActiveDispatches(
    reason = new ExecutionHandoffError()
  ): Promise<void> {
    this.handoff = reason;
    for (const sockets of this.activeSockets.values()) {
      for (const controller of sockets) {
        if (!controller.signal.aborted) controller.abort(reason);
      }
    }
    await Promise.allSettled([...this.activeDispatches]);
    for (const requestId of this.activePreparedRecipes.keys()) this.releasePreparedRequestRecipe(requestId);
  }

  /**
   * Agent-loop native sessions register while their dispatch owns a live chain. Returns the
   * unregister callback; registration is identity-checked so a stale stream never evicts a newer one.
   */
  public registerNativeSteeringSession(handle: NativeSteeringSessionHandle): () => void {
    const existing = this.nativeSessions.get(handle.turnId);
    if (existing && existing.modelRequestId !== handle.modelRequestId) {
      throw providerConflict(`Turn ${handle.turnId} already has an active native steering session.`);
    }
    this.nativeSessions.set(handle.turnId, handle);
    return () => {
      if (this.nativeSessions.get(handle.turnId) === handle) this.nativeSessions.delete(handle.turnId);
    };
  }

  /**
   * UI steering commands run outside the Agent loop's AsyncLocalStorage fence. Validate the payload
   * against the session's captured owner token, then execute every write under that exact fence.
   */
  public async steer(command: NativeSteerCommand): Promise<NativeSteeringReceipt> {
    const commandId = requireText(command.commandId, 'NativeSteerCommand.commandId');
    const turnId = requireId(command.turnId, 'NativeSteerCommand.turnId');
    const conversationId = requireId(command.conversationId, 'NativeSteerCommand.conversationId');
    const handle = this.nativeSessions.get(turnId);
    if (!handle) {
      throw new Error(`Turn ${turnId} has no active native steering session.`);
    }
    if (handle.conversationId !== conversationId) {
      throw new Error('Native steering command Conversation does not match the active session.');
    }
    if (handle.fence.generation.toString() !== String(command.leaseEpoch)) {
      throw new Error('Native steering command lease epoch does not match the active Turn owner.');
    }
    return runWithExecutionLeaseFence(handle.fence, () =>
      handle.steer({ ...command, commandId, turnId, conversationId })
    );
  }

  /** Reload/status view: every durable steering receipt of one Conversation, oldest first. */
  public steeringReceipts(conversationId: string): Promise<NativeSteeringReceipt[]> {
    return this.nativeSteering.receiptsForConversation(requireId(conversationId, 'conversationId'));
  }

  /** Process-local steering broadcast; fires only after the matching durable commit. */
  public subscribeSteering(listener: (update: NativeSteeringUpdate) => void): () => void {
    this.steeringListeners.add(listener);
    return () => {
      this.steeringListeners.delete(listener);
    };
  }

  /** Called by the Agent loop's native session after each durable steering commit. */
  public emitNativeSteeringUpdate(update: NativeSteeringUpdate): void {
    for (const listener of this.steeringListeners) {
      try {
        listener(update);
      } catch {
        // Observation must never become a second control path.
      }
    }
  }

  private async dispatchRequest(
    modelRequestIdInput: string,
    adapter: FullRequestProviderAdapter,
    options: ProviderDispatchOptions
  ): Promise<ProviderDispatchResult> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    if (!adapter || typeof adapter.sendFullRequest !== 'function') {
      throw new TypeError('Provider adapter must implement sendFullRequest.');
    }
    const adapterProviderId = requireText(adapter.providerId, 'Provider adapter.providerId');
    let request = options.initialRequest && options.initialRequest.id === modelRequestId
      ? options.initialRequest
      : await this.requireDomain('ModelRequest', modelRequestId);
    let stats = parseStreamStats(request.stream_stats_json);
    if (request.status === 'terminal') throw new Error('Terminal ModelRequest cannot be dispatched.');
    if (adapterProviderId !== request.provider_id) {
      throw providerConflict(`Provider adapter ${adapterProviderId} does not match frozen provider ${String(request.provider_id)}.`);
    }
    if (options.reconnect !== true && stats.socketGeneration !== '0') {
      throw new Error('ModelRequest was already dispatched; use reconnect explicitly.');
    }
    const recipeRead = { recipe: options.preparedRecipe, context: options.preparedContext };

    let attemptSeq = decimalBigInt(stats.attemptSeq, 'ModelRequest attemptSeq');
    let retryPolicy: FrozenProviderRetryPolicy | undefined;
    for (;;) {
      const pendingIdentity: StreamIdentity = {
        attemptSeq,
        socketGeneration: decimalBigInt(stats.socketGeneration, 'socketGeneration'),
        stats
      };
      if (stats.retryNotBeforeAt !== undefined && stats.retryNotBeforeAt > this.epochNow()) {
        const delayController = new AbortController();
        const detachCallerSignal = relayAbort(options.signal, delayController);
        const unregister = this.registerActiveSocket(modelRequestId, delayController);
        const abortWaiter = createAbortWaiter(delayController.signal);
        const delayWaiter = createRetryDelayWaiter(stats.retryNotBeforeAt, this.epochNow);
        try {
          await Promise.race([
            delayWaiter.promise,
            abortWaiter.promise
          ]);
        } finally {
          delayWaiter.dispose();
          abortWaiter.dispose();
          detachCallerSignal();
          unregister();
        }
        if (delayController.signal.aborted) {
          const handoff = handoffReason(delayController.signal);
          if (handoff) throw handoff;
          const cancelled = await this.cancelCurrentRequest(modelRequestId, 'cancelled-during-provider-retry-delay');
          return this.finishCancelledDispatch(modelRequestId, pendingIdentity, cancelled, options, 0n);
        }
        request = await this.requireDomain('ModelRequest', modelRequestId);
        const currentStats = parseStreamStats(request.stream_stats_json);
        if (request.status === 'terminal' || !sameStats(currentStats, stats)) {
          return this.finishResolvedDispatch(modelRequestId, pendingIdentity, options, 0n);
        }
      }

      if (options.signal?.aborted) {
        const handoff = handoffReason(options.signal);
        if (handoff) throw handoff;
        const cancelled = await this.cancelCurrentRequest(modelRequestId, 'cancelled-before-provider-dispatch');
        return this.finishCancelledDispatch(modelRequestId, pendingIdentity, cancelled, options, 0n);
      }
      const currentIdentity: StreamIdentity = {
        attemptSeq,
        socketGeneration: decimalBigInt(stats.socketGeneration, 'socketGeneration'),
        stats
      };
      const expectedGeneration = currentIdentity.socketGeneration + 1n;
      let prepared: PreparedProviderAttempt;
      try {
        prepared = await this.prepareProviderAttempt(request, modelRequestId, attemptSeq, expectedGeneration, adapter,
          stats.failure?.code === 'PROVIDER_MODEL_OUTPUT_INVALID', retryPolicy, options.signal, recipeRead);
        retryPolicy ??= prepared.continuation.retryPolicy;
      } catch (error) {
        if (isExecutionHandoffError(error)) throw error;
        if (options.signal?.aborted) {
          const handoff = handoffReason(options.signal);
          if (handoff) throw handoff;
          const cancelled = await this.cancelCurrentRequest(modelRequestId, 'cancelled-during-provider-preparation');
          return this.finishCancelledDispatch(modelRequestId, currentIdentity, cancelled, options, 0n);
        }
        let applied: boolean;
        try {
          applied = await retryLocalExecution(() => this.failRequest(modelRequestId, currentIdentity, error),
            { signal: options.signal });
        } catch (terminalError) {
          // Failed failure persistence cannot hand an already exhausted preparation budget to a
          // fresh outer retry loop. Retain the original exhaustion identity and both diagnostics.
          if (error instanceof LocalExecutionRecoveryExhaustedError && !isExecutionHandoffError(terminalError)) {
            throw Object.assign(error, { terminalError });
          }
          throw terminalError;
        }
        if (applied) {
          this.emitTransientTerminal(options, currentIdentity, 'failed', 1n, providerFailureTerminalState(error));
        }
        throw error;
      }
      const identity = await this.openSocketGeneration(
        modelRequestId,
        attemptSeq,
        stats
      );
      let lastObservedStreamSeq = 0n;
      const attemptStartedAt = this.epochNow();
      let receivedProviderOutput = false;
      let sawReplayUnsafeProviderEvent = false;
      let completedByThisSocket = false;
      let eventHandlerFailure: unknown;
      let failedPartialOutput: ProviderOutputStreamEvent | undefined;
      const controller = new AbortController();
      const executionFence = currentExecutionLeaseFence();
      let cancelledPartialClosure: Promise<void> | undefined;
      const closeCancelledPartial = (): Promise<void> => {
        // Public Stop and the dispatch abort branch share only this local closure, never the
        // dispatch promise itself. Ordinary callbacks have already lost their signal authority.
        cancelledPartialClosure ??= Promise.resolve().then(() => {
          const handoff = handoffReason(controller.signal);
          if (handoff) throw handoff;
          const close = () => this.finalizeFailedPartialOutput(
            modelRequestId,
            identity,
            failedPartialOutput,
            abortError(),
            undefined,
            USER_CANCELLED_PARTIAL_OUTPUT_FINALIZATION_TIMEOUT_MS
          );
          return executionFence ? runWithExecutionLeaseFence(executionFence, close) : close();
        });
        return cancelledPartialClosure;
      };
      this.cancelledPartialClosures.set(controller, closeCancelledPartial);
      const detachCallerSignal = relayAbort(options.signal, controller);
      const unregister = this.registerActiveSocket(modelRequestId, controller);
      const abortWaiter = createAbortWaiter(controller.signal);
      const { compression, configuredTimeoutMs, nativeRequest, priorNativeFailures, modelOutputRepair } = prepared.continuation;
      const timeoutWaiter = createProviderTimeoutWaiter(
        options.timeoutMs ?? configuredTimeoutMs
      );
      const progressWaiter = compression
        ? createCompressionProgressWaiter(this.semanticTimeouts.compressionCompletionMs)
        : createSemanticProgressWaiter({
            firstSemanticMs: this.semanticTimeouts.firstSemanticMs,
            semanticIdleMs: this.semanticTimeouts.semanticIdleMs
          });
      // Native logical requests span physical response boundaries; between a boundary and the next
      // response.created the server intentionally waits for our tool results/steering, and the
      // client lane-admission queue may hold this request before its first response.created.
      // Both are proven local/server waits: suspend the idle watchdog, never the total deadline.
      const nativeWait = { boundary: false, laneQueue: false, suspended: false };
      const updateNativeWaitSuspension = (next: Partial<{ boundary: boolean; laneQueue: boolean }>): void => {
        if (!nativeRequest) return;
        if (next.boundary !== undefined) nativeWait.boundary = next.boundary;
        if (next.laneQueue !== undefined) nativeWait.laneQueue = next.laneQueue;
        const shouldSuspend = nativeWait.boundary || nativeWait.laneQueue;
        if (shouldSuspend === nativeWait.suspended) return;
        nativeWait.suspended = shouldSuspend;
        if (shouldSuspend) {
          (progressWaiter as SemanticProgressWaiter).suspend();
        } else {
          (progressWaiter as SemanticProgressWaiter).resume();
        }
      };
      const streamDurability: StreamDurabilityState = {
        outputDeltaCheckpointed: false,
        lastActivityPersistedAt: this.epochNow() - (compression ? DEFAULT_PROVIDER_ACTIVITY_HEARTBEAT_MS : 0)
      };
      const assertCallbackAuthority = (): void => {
        // Cancellation belongs to the dispatch abort path; callbacks arriving afterward have
        // lost their write authority, even before SQLite can reject their old execution fence.
        assertProviderCallbackAuthority(controller.signal, modelRequestId);
      };
      let reportLocalFailure!: (result: { kind: 'rejected'; error: unknown }) => void;
      const localFailureOutcome = new Promise<{ kind: 'rejected'; error: unknown }>(resolve => {
        reportLocalFailure = resolve;
      });
      const adapterOutcome = Promise.resolve()
        .then(() => startPreparedProviderAttempt(prepared, adapter, {
          signal: controller.signal,
          onLocalFailure: (error) => {
            if (controller.signal.aborted) return;
            eventHandlerFailure = error;
            reportLocalFailure({ kind: 'rejected', error });
          },
          onFailedPartialOutput: (event) => {
            if (event.kind !== 'output_item_done' || !isRecord(event.content)
              || event.content.type !== PROVIDER_PARTIAL_OUTPUT_SNAPSHOT_TYPE) {
              throw new TypeError('Failed Provider output must be a display-only partial snapshot.');
            }
            failedPartialOutput ??= event;
          },
          ...(nativeRequest
            ? {
                native: {
                  onLaneQueueState: (queued: boolean) =>
                    updateNativeWaitSuspension({ laneQueue: queued === true })
                }
              }
            : {}),
          ...(compression ? {
            onCompressionProgress: async (streamSeq: string | bigint) => {
              if (controller.signal.aborted) return;
              const observedSeq = decimalBigInt(streamSeq, 'Provider compression progress streamSeq');
              if (observedSeq <= lastObservedStreamSeq) return;
              lastObservedStreamSeq = observedSeq;
              receivedProviderOutput = true;
              progressWaiter.observeProgress();
              await this.persistStreamActivityIfDue(
                modelRequestId,
                identity.attemptSeq,
                identity.socketGeneration,
                observedSeq,
                this.epochNow(),
                streamDurability,
                assertCallbackAuthority
              );
            }
          } : {}),
          onEvent: async (event) => {
            assertCallbackAuthority();
            const observedSeq = decimalBigInt(event.streamSeq, 'Provider event streamSeq');
            if (observedSeq > lastObservedStreamSeq) lastObservedStreamSeq = observedSeq;
            // Control acknowledgments never count as semantic progress; a proven input-wait
            // suspends the idle watchdog until the next response.created proves server activity.
            let semanticProgress = event.semanticProgress !== false;
            if (event.kind === 'native_control') {
              semanticProgress = false;
              if (nativeRequest) {
                const controlType = isRecord(event.content) ? event.content.type : undefined;
                if (controlType === 'response.completed' || controlType === 'response.incomplete') {
                  updateNativeWaitSuspension({ boundary: true });
                } else if (controlType === 'response.created') {
                  updateNativeWaitSuspension({ boundary: false, laneQueue: false });
                }
              }
            }
            if (semanticProgress) {
              receivedProviderOutput = true;
              sawReplayUnsafeProviderEvent = true;
              progressWaiter.observeProgress();
            }
            try {
              const eventResult = await retryLocalExecution(() => this.recordDispatchStreamEvent(
              modelRequestId,
              identity.attemptSeq,
              identity.socketGeneration,
              event,
              semanticProgress,
              streamDurability,
              assertCallbackAuthority
              ), { signal: controller.signal });
              if (event.kind === 'completed' && eventResult.accepted && eventResult.terminal) {
                completedByThisSocket = true;
              }
              return eventResult;
            } catch (failure) {
              // Abort during local checkpoint backoff has the same authority semantics as a
              // callback that arrived after abort. It must not become eventHandlerFailure.
              assertCallbackAuthority();
              eventHandlerFailure = failure;
              throw failure;
            }
          }
        }))
        .then(
          () => ({ kind: 'resolved' as const }),
          (error: unknown) => ({ kind: 'rejected' as const, error })
        );
      let outcome: Awaited<typeof adapterOutcome>
        | { kind: 'aborted' }
        | { kind: 'timed_out'; error: ProviderTransientError }
        | { kind: 'semantic_timed_out'; error: ProviderTransientError };
      try {
        outcome = await Promise.race([
          adapterOutcome,
          localFailureOutcome,
          abortWaiter.promise,
          timeoutWaiter.promise,
          progressWaiter.promise
        ]);
      } finally {
        abortWaiter.dispose();
        timeoutWaiter.dispose();
        progressWaiter.dispose();
        detachCallerSignal();
        unregister();
      }
      if (outcome.kind === 'aborted') {
        const handoff = handoffReason(controller.signal);
        if (handoff) throw handoff;
        const cancelled = await this.cancelCurrentRequest(
          modelRequestId, 'cancelled-during-provider-dispatch', closeCancelledPartial
        );
        return this.finishCancelledDispatch(modelRequestId, identity, cancelled, options, lastObservedStreamSeq);
      }
      const externallyAborted = controller.signal.aborted;
      let error: unknown;
      if (outcome.kind === 'resolved') {
        if (completedByThisSocket) {
          return dispatchResult(modelRequestId, identity, {
            superseded: false,
            terminalState: 'completed'
          });
        }
        const resolved = await this.finishResolvedDispatch(modelRequestId, identity, options, lastObservedStreamSeq);
        if (resolved.terminalState || resolved.superseded) return resolved;
        controller.abort();
        error = new ProviderTransientError(
          'connection_interrupted',
          'Provider adapter resolved before committing a completed terminal checkpoint.',
          true
        );
      } else if (outcome.kind === 'timed_out' || outcome.kind === 'semantic_timed_out') {
        error = outcome.error;
        controller.abort(outcome.error);
        await settleWithin(adapterOutcome, this.adapterDrainTimeoutMs);
      } else {
        error = outcome.error;
        // Rejection retires this callback generation too. Otherwise late SDK callbacks retain
        // authority during failure persistence or while the next Attempt is being prepared.
        controller.abort(error);
        await settleWithin(adapterOutcome, this.adapterDrainTimeoutMs);
      }
      if (isExecutionHandoffError(error)) throw error;
      // An SDK may call a disconnected/expired transport AbortError. Only our signal can cancel
      // the request; a rejected provider call without that authority is a recoverable interruption.
      if (!externallyAborted && error !== eventHandlerFailure
        && error instanceof Error && error.name === 'AbortError') {
        error = new ProviderTransientError('connection_interrupted', error.message, true);
      }
      if (
        outcome.kind !== 'timed_out'
        && outcome.kind !== 'semantic_timed_out'
        && externallyAborted
      ) {
        const handoff = handoffReason(controller.signal)
          ?? (isExecutionHandoffError(error) ? error : undefined);
        if (handoff) throw handoff;
        const cancelled = await this.cancelCurrentRequest(
          modelRequestId, 'cancelled-during-provider-dispatch', closeCancelledPartial
        );
        return this.finishCancelledDispatch(modelRequestId, identity, cancelled, options, lastObservedStreamSeq);
      }
      if (!(error instanceof ProviderTransientError)) {
        await this.finalizeFailedPartialOutput(modelRequestId, identity, failedPartialOutput, error, options.signal);
        const applied = await this.failRequest(modelRequestId, identity, error);
        if (!applied) return this.finishResolvedDispatch(modelRequestId, identity, options, lastObservedStreamSeq);
        this.emitTransientTerminal(
          options,
          identity,
          'failed',
          lastObservedStreamSeq + 1n,
          providerFailureTerminalState(error)
        );
        throw error;
      }
      const failedAt = this.epochNow();
      const nativeReplayUnsafe = nativeRequest && options.nativeReplayUnsafe?.() === true;
      const lastRetryFailure: ProviderRetryFailure = {
        attemptSeq: identity.attemptSeq.toString(), failedAt,
        elapsedMs: Math.max(0, failedAt - attemptStartedAt),
        phase: receivedProviderOutput || nativeReplayUnsafe ? 'after_output' : 'before_output',
        error: providerFailureFact(error)
      };
      if (nativeReplayUnsafe) {
        // Retrying would re-send the frozen input after tools were admitted or items committed:
        // the model would re-issue executed calls under new identities. Keep the request open and
        // unfailed; the caller closes its settled results into Context and rebases the Turn.
        await this.recordNativeRebaseFailure(modelRequestId, identity, error, lastRetryFailure,
          retryPolicy?.retryDelayMs ?? 0, requirePriorNativeFailures(priorNativeFailures), retryPolicy?.maxRetries ?? 0,
          retryPolicy?.enabled === true && retryPolicy.forceAllErrors === true);
        throw new NativeChainReplayUnsafeError(error);
      }
      if (sawReplayUnsafeProviderEvent && !error.retryAfterOutput) {
        const replayUnsafe = Object.assign(
          new Error(`${error.message}（已收到 Provider 输出，不自动重放请求。）`),
          { cause: error }
        );
        await this.finalizeFailedPartialOutput(modelRequestId, identity, failedPartialOutput, error, options.signal);
        const applied = await this.failRequest(modelRequestId, identity, replayUnsafe);
        if (!applied) return this.finishResolvedDispatch(modelRequestId, identity, options, lastObservedStreamSeq);
        this.emitTransientTerminal(
          options,
          identity,
          'failed',
          lastObservedStreamSeq + 1n,
          providerFailureTerminalState(replayUnsafe)
        );
        throw replayUnsafe;
      }
      const configuredMaxRetries = retryPolicy?.enabled ? retryPolicy.maxRetries : 0;
      const repairLimit = modelOutputRepair ? 2 : error.retryOptions.maxRetries;
      const maxRetries = repairLimit === undefined ? configuredMaxRetries
        : Math.min(configuredMaxRetries, Math.max(0, repairLimit - requirePriorNativeFailures(priorNativeFailures)));
      if (identity.attemptSeq >= BigInt(maxRetries + 1)) {
        const priorFailures = requirePriorNativeFailures(priorNativeFailures);
        error.message = `${error.message}（${configuredMaxRetries === 0 && priorFailures === 0
            ? '当前渠道或模型已关闭自动重试'
            : `已自动重试 ${priorFailures + Math.max(0, Number(identity.attemptSeq) - 1)} 次，达到本次请求的重试上限 ${priorFailures + maxRetries} 次`}。）`;
        await this.finalizeFailedPartialOutput(modelRequestId, identity, failedPartialOutput, error, options.signal);
        const applied = await this.failRequest(modelRequestId, identity, error, maxRetries);
        if (!applied) return this.finishResolvedDispatch(modelRequestId, identity, options, lastObservedStreamSeq);
        this.emitTransientTerminal(
          options,
          identity,
          'failed',
          lastObservedStreamSeq + 1n,
          providerFailureTerminalState(error),
          { retryAttempt: maxRetries, retryMaxAttempts: maxRetries }
        );
        throw error;
      }
      const retryAttempt = await this.createTransientRetry(
        modelRequestId,
        identity,
        error.reason,
        configuredMaxRetries,
        retryPolicy?.retryDelayMs ?? 0,
        error.retryOptions.retryAfterMs ?? 0,
        error,
        maxRetries,
        retryPolicy?.enabled === true && retryPolicy.forceAllErrors === true,
        lastRetryFailure
      );
      if (retryAttempt === null) {
        return this.finishResolvedDispatch(modelRequestId, identity, options, lastObservedStreamSeq);
      }
      this.emitTransientTerminal(
        options,
        identity,
        'failed',
        lastObservedStreamSeq + 1n,
        `provider_transient_${error.reason}`,
        {
          retrying: true,
          discardOutput: true,
          retryAttempt: Number(retryAttempt.attemptSeq - 1n),
          retryMaxAttempts: maxRetries,
          retryDelayMs: retryAttempt.delayMs,
          retryNotBeforeAt: retryAttempt.retryNotBeforeAt
        }
      );
      request = await this.requireDomain('ModelRequest', modelRequestId);
      stats = parseStreamStats(request.stream_stats_json);
      attemptSeq = retryAttempt.attemptSeq;
    }
  }

  private async prepareProviderAttempt(
    request: DomainRow,
    modelRequestId: string,
    attemptSeq: bigint,
    socketGeneration: bigint,
    adapter: FullRequestProviderAdapter,
    repairOutput: boolean,
    retainedRetryPolicy: FrozenProviderRetryPolicy | undefined,
    signal?: AbortSignal,
    recipeRead: { recipe?: PreparedModelRequestRecipe; context?: PreparedOrdinaryRequestContext } = {}
  ): Promise<PreparedProviderAttempt> {
    const fullRequest = await retryLocalExecution(async () => {
      this.assertNotHandingOff();
      recipeRead.recipe ??= await this.readModelRequestRecipe(request);
      return this.buildFullRequest(modelRequestId, attemptSeq, socketGeneration, recipeRead.recipe, recipeRead.context);
    }, { signal });
    // Neither the awaiting Agent loop nor this dispatch's retry state retains the first body.
    const preparedProjection = recipeRead.context?.value?.providerRequest;
    if (recipeRead.context) recipeRead.context.value = undefined;
    if (repairOutput) fullRequest.modelOutputRepair = true;
    const projectedRequest = adapter.prepareFullRequest?.(fullRequest, preparedProjection);
    this.assertRequestPreflight(request, fullRequest, adapter, projectedRequest?.breakdown);
    // The first Attempt owns the frozen retry policy, as before. A reconnect/retry must not
    // acquire a second policy authority just because its request body is rebuilt.
    const retryPolicy = retainedRetryPolicy ?? retryPolicyForFullRequest(fullRequest);
    const compression = isCompressionRecipe(fullRequest.recipe);
    let priorNativeFailures: ProviderAttemptContinuation['priorNativeFailures'];
    try { priorNativeFailures = { kind: 'ready', value: nativePriorFailures(fullRequest) }; }
    catch (error) { priorNativeFailures = { kind: 'invalid', error }; }
    return {
      request: projectedRequest ? undefined : fullRequest,
      ...(projectedRequest ? { projectedRequest } : {}),
      continuation: {
        retryPolicy,
        priorNativeFailures,
        modelOutputRepair: fullRequest.modelOutputRepair === true,
        compression,
        nativeRequest: !compression && isRecord(fullRequest.recipe) && isRecord(fullRequest.recipe.nativeResponses),
        configuredTimeoutMs: compression
          ? normalizeLlmCompressionMaxDurationMinutes(
              frozenCompressionPolicy(fullRequest.authoritySnapshot)?.config.maxDurationMinutes
            ) * 60_000
          : DEFAULT_PROVIDER_DISPATCH_TIMEOUT_MS
      }
    };
  }

  /** A retired transport cannot write ordinary events, but its captured display snapshot has a
   * separate, bounded closure window. It never creates a completed output or Context occurrence. */
  private async finalizeFailedPartialOutput(
    modelRequestId: string,
    identity: StreamIdentity,
    event: ProviderOutputStreamEvent | undefined,
    failure: unknown,
    callerSignal?: AbortSignal,
    timeoutMs = DEFAULT_PARTIAL_OUTPUT_FINALIZATION_TIMEOUT_MS
  ): Promise<void> {
    if (!event) return;
    const controller = new AbortController();
    const detach = relayAbort(callerSignal, controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const beforeSubmit = (): void => {
      this.assertNotHandingOff();
      assertProviderCallbackAuthority(controller.signal, modelRequestId);
    };
    try {
      await Promise.race([
        retryLocalExecution(() => this.recordStreamEvent(modelRequestId, identity.attemptSeq,
          identity.socketGeneration, event, { beforeSubmit }), { signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(
              `Provider partial-output finalization exceeded its ${timeoutMs}ms deadline.`
            );
            timedOut = true;
            controller.abort(error);
            reject(error);
          }, timeoutMs);
        })
      ]);
    } catch (error) {
      this.assertNotHandingOff();
      if (callerSignal?.aborted) throw callerSignal.reason;
      if (isExecutionHandoffError(error) && !timedOut) throw error;
      // Display recovery is best effort after its bounded window. Preserve the authoritative
      // Provider failure and still terminalize that exact request, rather than letting a local
      // display error cause a fresh dispatch of already-observed Provider output.
      if (failure instanceof Error && Object.isExtensible(failure)) {
        Object.defineProperty(failure, 'partialOutputFinalizationError', { value: error, configurable: true });
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // A request that lost the race must not commit later after failure terminalization.
      controller.abort();
      detach();
    }
  }

  /** Persistent request-level cancellation; one writer transaction always targets the latest identity. */
  /**
   * Closes a native logical request locally after a Host change. Its durable chain progress
   * (items, admitted calls and their results) is already represented in Context; replaying the
   * frozen input would make the model redo that work, so the physical chain is abandoned and the
   * Turn continues with a new full request.
   */
  public async sealNativeChainForRebase(modelRequestIdInput: string): Promise<void> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    const result = await this.cancelCurrentRequest(modelRequestId, NATIVE_CHAIN_REBASED_TERMINAL_STATE);
    if (!result.cancelled && result.terminalState !== NATIVE_CHAIN_REBASED_TERMINAL_STATE) {
      throw new Error(`Native ModelRequest ${modelRequestId} became terminal (${String(result.terminalState)}) before its rebase seal.`);
    }
  }

  public async cancel(modelRequestIdInput: string, reason = 'cancelled-by-user'): Promise<boolean> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    try {
      const result = await this.cancelCurrentRequest(modelRequestId, requireText(reason, 'cancel reason'));
      return result.cancelled;
    } catch (error) {
      // A recovery owner may replace the generation between the owning-host check and this CAS.
      // Its local socket must still be stopped, but the new owner remains solely responsible for
      // persistent ModelRequest state.
      this.abortActiveSockets(modelRequestId, isExecutionHandoffError(error) ? error : undefined);
      throw error;
    } finally {
      this.abortActiveSockets(modelRequestId);
    }
  }

  /**
   * Provider deltas already fan out through the process-local transient observer. Persist only the
   * first ordinary delta as a bounded progress marker; no production recovery reader reconstructs
   * output from later delta samples. Semantic item boundaries and the terminal fence continue to
   * await their own durable transaction.
   */
  private async recordDispatchStreamEvent(
    modelRequestId: string,
    attemptSeq: bigint,
    socketGeneration: bigint,
    event: ProviderOutputStreamEvent,
    semanticProgress: boolean,
    state: StreamDurabilityState,
    beforeSubmit?: () => void
  ): Promise<StreamEventResult> {
    beforeSubmit?.();
    const observedAt = this.epochNow();
    if (event.kind === 'output_delta' && state.outputDeltaCheckpointed) {
      if (semanticProgress && await this.persistStreamActivityIfDue(
        modelRequestId,
        attemptSeq,
        socketGeneration,
        event.streamSeq,
        observedAt,
        state,
        beforeSubmit
      )) {
        return { accepted: false, checkpointed: false, terminal: true, ignoredReason: 'terminal' };
      }
      return this.recordUndurableDispatchEvent('coalesced');
    }

    const result = await this.recordStreamEvent(modelRequestId, attemptSeq, socketGeneration, event, { beforeSubmit });
    if (
      event.kind === 'output_delta'
      && (result.checkpointed
        || result.ignoredReason === 'duplicate'
        || result.ignoredReason === 'checkpoint-capacity')
    ) {
      state.outputDeltaCheckpointed = true;
    }
    if (
      !result.terminal
      && result.accepted
      && semanticProgress
      && await this.persistStreamActivityIfDue(
        modelRequestId,
        attemptSeq,
        socketGeneration,
        event.streamSeq,
        observedAt,
        state,
        beforeSubmit
      )
    ) {
      return { accepted: false, checkpointed: false, terminal: true, ignoredReason: 'terminal' };
    }
    return result;
  }

  private async persistStreamActivityIfDue(
    modelRequestId: string,
    attemptSeq: bigint,
    socketGeneration: bigint,
    streamSeqInput: string | bigint,
    observedAt: number,
    state: StreamDurabilityState,
    beforeSubmit?: () => void
  ): Promise<boolean> {
    beforeSubmit?.();
    if (observedAt - state.lastActivityPersistedAt < DEFAULT_PROVIDER_ACTIVITY_HEARTBEAT_MS) return false;
    const activity = await this.database.recordModelStreamActivity({
      modelRequestId,
      attemptSeq,
      socketGeneration,
      streamSeq: decimalBigInt(streamSeqInput, 'Provider activity streamSeq'),
      observedAt,
      now: this.timestamp()
    }, { beforeSubmit });
    if (activity.accepted) state.lastActivityPersistedAt = observedAt;
    return activity.terminal;
  }

  private recordUndurableDispatchEvent(ignoredReason: 'coalesced'): StreamEventResult {
    if (this.database.performanceMetrics) {
      this.database.recordPerformanceMetric({
        kind: 'provider.stream_event',
        eventKind: 'output_delta',
        checkpointed: false,
        transactionCount: 0,
        durationMs: 0
      });
    }
    return { accepted: true, checkpointed: false, terminal: false, ignoredReason };
  }

  public async recordStreamEvent(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    eventInput: ProviderOutputStreamEvent,
    options: { beforeSubmit?: () => void } = {}
  ): Promise<StreamEventResult> {
    const event = normalizeStreamEvent(eventInput);
    const completed = event.kind === 'completed';
    const partialSummary = event.kind === 'output_item_done'
      && isRecord(event.content)
      && event.content.type === PROVIDER_PARTIAL_OUTPUT_SNAPSHOT_TYPE;
    const checkpointKind: ModelStreamCheckpointKind = event.kind === 'completed'
      ? 'terminal_summary'
      : partialSummary
        ? 'partial_summary'
        : event.kind;
    return this.recordStreamCheckpoint(modelRequestIdInput, attemptSeqInput, socketGenerationInput, {
      checkpointKind,
      envelopeKind: event.kind,
      streamSeq: event.streamSeq,
      content: event.content,
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
      ...(event.timing !== undefined ? { timing: event.timing } : {}),
      ...(completed && event.claudeThinkingBinding ? { claudeThinkingBinding: event.claudeThinkingBinding } : {})
    }, options);
  }

  /**
   * Essential durable admission proof for one completed native call item. Non-droppable and outside
   * the ordinary checkpoint capacity; the kernel executes the call only when this returns
   * checkpointed=true. Never emitted for deltas.
   */
  public async recordNativeToolCallProof(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    streamSeqInput: string | bigint,
    proof: PlainJsonValue,
    options: { beforeSubmit?: () => void; relatedContentObjects?: readonly PreparedContentObject[]; contentType?: string } = {}
  ): Promise<StreamEventResult> {
    return this.recordStreamCheckpoint(modelRequestIdInput, attemptSeqInput, socketGenerationInput, {
      checkpointKind: 'native_tool_call',
      envelopeKind: 'native_tool_call',
      streamSeq: decimalBigInt(streamSeqInput, 'streamSeq'),
      content: normalizePlainJson(proof, 'Native tool call proof'),
      contentType: options.contentType ?? NATIVE_TOOL_CALL_PROOF_CONTENT_TYPE,
      relatedContentObjects: options.relatedContentObjects
    }, options);
  }

  /** Persists the frozen native capabilities observed on an accepted response.created for UI gating. */
  public async persistNativeCapabilities(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    capabilities: OpenAIResponsesNativeCapabilities,
    options: { beforeSubmit?: () => void } = {}
  ): Promise<boolean> {
    const summary = normalizeNativeCapabilitiesSummary(capabilities);
    return this.mergeNativeStreamStats(modelRequestIdInput, attemptSeqInput, socketGenerationInput, (stats) => {
      const existing = isRecord(stats.nativeCapabilities) ? stats.nativeCapabilities : undefined;
      if (existing
        && existing.asyncTools === summary.asyncTools
        && existing.steering === summary.steering
        && existing.reasoningUpdates === summary.reasoningUpdates
        && existing.multiplexing === summary.multiplexing
        && existing.explicitCaching === summary.explicitCaching) {
        return { outcome: 'present' };
      }
      return { outcome: 'write', stats: { ...stats, nativeCapabilities: summary } };
    }, options);
  }

  /**
   * Persists the first physical response's actual prompt tokens of a native chain exactly once;
   * later responses and cumulative totals never overwrite this original-root anchor.
   */
  public async persistNativeInitialPromptTokens(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    tokenCountInput: number,
    options: { beforeSubmit?: () => void } = {}
  ): Promise<boolean> {
    const tokenCount = requireNonNegativeSafeNumber(tokenCountInput, 'nativeInitialPromptTokenCount');
    return this.mergeNativeStreamStats(modelRequestIdInput, attemptSeqInput, socketGenerationInput, (stats) =>
      stats.nativeInitialPromptTokenCount !== undefined
        ? { outcome: 'present' as const }
        : { outcome: 'write' as const, stats: { ...stats, nativeInitialPromptTokenCount: tokenCount } },
      options
    );
  }

  /**
   * Fenced idempotent observation, callable after the physical native_control checkpoint. A missing
   * usage is still a real response with an unknown token count; it must not inherit a predecessor's
   * input count. No new physical SQLite schema/table is created.
   */
  public async persistNativeResponseUsage(
    modelRequestId: string,
    attemptSeq: string | bigint,
    socketGeneration: string | bigint,
    observation: NativePhysicalResponseUsageObservation,
    options: { beforeSubmit?: () => void } = {}
  ): Promise<boolean> {
    // Parse and validate before touching persistent state (including on duplicate delivery).
    foldNativeResponseUsage(undefined, observation, attemptSeq, socketGeneration);
    const timing = observation.timing === undefined ? undefined : parseNativeResponseTiming(observation.timing);
    return this.mergeNativeStreamStats(modelRequestId, attemptSeq, socketGeneration, (stats) => {
      const latest = foldNativeResponseUsage(stats.nativeLatestResponseUsage, observation, attemptSeq, socketGeneration);
      if (latest === stats.nativeLatestResponseUsage) return { outcome: 'present' as const };
      // The usage fold accepted this response as new, so its metrics are folded exactly once too.
      const metrics = timing === undefined
        ? stats.nativeResponseMetrics
        : foldNativeResponseMetrics(stats.nativeResponseMetrics, observation.responseId, timing, observation.usage);
      return {
        outcome: 'write' as const,
        stats: { ...stats, nativeLatestResponseUsage: latest, ...(metrics ? { nativeResponseMetrics: metrics } : {}) }
      };
    }, options);
  }

  /** Read-only fenced request observation for the live native checkpoint; unknown remains unknown. */
  public async readNativeLatestResponseUsage(modelRequestId: string): Promise<NativeLatestResponseUsage | undefined> {
    const request = await this.requireDomain('ModelRequest', requireId(modelRequestId, 'modelRequestId'));
    return parseStreamStats(request.stream_stats_json).nativeLatestResponseUsage;
  }

  /**
   * Optimistic stream-stats merge for native anchors and physical observations. The heartbeat
   * writer mutates the same JSON column mid-stream, so a stale full-column assert is retried
   * from a fresh read (bounded) instead of failing dispatch.
   */
  private async mergeNativeStreamStats(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    merge: (stats: StreamStats) => { outcome: 'write'; stats: StreamStats } | { outcome: 'present' },
    options: { beforeSubmit?: () => void } = {}
  ): Promise<boolean> {
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    const attemptSeq = decimalBigInt(attemptSeqInput, 'attemptSeq');
    const socketGeneration = decimalBigInt(socketGenerationInput, 'socketGeneration');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      options.beforeSubmit?.();
      const request = await this.requireDomain('ModelRequest', modelRequestId);
      options.beforeSubmit?.();
      if (request.status === 'terminal') return false;
      const stats = parseStreamStats(request.stream_stats_json);
      if (stats.attemptSeq !== attemptSeq.toString() || stats.socketGeneration !== socketGeneration.toString()) {
        return false;
      }
      const decision = merge(stats);
      if (decision.outcome === 'present') return true;
      try {
        await this.database.transaction([
          DOMAIN_REPOSITORIES.domain('ModelRequest').assert(modelRequestId, {
            status: request.status,
            // JSON predicates compare encoded bytes, not normalized object key order.
            stream_stats_json: request.stream_stats_json
          }),
          DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
            stream_stats_json: decision.stats,
            updated_at: this.timestamp()
          })
        ], options);
        return true;
      } catch (error) {
        if (!isAssertionFailure(error) || attempt === 2) throw error;
      }
    }
    return false;
  }

  private async recordStreamCheckpoint(
    modelRequestIdInput: string,
    attemptSeqInput: string | bigint,
    socketGenerationInput: string | bigint,
    event: {
      checkpointKind: ModelStreamCheckpointKind;
      envelopeKind: string;
      streamSeq: bigint;
      content: PlainJsonValue;
      usage?: PlainJsonValue;
      timing?: ProviderStreamTiming;
      claudeThinkingBinding?: 'drop_block' | 'strip_thinking';
      contentType?: string;
      relatedContentObjects?: readonly PreparedContentObject[];
    },
    options: { beforeSubmit?: () => void } = {}
  ): Promise<StreamEventResult> {
    options.beforeSubmit?.();
    const modelRequestId = requireId(modelRequestIdInput, 'modelRequestId');
    const attemptSeq = decimalBigInt(attemptSeqInput, 'attemptSeq');
    const socketGeneration = decimalBigInt(socketGenerationInput, 'socketGeneration');
    const completed = event.checkpointKind === 'terminal_summary';
    const checkpointKind = event.checkpointKind;
    const contentType = event.contentType ?? CONTENT_TYPE_CHECKPOINT;
    const metricStartedAt = this.database.performanceMetrics ? performance.now() : undefined;
    let transactionCount = 0;
    const finish = (result: StreamEventResult): StreamEventResult => {
      if (metricStartedAt !== undefined) {
        this.database.recordPerformanceMetric({
          kind: 'provider.stream_event',
          eventKind: checkpointKind === 'native_control' || checkpointKind === 'native_tool_call' ? 'other' : checkpointKind,
          checkpointed: result.checkpointed,
          transactionCount,
          durationMs: performance.now() - metricStartedAt
        });
      }
      return result;
    };
    const checkpointId = stableId(
      'model_stream_checkpoint',
      modelRequestId,
      attemptSeq.toString(),
      socketGeneration.toString(),
      event.streamSeq.toString()
    );
    // Callers normalize/copy the event before entering here; ignored events need no serialization.
    const checkpointBytes = () => canonicalPlainJson({
      kind: event.envelopeKind,
      streamSeq: event.streamSeq.toString(),
      content: event.content,
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
      ...(event.timing !== undefined ? { timing: event.timing } : {})
    });
    const needsActiveCheckpointCap = checkpointKind === 'output_delta' || checkpointKind === 'output_item_done';
    const preflight = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ModelRequest').get(modelRequestId),
      DOMAIN_REPOSITORIES.domain('ModelStreamFence').list({ where: { model_request_id: modelRequestId }, limit: 1 }),
      DOMAIN_REPOSITORIES.domain('ModelStreamCheckpoint').get(checkpointId),
      ...(needsActiveCheckpointCap
        ? [DOMAIN_REPOSITORIES.domain('ModelStreamCheckpoint').list({
            where: { model_request_id: modelRequestId },
            limit: MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT + 1
          })]
        : [])
    ]);
    const request = requireRow(preflight.snapshot[0], `ModelRequest ${modelRequestId}`);
    const stats = parseStreamStats(request.stream_stats_json);
    const existingCheckpoint = preflight.snapshot[2] as DomainRow | null;
    if (existingCheckpoint) {
      assertExactStreamCheckpoint(existingCheckpoint, {
        modelRequestId,
        attemptSeq,
        socketGeneration,
        streamSeq: event.streamSeq,
        checkpointKind,
        contentObjectId: this.contentStore.identity(checkpointBytes(), contentType).id
      });
      return finish({
        accepted: false,
        checkpointed: false,
        terminal: request.status === 'terminal',
        ignoredReason: 'duplicate'
      });
    }
    if (request.status === 'terminal' || rows(preflight.snapshot[1]).length > 0) {
      return finish({ accepted: false, checkpointed: false, terminal: true, ignoredReason: 'terminal' });
    }
    if (stats.attemptSeq !== attemptSeq.toString()) {
      return finish({ accepted: false, checkpointed: false, terminal: false, ignoredReason: 'old-attempt' });
    }
    if (stats.socketGeneration !== socketGeneration.toString()) {
      return finish({
        accepted: false,
        checkpointed: false,
        terminal: false,
        ignoredReason: 'old-socket-generation'
      });
    }
    if (needsActiveCheckpointCap) {
      // Native control/admission facts are essential durable rows outside the droppable display cap.
      const activeCheckpoints = rows(preflight.snapshot[3])
        .filter((row) => row.checkpoint_kind !== 'native_control' && row.checkpoint_kind !== 'native_tool_call');
      if (
        checkpointKind === 'output_delta'
        && activeCheckpoints.filter((row) => row.checkpoint_kind === 'output_delta').length
          >= MODEL_STREAM_OUTPUT_DELTA_CHECKPOINT_LIMIT
      ) {
        return finish({
          accepted: true,
          checkpointed: false,
          terminal: false,
          ignoredReason: 'checkpoint-capacity'
        });
      }
      if (
        checkpointKind === 'output_item_done'
        && activeCheckpoints.length >= MODEL_STREAM_ACTIVE_CHECKPOINT_LIMIT
      ) {
        return finish({
          accepted: true,
          checkpointed: false,
          terminal: false,
          ignoredReason: 'checkpoint-capacity'
        });
      }
    }
    options.beforeSubmit?.();
    const content = await this.contentStore.prepare(this.database, checkpointBytes(), contentType);
    options.beforeSubmit?.();
    const result = await this.database.commitModelStreamEvent({
      modelRequestId,
      checkpointId,
      attemptSeq,
      socketGeneration,
      streamSeq: event.streamSeq,
      checkpointKind,
      terminalFenceId: completed ? stableId('model_stream_fence', modelRequestId) : null,
      contentObject: content.metadata,
      ...(content.insert ? { contentInsert: content.insert } : {}),
      ...(event.relatedContentObjects?.length ? { relatedContentObjects: event.relatedContentObjects } : {}),
      usage: completed ? (event.usage ?? null) : null,
      terminalStats: completed ? terminalStreamStats(stats, event.timing, event.claudeThinkingBinding) : null,
      now: this.timestamp()
    }, options);
    transactionCount = result.commit ? 1 : 0;
    return finish({
      accepted: result.accepted,
      checkpointed: result.checkpointed,
      terminal: result.terminal,
      ...(result.ignoredReason ? { ignoredReason: result.ignoredReason } : {})
    });
  }

  private async openSocketGeneration(
    modelRequestId: string,
    attemptSeq: bigint,
    expectedStats: StreamStats
  ): Promise<StreamIdentity> {
    const result = await this.database.openSocketGeneration({
      modelRequestId,
      attemptSeq,
      expectedStats: {
        attemptSeq: expectedStats.attemptSeq,
        socketGeneration: expectedStats.socketGeneration,
        retryReason: expectedStats.retryReason,
        ...(expectedStats.retryMaxAttempts !== undefined ? { retryMaxAttempts: expectedStats.retryMaxAttempts } : {}),
        ...(expectedStats.retryDelayMs !== undefined ? { retryDelayMs: expectedStats.retryDelayMs } : {}),
        ...(expectedStats.retryNotBeforeAt !== undefined ? { retryNotBeforeAt: expectedStats.retryNotBeforeAt } : {}),
        ...(expectedStats.retryConfiguredDelayMs !== undefined ? { retryConfiguredDelayMs: expectedStats.retryConfiguredDelayMs } : {}),
        ...(expectedStats.retryProviderDelayMs !== undefined ? { retryProviderDelayMs: expectedStats.retryProviderDelayMs } : {}),
        ...(expectedStats.retryForced !== undefined ? { retryForced: expectedStats.retryForced } : {})
      },
      now: this.timestamp()
    });
    if (!result.opened) {
      if (result.reason === 'terminal') {
        throw new Error('Terminal ModelRequest cannot open a socket.');
      }
      if (result.reason === 'turn_not_active') {
        await this.cancelCurrentRequest(modelRequestId, 'turn-not-active');
        throw new Error('ModelRequest parent Turn is not active.');
      }
      throw staleStreamError('ModelRequest identity changed before socket open.');
    }
    return {
      attemptSeq: decimalBigInt(result.attemptSeq, 'attemptSeq'),
      socketGeneration: decimalBigInt(result.socketGeneration, 'socketGeneration'),
      stats: parseStreamStats(result.stats)
    };
  }

  private async createTransientRetry(
    modelRequestId: string,
    failed: StreamIdentity,
    reason: ProviderTransientReason,
    maxRetries: number,
    configuredDelayMs: number,
    providerDelayMs: number,
    failure: ProviderTransientError,
    effectiveMaxRetries: number,
    forceLocalDelay: boolean,
    lastRetryFailure: ProviderRetryFailure
  ): Promise<{ attemptSeq: bigint; delayMs: number; retryNotBeforeAt: number } | null> {
    if (!Number.isSafeInteger(maxRetries) || maxRetries <= 0 || maxRetries > 10) {
      throw new Error('Provider retry policy must allow between 1 and 10 retries.');
    }
    const retryOrdinal = Number(failed.attemptSeq);
    if (retryOrdinal > maxRetries) throw new Error('Provider transient retry budget is exhausted.');
    const nextAttemptSeq = failed.attemptSeq + 1n;
    const attemptId = stableId('model_request_attempt', modelRequestId, nextAttemptSeq.toString());
    const delayMs = Math.max(forceLocalDelay ? 0 : providerDelayMs, configuredDelayMs > 0
      ? configuredDelayMs
      : retryDelayMs(retryOrdinal, this.retryDelaysMs, `${modelRequestId}:${retryOrdinal}`));
    const retryNotBeforeAt = this.epochNow() + delayMs;
    // Same heartbeat-tolerant retry: assertion failures from benign stats metadata writes are
    // retried from a fresh bundle; a genuine concurrent retry (unique/identity race) still loses.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const bundle = await this.readRequestBundle(modelRequestId, failed.attemptSeq);
      const currentStats = parseStreamStats(bundle.request.stream_stats_json);
      if (
        bundle.request.status === 'terminal'
        || bundle.fence
        || bundle.turn.status !== 'active'
        || !sameStats(currentStats, failed.stats)
      ) return null;
      const now = this.timestamp();
      const nextStats: StreamStats = {
        attemptSeq: nextAttemptSeq.toString(),
        socketGeneration: '0',
        retryReason: reason,
        retryMaxAttempts: maxRetries,
        retryDelayMs: delayMs,
        retryConfiguredDelayMs: configuredDelayMs,
        retryProviderDelayMs: forceLocalDelay ? 0 : providerDelayMs,
        retryForced: forceLocalDelay,
        retryNotBeforeAt,
        lastRetryFailure,
        ...(currentStats.failure?.code === 'PROVIDER_MODEL_OUTPUT_INVALID'
          ? { failure: currentStats.failure }
          : (failure as Error & { code?: string }).code === 'PROVIDER_MODEL_OUTPUT_INVALID'
            ? { failure: { ...providerFailureFact(failure), retryMaxAttempts: effectiveMaxRetries } } : {}),
        ...compressionExecutionMetadata(currentStats)
      };
      try {
        await this.database.transaction([
          DOMAIN_REPOSITORIES.domain('Turn').assert(requireId(bundle.turn.id, 'Turn.id'), { status: 'active' }),
          DOMAIN_REPOSITORIES.domain('ModelRequest').assert(modelRequestId, {
            status: 'streaming', stream_stats_json: bundle.request.stream_stats_json
          }),
          DOMAIN_REPOSITORIES.domain('ModelStreamFence').assertNone({ model_request_id: modelRequestId }),
          DOMAIN_REPOSITORIES.domain('Attempt').assert(requireId(bundle.attempt.id, 'Attempt.id'), {
            status: 'running', attempt_seq: failed.attemptSeq
          }),
          DOMAIN_REPOSITORIES.domain('Attempt').update(requireId(bundle.attempt.id, 'Attempt.id'), {
            status: 'transient_failed', updated_at: now, completed_at: now
          }),
          DOMAIN_REPOSITORIES.domain('Attempt').insertWithNextSequence({
            id: attemptId,
            operation_id: requireId(bundle.operation.id, 'Operation.id'),
            status: 'pending',
            created_at: now,
            updated_at: now,
            completed_at: null
          }, { column: 'attempt_seq', scope: { operation_id: requireId(bundle.operation.id, 'Operation.id') } }),
          DOMAIN_REPOSITORIES.domain('Attempt').assert(attemptId, { attempt_seq: nextAttemptSeq }),
          DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
            status: 'retrying', stream_stats_json: nextStats, updated_at: now
          })
        ]);
        return { attemptSeq: nextAttemptSeq, delayMs, retryNotBeforeAt };
      } catch (error) {
        if (!isRecoverableProviderRace(error)) throw error;
        if (!isAssertionFailure(error) || attempt === 2) return null;
      }
    }
    return null;
  }

  private cancelCurrentRequest(
    modelRequestId: string,
    terminalState: string,
    localPartialClosure?: () => Promise<void>
  ): Promise<ModelRequestCancelResult> {
    const existing = this.requestCancellations.get(modelRequestId);
    if (existing) return existing;
    // A concurrent Stop may arrive after the socket unregisters but while its display closure is
    // still writing. It must join that local cancellation rather than seal the fence ahead of it.
    const task = this.cancelCurrentRequestOnce(modelRequestId, terminalState, localPartialClosure);
    this.requestCancellations.set(modelRequestId, task);
    void task.finally(() => {
      if (this.requestCancellations.get(modelRequestId) === task) this.requestCancellations.delete(modelRequestId);
      this.releasePreparedRequestRecipe(modelRequestId);
    }).catch(() => undefined);
    return task;
  }

  private async cancelCurrentRequestOnce(
    modelRequestId: string,
    terminalState: string,
    localPartialClosure?: () => Promise<void>
  ): Promise<ModelRequestCancelResult> {
    const closures = new Set<() => Promise<void>>();
    if (terminalState !== NATIVE_CHAIN_REBASED_TERMINAL_STATE) {
      for (const controller of this.activeSockets.get(modelRequestId) ?? []) {
        const closure = this.cancelledPartialClosures.get(controller);
        if (closure) closures.add(closure);
      }
      if (localPartialClosure) closures.add(localPartialClosure);
    }
    // Stop the transport immediately. The adapter captures its already observed display snapshot
    // synchronously on abort; no ordinary stream callback can write during the bounded closure.
    this.abortActiveSockets(modelRequestId);
    await Promise.all([...closures].map(close => close()));
    const result = await this.database.cancelCurrentModelRequest({
      modelRequestId,
      terminalState,
      now: this.timestamp()
    });
    this.abortActiveSockets(modelRequestId);
    return result;
  }

  private async finishResolvedDispatch(
    modelRequestId: string,
    identity: StreamIdentity,
    options: ProviderDispatchOptions,
    lastObservedStreamSeq: bigint
  ): Promise<ProviderDispatchResult> {
    const request = await this.requireDomain('ModelRequest', modelRequestId);
    const current = parseStreamStats(request.stream_stats_json);
    const terminalState = typeof request.terminal_state === 'string' ? request.terminal_state : undefined;
    const sameIdentity = sameStats(current, identity.stats);
    const terminalIdentity = sameIdentity
      ? identity
      : {
          attemptSeq: decimalBigInt(current.attemptSeq, 'stream_stats.attemptSeq'),
          socketGeneration: decimalBigInt(current.socketGeneration, 'stream_stats.socketGeneration')
        };
    const terminalStreamSeq = sameIdentity ? lastObservedStreamSeq + 1n : 1n;
    if (terminalState && isCancellationTerminalState(terminalState)) {
      this.emitTransientTerminal(options, terminalIdentity, 'cancelled', terminalStreamSeq, terminalState);
      throw abortError();
    }
    if (terminalState && isProviderFailureTerminalState(terminalState)) {
      this.emitTransientTerminal(options, terminalIdentity, 'failed', terminalStreamSeq, terminalState);
    }
    return dispatchResult(modelRequestId, identity, {
      superseded: !sameIdentity,
      terminalState
    });
  }

  private finishCancelledDispatch(
    modelRequestId: string,
    identity: StreamIdentity,
    result: ModelRequestCancelResult,
    options: ProviderDispatchOptions,
    lastObservedStreamSeq: bigint
  ): ProviderDispatchResult {
    const sameIdentity = result.attemptSeq === identity.attemptSeq.toString()
      && result.socketGeneration === identity.socketGeneration.toString();
    const terminalIdentity = {
      attemptSeq: decimalBigInt(result.attemptSeq, 'cancel result attemptSeq'),
      socketGeneration: decimalBigInt(result.socketGeneration, 'cancel result socketGeneration')
    };
    const terminalStreamSeq = sameIdentity ? lastObservedStreamSeq + 1n : 1n;
    if (result.terminalState && isCancellationTerminalState(result.terminalState)) {
      this.emitTransientTerminal(
        options,
        terminalIdentity,
        'cancelled',
        terminalStreamSeq,
        result.terminalState
      );
      throw abortError();
    }
    if (result.terminalState && isProviderFailureTerminalState(result.terminalState)) {
      this.emitTransientTerminal(options, terminalIdentity, 'failed', terminalStreamSeq, result.terminalState);
    }
    return dispatchResult(modelRequestId, identity, {
      superseded: result.attemptSeq !== identity.attemptSeq.toString()
        || result.socketGeneration !== identity.socketGeneration.toString(),
      ...(result.terminalState ? { terminalState: result.terminalState } : {})
    });
  }

  private emitTransientTerminal(
    options: ProviderDispatchOptions,
    identity: Pick<StreamIdentity, 'attemptSeq' | 'socketGeneration'>,
    kind: ProviderTransientTerminalEventKind,
    streamSeq: bigint,
    terminalState: string,
    detail: {
      retrying?: boolean;
      discardOutput?: boolean;
      retryAttempt?: number;
      retryMaxAttempts?: number;
      retryDelayMs?: number;
      retryNotBeforeAt?: number;
    } = {}
  ): void {
    if (!options.onTransientTerminal) return;
    try {
      options.onTransientTerminal({
        attemptSeq: identity.attemptSeq.toString(),
        socketGeneration: identity.socketGeneration.toString(),
        event: {
          kind,
          streamSeq: (streamSeq > 0n ? streamSeq : 1n).toString(),
          content: {
            terminalState,
            ...(detail.retrying ? { retrying: true } : {}),
            ...(detail.discardOutput ? { discardOutput: true } : {}),
            ...(detail.retryAttempt !== undefined ? { retryAttempt: detail.retryAttempt } : {}),
            ...(detail.retryMaxAttempts !== undefined ? { retryMaxAttempts: detail.retryMaxAttempts } : {}),
            ...(detail.retryDelayMs !== undefined ? { retryDelayMs: detail.retryDelayMs } : {}),
            ...(detail.retryNotBeforeAt !== undefined ? { retryNotBeforeAt: detail.retryNotBeforeAt } : {})
          }
        }
      });
    } catch {
      // The transient overlay is observational; durable ModelRequest state remains authoritative.
    }
  }

  private registerActiveSocket(modelRequestId: string, controller: AbortController): () => void {
    const active = this.activeSockets.get(modelRequestId) ?? new Set<AbortController>();
    active.add(controller);
    this.activeSockets.set(modelRequestId, active);
    // Closes the window where global handoff starts after dispatch() passed its admission check but
    // before the socket registered itself in activeSockets.
    if (this.handoff && !controller.signal.aborted) controller.abort(this.handoff);
    return () => {
      active.delete(controller);
      if (active.size === 0) this.activeSockets.delete(modelRequestId);
    };
  }

  private abortActiveSockets(modelRequestId: string, reason?: unknown): void {
    for (const controller of this.activeSockets.get(modelRequestId) ?? []) {
      if (!controller.signal.aborted) controller.abort(reason);
    }
  }

  private async failRequest(modelRequestId: string, identity: StreamIdentity, error: unknown, retryLimit?: number): Promise<boolean> {
    const effectiveLimit = retryLimit ?? identity.stats.failure?.retryMaxAttempts;
    return this.terminalizeRequest(modelRequestId, identity, {
      attemptStatus: 'failed',
      operationStatus: 'failed',
      terminalState: providerFailureTerminalState(error),
      failure: { ...providerFailureFact(error),
        ...(effectiveLimit === undefined ? {} : { retryMaxAttempts: effectiveLimit }) }
    });
  }

  /** The rebase closes tools locally; this fact lets the Turn keep a budget across new requests/Hosts. */
  private async recordNativeRebaseFailure(
    modelRequestId: string, identity: StreamIdentity, error: ProviderTransientError, lastRetryFailure: ProviderRetryFailure,
    configuredDelayMs: number, priorFailures: number, configuredMaxRetries: number, forceLocalDelay: boolean
  ): Promise<void> {
    const ordinal = Number(identity.attemptSeq) + priorFailures;
    const providerDelayMs = forceLocalDelay ? 0 : error.retryOptions.retryAfterMs ?? 0;
    const delayMs = Math.max(providerDelayMs, configuredDelayMs > 0 ? configuredDelayMs
      : retryDelayMs(ordinal, this.retryDelaysMs, `${modelRequestId}:${ordinal}`));
    const retryNotBeforeAt = this.epochNow() + delayMs;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const bundle = await this.readRequestBundle(modelRequestId, identity.attemptSeq);
      const stats = parseStreamStats(bundle.request.stream_stats_json);
      if (bundle.request.status === 'terminal' || bundle.fence || !sameStats(stats, identity.stats)) return;
      try {
        await this.database.transaction([
          DOMAIN_REPOSITORIES.domain('Turn').assert(requireId(bundle.turn.id, 'Turn.id'), { status: 'active' }),
          DOMAIN_REPOSITORIES.domain('ModelRequest').assert(modelRequestId, {
            status: bundle.request.status, stream_stats_json: bundle.request.stream_stats_json
          }),
          DOMAIN_REPOSITORIES.domain('ModelStreamFence').assertNone({ model_request_id: modelRequestId }),
          DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
            stream_stats_json: { ...stats, lastRetryFailure, failure: {
              ...providerFailureFact(error),
              ...(stats.failure?.code === 'PROVIDER_MODEL_OUTPUT_INVALID'
                || (error as Error & { code?: string }).code === 'PROVIDER_MODEL_OUTPUT_INVALID'
                ? { code: 'PROVIDER_MODEL_OUTPUT_INVALID',
                    retryMaxAttempts: Math.min(configuredMaxRetries, Math.max(0, 2 - priorFailures)) } : {})
            }, retryDelayMs: delayMs,
              retryConfiguredDelayMs: configuredDelayMs, retryProviderDelayMs: providerDelayMs,
              retryForced: forceLocalDelay, retryNotBeforeAt }, updated_at: this.timestamp()
          })
        ]);
        return;
      } catch (failure) {
        if (!isAssertionFailure(failure) || attempt === 2) throw failure;
      }
    }
  }

  private async terminalizeRequest(
    modelRequestId: string,
    identity: StreamIdentity,
    terminal: { attemptStatus: string; operationStatus: string; terminalState: string; failure?: ProviderRequestFailureFact }
  ): Promise<boolean> {
    // The full stream_stats assert doubles as the identity fence, but the activity heartbeat also
    // writes that column. A benign metadata write must not strand the request non-terminal:
    // identity is re-validated on every attempt and the bounded retry absorbs the metadata race.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const bundle = await this.readRequestBundle(modelRequestId, identity.attemptSeq);
      if (bundle.request.status === 'terminal' || bundle.fence) return false;
      const currentStats = parseStreamStats(bundle.request.stream_stats_json);
      if (!sameStats(currentStats, identity.stats)) return false;
      const now = this.timestamp();
      try {
        await this.database.transaction([
          DOMAIN_REPOSITORIES.domain('ModelRequest').assert(modelRequestId, {
            status: bundle.request.status, stream_stats_json: bundle.request.stream_stats_json
          }),
          DOMAIN_REPOSITORIES.domain('ModelStreamFence').assertNone({ model_request_id: modelRequestId }),
          DOMAIN_REPOSITORIES.domain('Attempt').assert(requireId(bundle.attempt.id, 'Attempt.id'), {
            operation_id: bundle.operation.id, attempt_seq: identity.attemptSeq
          }),
          DOMAIN_REPOSITORIES.domain('Attempt').update(requireId(bundle.attempt.id, 'Attempt.id'), {
            status: terminal.attemptStatus, updated_at: now, completed_at: now
          }),
          DOMAIN_REPOSITORIES.domain('Operation').update(requireId(bundle.operation.id, 'Operation.id'), {
            status: terminal.operationStatus, updated_at: now
          }),
          DOMAIN_REPOSITORIES.domain('ModelRequest').update(modelRequestId, {
            status: 'terminal', terminal_state: terminal.terminalState, updated_at: now,
            ...(terminal.failure ? { stream_stats_json: {
              ...currentStats, failure: terminal.failure, completedAt: this.epochNow()
            } } : {})
          })
        ]);
        return true;
      } catch (error) {
        if (!isAssertionFailure(error) || attempt === 2) throw error;
      }
    }
    return false;
  }

  private async readRequestBundle(
    modelRequestId: string,
    attemptSeq: bigint,
    knownTurnId?: string
  ): Promise<RequestBundle> {
    const operationId = stableId('model_request_operation', modelRequestId);
    const attemptId = stableId('model_request_attempt', modelRequestId, attemptSeq.toString());
    const queries: Parameters<RuntimeDatabase['snapshot']>[0] = [
      DOMAIN_REPOSITORIES.domain('ModelRequest').get(modelRequestId),
      DOMAIN_REPOSITORIES.domain('Operation').get(operationId),
      DOMAIN_REPOSITORIES.domain('Attempt').get(attemptId),
      DOMAIN_REPOSITORIES.domain('ModelStreamFence').list({ where: { model_request_id: modelRequestId }, limit: 1 }),
      ...(knownTurnId ? [DOMAIN_REPOSITORIES.domain('Turn').get(knownTurnId)] : [])
    ];
    const snapshot = await this.database.snapshot(queries);
    const request = requireRow(snapshot.snapshot[0], `ModelRequest ${modelRequestId}`);
    const turnId = requireId(request.turn_id, 'ModelRequest.turn_id');
    const turn = knownTurnId && knownTurnId === turnId
      ? requireRow(snapshot.snapshot[4], `Turn for ${modelRequestId}`)
      : await this.requireDomain('Turn', turnId);
    return {
      request,
      operation: requireRow(snapshot.snapshot[1], `Operation for ${modelRequestId}`),
      attempt: requireRow(snapshot.snapshot[2], `Attempt ${attemptSeq} for ${modelRequestId}`),
      fence: rows(snapshot.snapshot[3])[0] ?? null,
      turn
    };
  }

  private async readFrozenAuthority(authoritySnapshotId: string, turnId: string, settingsSnapshotContentObjectId?: string): Promise<FrozenAuthority> {
    const frozen = await readRequestTurnAuthority(
      this.database,
      this.contentStore,
      authoritySnapshotId,
      turnId,
      settingsSnapshotContentObjectId
    );
    const model = frozenModelIdentity(frozen.document);
    const context = frozenContextProfile(frozen.document);
    const compression = frozenCompressionPolicy(frozen.document);
    const retryPolicy = frozenProviderRetryPolicy(frozen.document);
    return {
      ...model,
      document: frozen.document,
      contextWindowTokens: context.contextWindowTokens,
      compressionThresholdTokens: context.compressionThresholdTokens,
      retryPolicy,
      ...(compression ? {
        compressionProviderId: compression.provider.providerConfigId,
        compressionModelId: compression.provider.modelId,
        compressionRetryPolicy: compression.provider.retryPolicy
      } : {})
    };
  }

  private assertRequestPreflight(
    request: DomainRow,
    fullRequest: FullProviderRequest,
    adapter: FullRequestProviderAdapter,
    preparedBreakdown?: ProjectedRequestTokenBreakdown
  ): void {
    const compression = isCompressionRecipe(fullRequest.recipe)
      ? frozenCompressionPolicy(fullRequest.authoritySnapshot)
      : undefined;
    // Model-independent estimates are compression-planning input, never ordinary Provider-send
    // authority. A real ordinary context limit is reported by the Provider itself.
    if (!compression) return;
    const contextWindowTokens = compression.provider.contextWindowTokens;
    const maxOutputTokens = compression.provider.maxOutputTokens;
    const persistedEstimate = requireNonNegativeSafeNumber(
      request.estimated_context_tokens,
      'ModelRequest.estimated_context_tokens'
    );
    const breakdown = preparedBreakdown ?? adapter.estimateFullRequestInput?.(fullRequest)
      ?? fallbackRequestBreakdown(persistedEstimate);
    const result = preflightCompressionRequest({
      contextWindowTokens,
      maxOutputTokens,
      compressionThresholdTokens: contextWindowTokens,
      breakdown
    });
    if (result.status === 'ready') return;
    throw new ModelRequestPreflightError(
      result.code,
      `${result.code}: ${result.message} (estimated=${result.estimatedTokens}, limit=${result.limitTokens})`,
      result.estimatedTokens,
      result.limitTokens
    );
  }

  private async materializeRequestAddenda(
    recipe: PlainJsonValue,
    expectedTurnId: string,
    preloadedInputs?: PreparedCurrentTurnInputFacts,
    knownConversationId?: string
  ): Promise<Pick<FullProviderRequest, 'requestAddenda'>> {
    if (!isRecord(recipe) || recipe.kind !== 'reliable-agent-turn') return {};
    const references = recipeCurrentTurnInputs(recipe);
    const canReusePreloaded = preloadedInputs !== undefined
      && preloadedInputs.turnId === expectedTurnId
      && preloadedInputs.orderedMessageIds.length === references.length
      && references.every((currentRef, index) => {
        const messageId = requireId(currentRef.messageId, 'ModelRequest current Turn input.messageId');
        const messageRevisionId = requireId(currentRef.messageRevisionId, 'ModelRequest current Turn input.messageRevisionId');
        const contentObjectId = requireId(currentRef.contentObjectId, 'ModelRequest current Turn input.contentObjectId');
        const cached = preloadedInputs.inputsByRevisionId.get(messageRevisionId);
        return preloadedInputs.orderedMessageIds[index] === messageId
          && cached !== undefined
          && cached.messageId === messageId
          && cached.contentObjectId === contentObjectId;
      });
    const currentTurnInputs: NonNullable<FullProviderRequest['requestAddenda']>['currentTurnInputs'] = [];
    if (canReusePreloaded) {
      for (const currentRef of references) {
        const messageRevisionId = requireId(currentRef.messageRevisionId, 'ModelRequest current Turn input.messageRevisionId');
        const cached = preloadedInputs!.inputsByRevisionId.get(messageRevisionId)!;
        currentTurnInputs.push({
          messageId: cached.messageId,
          messageRevisionId: cached.messageRevisionId,
          contentObjectId: cached.contentObjectId,
          reinject: currentRef.reinject === true,
          contentType: cached.contentType,
          content: cached.content
        });
      }
    } else {
      const ordered = recipe.currentTurnInputs !== undefined || references.length
        ? await readOrderedTurnInputMessages(this.database, expectedTurnId, knownConversationId) : [];
      if (ordered.length !== references.length) {
        throw new Error('Frozen current Turn inputs do not cover the complete ordered input set.');
      }
      if (references.length > 0) {
        const normalizedRefs = references.map((currentRef) => ({
          messageId: requireId(currentRef.messageId, 'ModelRequest current Turn input.messageId'),
          messageRevisionId: requireId(currentRef.messageRevisionId, 'ModelRequest current Turn input.messageRevisionId'),
          contentObjectId: requireId(currentRef.contentObjectId, 'ModelRequest current Turn input.contentObjectId'),
          reinject: currentRef.reinject === true
        }));
        const snapshot = await this.database.snapshot(normalizedRefs.flatMap((ref) => [
          DOMAIN_REPOSITORIES.domain('MessageRevision').get(ref.messageRevisionId),
          DOMAIN_REPOSITORIES.domain('ContentObject').get(ref.contentObjectId)
        ]));
        const metadataList: ContentObjectMetadata[] = [];
        for (let index = 0; index < normalizedRefs.length; index += 1) {
          const ref = normalizedRefs[index]!;
          const revision = snapshot.snapshot[index * 2];
          const metadata = requireRow(snapshot.snapshot[index * 2 + 1], `ContentObject ${ref.contentObjectId}`);
          if (Array.isArray(revision) || (revision && (revision.message_id !== ref.messageId
            || revision.content_object_id !== ref.contentObjectId || revision.role !== 'user'))) {
            throw new Error('Frozen current Turn input reference conflicts with durable Message facts.');
          }
          const targetMessageId = requireId(ordered[index].link.message_id, 'Input MessageTurnLink.message_id');
          if (!revision || targetMessageId !== ref.messageId) {
            await this.assertCopiedCurrentTurnInput(targetMessageId, ref.messageRevisionId, ref.contentObjectId);
          }
          metadataList.push(asContentObjectMetadata(metadata));
        }
        const readBuffers = await this.messageContents.readMany(metadataList);
        for (let index = 0; index < normalizedRefs.length; index += 1) {
          const ref = normalizedRefs[index]!;
          const metadata = metadataList[index]!;
          currentTurnInputs.push({
            messageId: ref.messageId,
            messageRevisionId: ref.messageRevisionId,
            contentObjectId: ref.contentObjectId,
            reinject: ref.reinject,
            contentType: logicalMessageContentType(requireText(metadata.content_type, 'Current Turn input ContentObject.content_type')),
            content: decodeUtf8Exact(readBuffers[index]!, `Current Turn input ${ref.messageRevisionId}`)
          });
        }
      }
    }
    const turnReminder = projectTurnReminder(recipe);
    if (!currentTurnInputs.length && !turnReminder) return {};
    return { requestAddenda: {
      ...(currentTurnInputs.length ? { currentTurnInputs } : {}),
      ...(turnReminder ? { turnReminder } : {})
    } };
  }

  /** Copied recipes keep original ids. Check the exact ordered target input against the original
   * immutable segment and revision ordinal, not another same-content input in the copied Turn. */
  private async assertCopiedCurrentTurnInput(targetMessageId: string, originalRevisionId: string, contentObjectId: string): Promise<void> {
    const originals = rows((await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ContextSegmentSource').list({
        where: { source_kind: 'message_revision', source_id: originalRevisionId }, limit: 2
      })
    ])).snapshot[0]);
    if (originals.length !== 1) {
      throw new Error('Frozen current Turn input has no unique copied Message provenance.');
    }
    const original = originals[0];
    const source = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('MessageRevision').list({ where: {
        message_id: targetMessageId, revision_seq: original.source_revision
      }, limit: 2 }),
      DOMAIN_REPOSITORIES.domain('ContextSegment').get(requireId(original.segment_id, 'Frozen input ContextSegmentSource.segment_id'))
    ]);
    const copies = rows(source.snapshot[0]);
    const segment = requireRow(source.snapshot[1], 'Frozen input ContextSegment');
    if (copies.length !== 1 || copies[0].role !== 'user' || copies[0].content_object_id !== contentObjectId
      || segment.segment_kind !== 'message' || segment.content_object_id !== contentObjectId) {
      throw new Error('Frozen current Turn input conflicts with its copied revision or immutable segment.');
    }
    const copiedSources = rows((await this.database.snapshot([DOMAIN_REPOSITORIES.domain('ContextSegmentSource').list({
      where: { source_kind: 'message_revision', source_id: requireId(copies[0].id, 'Copied input MessageRevision.id'),
        source_revision: original.source_revision }, limit: 2
    })])).snapshot[0]);
    if (copiedSources.length !== 1 || copiedSources[0].segment_id !== original.segment_id) {
      throw new Error('Frozen current Turn input does not share its copied revision provenance.');
    }
  }

  /**
   * 之前每次请求发过、之后仍要原样放回的内容（见 FullProviderRequest.requestAddenda.turnReminderHistory）。
   * 当前窗口的真实模型输出片段已关联所属 ModelRequest，再从它冻结的 recipe 重新生成：提醒用同一个
   * projectTurnReminder，重新注入的输入读 recipe 冻结的那条输入与附件目录增量。重试共用一个 ModelRequest，恢复与重启只读
   * 持久事实，fork 复制的请求共用同一个 recipe 对象，压缩掉的片段不在 Context 里；没有模型输出进入 Context 的请求不会被找到。
   *
   * 重新注入的输入在一个窗口里只放回第一次：那次请求的尾巴带着它，之后的请求看到窗口里已有它（本方法同样的判断），
   * 尾巴不再重发。这个判断只看本窗口里排在前面的片段，也就是之后那些请求各自的窗口，所以每次得到同样的结果。
   */
  public async materializeTurnReminderHistory(
    authority: PlainJsonValue,
    recipe: PlainJsonValue,
    segments: readonly ContextSegmentMetadata[]
  ): Promise<TurnReminderHistoryEntry[] | undefined> {
    if (!reminderHistoryForRequest(recipe)) return undefined;
    const replayClaude = isRecord(recipe) && recipe.kind === 'reliable-agent-turn'
      ? claudeTurnScopedRemindersEnabled(authority)
      : claudeTurnScopedCompaction(authority, recipe);
    let sources = segments.filter((segment) => typeof segment.sourceRecipeObjectId === 'string');
    if (sources.length === 0) return undefined;
    sources = await this.filterHistoricalReminderSources(sources);
    if (sources.length === 0) return undefined;
    // 本次用到的结果放在局部表里：缓存有界，边读边淘汰不能让某一条提醒悄悄消失。
    const facts = new Map<string, HistoricalRequestFacts | null>();
    const missing: string[] = [];
    for (const id of new Set(sources.map((segment) => segment.sourceRecipeObjectId as string))) {
      const cached = this.historicalTurnReminders.get(id);
      if (cached === undefined) missing.push(id);
      else facts.set(id, cached);
    }
    for (let offset = 0; offset < missing.length; offset += HISTORICAL_REMINDER_READ_BATCH) {
      const ids = missing.slice(offset, offset + HISTORICAL_REMINDER_READ_BATCH);
      const snapshot = await this.database.snapshot(ids.map((id) => DOMAIN_REPOSITORIES.domain('ContentObject').get(id)));
      const metadata = snapshot.snapshot.map((row, index) =>
        asContentObjectMetadata(requireRow(row, `ModelRequest recipe ContentObject ${ids[index]}`)));
      // Metadata batches are cheap; body batches must follow actual byte sizes. readMany briefly
      // owns verified originals and returned copies, so never collect 200 fat recipes at once.
      for (const range of historicalReminderBodyRanges(metadata)) {
        await this.materializeHistoricalReminderBodyBatch(
          ids.slice(range.start, range.end), metadata.slice(range.start, range.end), facts
        );
        // The helper has returned and dropped its body array before we yield or start another read.
        await yieldToEventLoop();
      }
    }
    const placedInputs = new Set<string>();
    const placedRecipes = new Set<string>();
    const lastRecipeSegment = new Map<string, string>();
    const lastInputSegment = new Map<string, string>();
    const planned: Array<{
      segmentId: string;
      recipeId: string;
      delivery: TurnReminderDeliveryMode;
      reminder?: string;
      reminderIdentitySplit?: TurnReminderIdentitySplit;
      inputs: HistoricalRequestFacts['reinjectedInputs'];
    }> = [];
    for (const segment of sources) {
      const recipeId = segment.sourceRecipeObjectId as string;
      const historical = facts.get(recipeId);
      if (!historical || (historical.delivery !== USER_HISTORY_REMINDER_DELIVERY && !replayClaude)) continue;
      // A prefix cut can move a shared snapshot/input to a later producer. Charge its last
      // eligible output so every continuous retained suffix pays exactly once.
      lastRecipeSegment.set(recipeId, segment.segmentId);
      for (const input of historical.reinjectedInputs) lastInputSegment.set(input.messageRevisionId, segment.segmentId);
      if (placedRecipes.has(recipeId)) continue;
      placedRecipes.add(recipeId);
      const inputs = historical.reinjectedInputs.filter(input => !placedInputs.has(input.messageRevisionId));
      for (const input of inputs) placedInputs.add(input.messageRevisionId);
      if (historical.reminder === undefined && inputs.length === 0) continue;
      planned.push({
        segmentId: segment.segmentId,
        recipeId,
        delivery: historical.delivery,
        ...(historical.reminder !== undefined ? { reminder: historical.reminder } : {}),
        ...(historical.reminderIdentitySplit ? { reminderIdentitySplit: historical.reminderIdentitySplit } : {}),
        inputs
      });
    }
    if (planned.length === 0) return undefined;
    const inputObjectIds = [...new Set(planned.flatMap(entry => entry.inputs.map(input => input.contentObjectId)))];
    const inputs = new Map<string, { contentType: string; content: string }>();
    if (inputObjectIds.length > 0) {
      const snapshot = await this.database.snapshot(inputObjectIds.map((id) => DOMAIN_REPOSITORIES.domain('ContentObject').get(id)));
      const metadata = snapshot.snapshot.map((row, index) =>
        requireRow(row, `Reinjected current Turn input ContentObject ${inputObjectIds[index]}`));
      const bytes = await this.messageContents.readMany(metadata.map(asContentObjectMetadata));
      inputObjectIds.forEach((id, index) => inputs.set(id, {
        contentType: logicalMessageContentType(requireText(metadata[index].content_type, 'Reinjected current Turn input ContentObject.content_type')),
        content: decodeUtf8Exact(bytes[index], `Reinjected current Turn input ${id}`)
      }));
    }
    return planned.map((entry) => {
      return {
        segmentId: entry.segmentId,
        budgetSegmentId: lastRecipeSegment.get(entry.recipeId),
        delivery: entry.delivery,
        ...(entry.reminder !== undefined ? { content: entry.reminder } : {}),
        ...(entry.reminderIdentitySplit ? { identitySplit: { ...entry.reminderIdentitySplit } } : {}),
        ...(entry.inputs.length ? { reinjectedInputs: entry.inputs.map(reference => {
          const input = inputs.get(reference.contentObjectId)!;
          return { messageRevisionId: reference.messageRevisionId,
            budgetSegmentId: lastInputSegment.get(reference.messageRevisionId), ...input,
            ...(reference.currentTurnAttachmentText !== undefined ? { currentTurnAttachmentState: {
              role: 'user' as const, parts: [{ text: reference.currentTurnAttachmentText }]
            } } : {}) };
        }) } : {})
      };
    });
  }

  /** Published producers freeze delivery from this exact authority; unknown legacy facts keep recipe replay. */
  private async filterHistoricalReminderSources(
    sources: ContextSegmentMetadata[]
  ): Promise<ContextSegmentMetadata[]> {
    const decisions = new Map<string, boolean>();
    const missing = new Map<string, ContextReminderAuthoritySource>();
    for (const source of sources) {
      if (!source.sourceReminderAuthority) continue;
      const key = historicalReminderAuthorityKey(source.sourceReminderAuthority);
      if (decisions.has(key) || missing.has(key)) continue;
      const cached = this.historicalReminderEligibility.get(key);
      if (cached === undefined) missing.set(key, source.sourceReminderAuthority);
      else decisions.set(key, cached);
    }
    // Many requests share one frozen Turn authority. Resolve distinct CAS objects in PK batches,
    // never scan all ModelRequests or read one authority body per selected message.
    const contentIds = [...new Set([...missing.values()].map(source => source.contentObjectId))];
    const byContent = new Map<string, boolean>();
    for (let offset = 0; offset < contentIds.length; offset += HISTORICAL_REMINDER_READ_BATCH) {
      const ids = contentIds.slice(offset, offset + HISTORICAL_REMINDER_READ_BATCH);
      const snapshot = await this.database.snapshot(ids.map(id => DOMAIN_REPOSITORIES.domain('ContentObject').get(id)));
      const metadata: ContentObjectMetadata[] = [];
      snapshot.snapshot.forEach((row, index) => {
        // Missing/ambiguous metadata cannot prove a negative. Preserve the existing recipe path.
        if (!row || Array.isArray(row) || row.id !== ids[index]
          || typeof row.byte_length !== 'bigint' || row.byte_length < 0n) return;
        metadata.push(asContentObjectMetadata(row));
      });
      for (const range of historicalReminderBodyRanges(metadata)) {
        await this.readHistoricalReminderAuthorityBatch(metadata.slice(range.start, range.end), byContent);
        await yieldToEventLoop();
      }
    }
    for (const [key, source] of missing) {
      const skip = byContent.get(source.contentObjectId);
      if (skip === undefined) continue;
      decisions.set(key, skip);
      this.historicalReminderEligibility.set(key, skip);
    }
    return sources.filter(source => !source.sourceReminderAuthority
      || decisions.get(historicalReminderAuthorityKey(source.sourceReminderAuthority)) !== true);
  }

  private async readHistoricalReminderAuthorityBatch(
    metadata: readonly ContentObjectMetadata[],
    decisions: Map<string, boolean>
  ): Promise<void> {
    // Optional immutable-data failure means unknown; mandatory root/ownership/cancellation fences still throw.
    const bodies = await this.contentStore.readOptionalMany(metadata);
    for (const row of metadata) {
      const body = bodies.shift();
      if (!body) continue;
      decisions.set(row.id, historicalReminderAuthorityCanSkip(body));
    }
  }

  private async materializeHistoricalReminderBodyBatch(
    ids: readonly string[],
    metadata: readonly ContentObjectMetadata[],
    facts: Map<string, HistoricalRequestFacts | null>
  ): Promise<void> {
    const bodies = await this.contentStore.readMany(metadata);
    for (const id of ids) {
      // Drop each consumed buffer from the batch immediately; cached facts retain scalar text only.
      // Batches contain at most 32 objects, so shifting this small private array stays bounded.
      const body = bodies.shift();
      if (!body) throw new Error(`Historical reminder batch lost ModelRequest recipe ${id}.`);
      const historical = parseHistoricalRequestFacts(body, id);
      facts.set(id, historical);
      this.historicalTurnReminders.set(id, historical);
    }
  }

  private async replayCreation(
    request: DomainRow,
    modelRequestId: string,
    projectionId: string,
    operationId: string,
    attemptId: string,
    expected: CreationIdentity
  ): Promise<ModelRequestCreationResult> {
    const snapshot = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ModelContextProjection').get(projectionId),
      DOMAIN_REPOSITORIES.domain('Operation').get(operationId),
      DOMAIN_REPOSITORIES.domain('Attempt').get(attemptId)
    ]);
    const projection = requireRow(snapshot.snapshot[0], `ModelContextProjection ${projectionId}`);
    const operation = requireRow(snapshot.snapshot[1], `Operation ${operationId}`);
    const attempt = requireRow(snapshot.snapshot[2], `Attempt ${attemptId}`);
    const matches = request.turn_id === expected.turnId
      && request.authority_snapshot_id === expected.authoritySnapshotId
      && request.provider_id === expected.providerId
      && request.model_id === expected.modelId
      && request.context_window_tokens === BigInt(expected.contextWindowTokens)
      && request.compression_threshold_tokens === BigInt(expected.compressionThresholdTokens)
      && request.estimated_context_tokens === BigInt(expected.estimatedContextTokens)
      && (request.settings_snapshot_object_id ?? null) === expected.settingsSnapshotContentObjectId
      && request.recipe_object_id === expected.recipeObjectId
      && projection.owner_kind === 'model_request'
      && projection.owner_id === modelRequestId
      && projection.root_id === expected.contextRootId
      && operation.owner_kind === 'model_request'
      && operation.owner_id === modelRequestId
      && attempt.operation_id === operationId
      && attempt.attempt_seq === 1n;
    if (!matches) {
      throw providerConflict(`ModelRequest idempotency key conflicts with committed immutable request ${modelRequestId}.`);
    }
    return {
      modelRequestId,
      projectionId,
      operationId,
      attemptId,
      requestSeq: requireBigInt(request.request_seq, 'ModelRequest.request_seq').toString(),
      deduplicated: true,
      modelRequest: request
    };
  }

  /** Admission is needed only for calls carried by this already materialized provider window. */
  private async listNativeAdmittedProviderCallIds(
    conversationId: string,
    segments: readonly ContextSegmentMetadata[]
  ): Promise<readonly string[]> {
    const segmentIds = segments.filter((segment) => segment.segmentKind === 'tool_pair')
      .map((segment) => segment.segmentId);
    if (segmentIds.length === 0) return [];
    return (await this.database.nativeAdmittedProviderCallIds(conversationId, segmentIds)).snapshot;
  }

  private async requireDomain(domain: string, id: string): Promise<DomainRow> {
    const row = await this.getOptional(domain, id);
    if (!row) throw new Error(`${domain} ${id} does not exist.`);
    return row;
  }

  private async getOptional(domain: string, id: string): Promise<DomainRow | null> {
    const snapshot = await this.database.snapshot([DOMAIN_REPOSITORIES.domain(domain).get(id)]);
    return (snapshot.snapshot[0] as DomainRow | null) ?? null;
  }

  private timestamp(): string {
    return requireText(this.now(), 'clock result');
  }
}

interface SemanticProgressWaiter {
  promise: Promise<{ kind: 'semantic_timed_out'; error: ProviderTransientError }>;
  observeProgress(): void;
  suspend(): void;
  resume(): void;
  dispose(): void;
}

function createSemanticProgressWaiter(timeouts: { firstSemanticMs: number; semanticIdleMs: number }): SemanticProgressWaiter {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sawProgress = false;
  let settled = false;
  // A proven native input-wait (response boundary with outstanding required input) is not a stall:
  // the server deliberately waits for our tool results/steering, possibly longer than any idle
  // deadline (manual approvals included). The total dispatch timeout remains the outer bound.
  let suspended = false;
  let resolveTimeout!: (outcome: { kind: 'semantic_timed_out'; error: ProviderTransientError }) => void;
  const promise = new Promise<{ kind: 'semantic_timed_out'; error: ProviderTransientError }>((resolve) => {
    resolveTimeout = resolve;
  });
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const arm = (timeoutMs: number) => {
    clear();
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const reason: ProviderTransientReason = sawProgress ? 'stream_stalled' : 'first_semantic_timeout';
      resolveTimeout({
        kind: 'semantic_timed_out',
        error: new ProviderTransientError(
          reason,
          sawProgress
            ? `Provider stream made no semantic progress for ${timeoutMs}ms.`
            : `Provider produced no semantic event within ${timeoutMs}ms.`,
          // An idle timeout necessarily follows semantic output. Replace that incomplete Attempt
          // wholesale; first-semantic timeout has no output and does not need this exception.
          sawProgress
        )
      });
    }, timeoutMs);
  };
  arm(timeouts.firstSemanticMs);
  return {
    promise,
    observeProgress() {
      if (settled || suspended) return;
      sawProgress = true;
      // Re-arm immediately when the Provider event is observed. The durable checkpoint Promise may
      // itself block behind SQLite/CAS work; clearing the old timer until that Promise settles leaves
      // this dispatch with no semantic watchdog and lets one stuck event survive to the 20-minute
      // adapter deadline.
      arm(timeouts.semanticIdleMs);
    },
    suspend() {
      if (settled) return;
      suspended = true;
      clear();
    },
    resume() {
      if (settled || !suspended) return;
      suspended = false;
      // The next response proves liveness by itself; grant a fresh semantic window from here.
      arm(sawProgress ? timeouts.semanticIdleMs : timeouts.firstSemanticMs);
    },
    dispose() {
      settled = true;
      clear();
    }
  };
}

function createCompressionProgressWaiter(timeoutMs: number): {
  promise: Promise<{ kind: 'semantic_timed_out'; error: ProviderTransientError }>;
  observeProgress(): void;
  dispose(): void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let resolveTimeout!: (outcome: { kind: 'semantic_timed_out'; error: ProviderTransientError }) => void;
  const promise = new Promise<{ kind: 'semantic_timed_out'; error: ProviderTransientError }>((resolve) => {
    resolveTimeout = resolve;
  });
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveTimeout({
        kind: 'semantic_timed_out',
        error: new ProviderTransientError(
          'compression_timeout',
          `Provider compression made no text or thought progress for ${timeoutMs}ms.`
        )
      });
    }, timeoutMs);
  };
  arm();
  return {
    promise,
    observeProgress() {
      if (!settled) arm();
    },
    dispose() {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    }
  };
}

function normalizeSemanticTimeouts(
  value: Partial<ProviderSemanticTimeouts> | undefined
): ProviderSemanticTimeouts {
  return {
    firstSemanticMs: positiveSafeInteger(
      value?.firstSemanticMs ?? DEFAULT_PROVIDER_FIRST_SEMANTIC_TIMEOUT_MS,
      'semanticTimeouts.firstSemanticMs'
    ),
    semanticIdleMs: positiveSafeInteger(
      value?.semanticIdleMs ?? DEFAULT_PROVIDER_SEMANTIC_IDLE_TIMEOUT_MS,
      'semanticTimeouts.semanticIdleMs'
    ),
    compressionCompletionMs: positiveSafeInteger(
      value?.compressionCompletionMs ?? DEFAULT_COMPRESSION_COMPLETION_TIMEOUT_MS,
      'semanticTimeouts.compressionCompletionMs'
    )
  };
}

function normalizeRetryDelays(value: readonly number[] | undefined): readonly number[] {
  const delays = value ?? DEFAULT_PROVIDER_RETRY_DELAYS_MS;
  if (delays.length === 0 || delays.length > 10) {
    throw new TypeError('retryDelaysMs must contain between 1 and 10 delays.');
  }
  return delays.map((delay, index) => {
    if (!Number.isSafeInteger(delay) || delay < 0 || delay > 60_000) {
      throw new TypeError(`retryDelaysMs[${index}] must be an integer in [0, 60000].`);
    }
    return delay;
  });
}

function retryDelayMs(retryOrdinal: number, delays: readonly number[], jitterKey?: string): number {
  if (!Number.isSafeInteger(retryOrdinal) || retryOrdinal <= 0) {
    throw new TypeError('retryOrdinal must be a positive safe integer.');
  }
  const base = delays[Math.min(delays.length - 1, retryOrdinal - 1)]!;
  if (!jitterKey || base === 0) return base;
  const byte = createHash('sha256').update(jitterKey).digest()[0] ?? 0;
  const factor = 0.75 + (byte / 255) * 0.25;
  return Math.max(0, Math.round(base * factor));
}

export function retryPolicyForFullRequest(request: FullProviderRequest): FrozenProviderRetryPolicy {
  if (isCompressionRecipe(request.recipe)) {
    const compression = frozenCompressionPolicy(request.authoritySnapshot);
    if (!compression) throw new Error('Compression ModelRequest has no frozen compression retry policy.');
    return compression.provider.retryPolicy;
  }
  const policy = frozenProviderRetryPolicy(request.authoritySnapshot);
  const priorFailures = nativePriorFailures(request);
  const repair = isRecord(request.recipe) && isRecord(request.recipe.nativeErrorRecovery)
    && request.recipe.nativeErrorRecovery.modelOutputRepair === true;
  const maxRetries = Math.max(0, Math.min(policy.maxRetries, repair ? 2 : 10) - priorFailures);
  return { ...policy, enabled: policy.enabled && maxRetries > 0, maxRetries };
}

/** Synchronous ownership transfer: the long-lived dispatch frame retains only an empty holder. */
function startPreparedProviderAttempt(
  prepared: PreparedProviderAttempt,
  adapter: FullRequestProviderAdapter,
  controls: ProviderDispatchControls
): Promise<void> {
  const projectedRequest = prepared.projectedRequest;
  prepared.projectedRequest = undefined;
  if (projectedRequest) return projectedRequest.send(controls);
  const request = prepared.request;
  if (!request) throw new Error('Prepared Provider attempt has already been transferred.');
  prepared.request = undefined;
  const send = adapter.sendFullRequestAsync ?? adapter.sendFullRequest;
  return send.call(adapter, request, controls);
}

function requirePriorNativeFailures(fact: ProviderAttemptContinuation['priorNativeFailures']): number {
  if (fact.kind === 'invalid') throw fact.error;
  return fact.value;
}

function nativePriorFailures(request: FullProviderRequest): number {
  if (!isRecord(request.recipe) || request.recipe.nativeErrorRecovery === undefined) return 0;
  const recovery = request.recipe.nativeErrorRecovery;
  if (!isRecord(recovery) || !Number.isSafeInteger(recovery.failures) || Number(recovery.failures) < 0
    || Number(recovery.failures) > 10 || typeof recovery.modelOutputRepair !== 'boolean') {
    throw new TypeError('Native error recovery must carry a bounded durable failure count and repair flag.');
  }
  return Number(recovery.failures);
}

function createRetryDelayWaiter(targetEpochMs: number, epochNow: () => number): {
  promise: Promise<{ kind: 'elapsed' }>;
  dispose(): void;
} {
  const delay = Math.max(0, targetEpochMs - epochNow());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<{ kind: 'elapsed' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'elapsed' }), delay);
  });
  return {
    promise,
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    }
  };
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive safe integer.`);
  return value;
}

function requirePositiveSafeNumber(value: unknown, label: string): number {
  const parsed = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || (parsed as number) <= 0) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return parsed as number;
}

function requireNonNegativeSafeNumber(value: unknown, label: string): number {
  const parsed = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || (parsed as number) < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer.`);
  }
  return parsed as number;
}

function createProviderTimeoutWaiter(timeoutMsInput: number): {
  promise: Promise<{ kind: 'timed_out'; error: ProviderTransientError }>;
  dispose(): void;
} {
  if (!Number.isSafeInteger(timeoutMsInput) || timeoutMsInput <= 0) {
    throw new TypeError('Provider dispatch timeoutMs must be a positive safe integer.');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const error = new ProviderTransientError(
    'connection_interrupted',
    `Provider dispatch timed out after ${timeoutMsInput}ms.`,
    true
  );
  const promise = new Promise<{ kind: 'timed_out'; error: ProviderTransientError }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timed_out', error }), timeoutMsInput);
  });
  return {
    promise,
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    }
  };
}

function compressionRequestSegments<T>(
  recipe: PlainJsonValue,
  projectionRootId: string,
  segments: readonly T[]
): readonly T[] {
  if (!isRecord(recipe) || recipe.kind !== 'reliable-context-compression') return segments;
  if (recipe.sourceRootId !== projectionRootId) {
    throw new Error('Compression recipe source root does not match its immutable ModelContextProjection.');
  }
  const count = recipe.sourceSegmentCount;
  if (!Number.isSafeInteger(count) || (count as number) <= 0 || (count as number) > segments.length) {
    throw new Error('Compression recipe sourceSegmentCount is outside the frozen Context projection.');
  }
  if (recipe.compressionMethodKind === 'provider_native') {
    if (count !== segments.length) {
      throw new Error('Provider-native compression must freeze the complete model-visible Context projection.');
    }
    return segments;
  }
  // The finite tail is retained verbatim by ContextCompression.create and must never be sent to
  // the compact Provider as summary source, otherwise the next request duplicates that tail.
  return segments.slice(0, count as number);
}

const DECODED_CONTEXT_BODY_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const DECODED_CONTEXT_BODY_CACHE_MAX_ENTRIES = 4096;

interface DecodedContextBodyCacheEntry {
  readonly value: string;
  readonly charge: number;
}

class DecodedContextBodyCache {
  private readonly entries = new Map<string, DecodedContextBodyCacheEntry>();
  private totalBytes = 0;

  public snapshot(): Map<string, string> {
    const pinned = new Map<string, string>();
    for (const [id, entry] of this.entries) {
      pinned.set(id, entry.value);
    }
    return pinned;
  }

  public touch(id: string): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    this.entries.delete(id);
    this.entries.set(id, existing);
  }

  public set(id: string, value: string, rawByteLength: number): void {
    const charge = decodedStringMemoryCharge(value, rawByteLength);
    if (charge > DECODED_CONTEXT_BODY_CACHE_MAX_BYTES) return;
    const existing = this.entries.get(id);
    if (existing) {
      this.totalBytes -= existing.charge;
      this.entries.delete(id);
    }
    while (
      this.entries.size >= DECODED_CONTEXT_BODY_CACHE_MAX_ENTRIES
      || (this.entries.size > 0 && this.totalBytes + charge > DECODED_CONTEXT_BODY_CACHE_MAX_BYTES)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.charge;
    }
    this.entries.set(id, { value, charge });
    this.totalBytes += charge;
  }

  public clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

const decodedContextBodyCaches = new WeakMap<RuntimeDatabase, DecodedContextBodyCache>();

function decodedStringMemoryCharge(value: string, rawByteLength: number): number {
  const utf8Bytes = Number.isSafeInteger(rawByteLength) && rawByteLength >= 0 ? rawByteLength : 0;
  return Math.max(utf8Bytes, value.length * 2);
}

function decodedContextBodyCacheFor(database: RuntimeDatabase): DecodedContextBodyCache | undefined {
  if (database.maintenance || typeof database.onClose !== 'function') return undefined;
  let cache = decodedContextBodyCaches.get(database);
  if (!cache) {
    const created = new DecodedContextBodyCache();
    decodedContextBodyCaches.set(database, created);
    if (typeof database.onCommit === 'function') {
      database.onCommit((commit) => {
        for (const change of commit.changes) {
          if (change.kind === 'remove' && change.domain === 'ContentObject') {
            created.clear();
            return;
          }
        }
      });
    }
    database.onClose(() => {
      created.clear();
      decodedContextBodyCaches.delete(database);
    });
    cache = decodedContextBodyCaches.get(database);
  }
  return cache;
}

function resolveProviderContextSegments(
  database: RuntimeDatabase,
  segments: readonly MaterializedContextSegment[],
  pinnedBodies?: ReadonlyMap<string, string>
): FullProviderRequest['context'] {
  const cache = decodedContextBodyCacheFor(database);
  const hitIds = new Set<string>();
  const newlyDecoded = new Map<string, { value: string; byteLength: number }>();
  const resolved = segments.map((segment) => {
    const contentType = segment.contentObject.content_type;
    const isNativeComposition = contentType === NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE;
    const contentObjectId = segment.contentObject.id;
    let content: string;
    if (segment.contentOmitted) {
      if (isNativeComposition) {
        throw new Error(`Native composition ContextSegment ${segment.segmentId} cannot omit its logical body.`);
      }
      const pinned = pinnedBodies?.get(contentObjectId);
      if (pinned === undefined) {
        throw new Error(`ContextSegment ${segment.segmentId} body was omitted without a pinned decoded entry.`);
      }
      content = pinned;
      hitIds.add(contentObjectId);
    } else {
      const existingNew = !isNativeComposition ? newlyDecoded.get(contentObjectId) : undefined;
      if (existingNew !== undefined) {
        content = existingNew.value;
      } else {
        content = decodeUtf8Exact(segment.content, `ContextSegment ${segment.segmentId}`);
        if (!isNativeComposition) {
          newlyDecoded.set(contentObjectId, {
            value: content,
            byteLength: Number(segment.contentObject.byte_length)
          });
        }
      }
    }
    return {
      segmentId: segment.segmentId,
      segmentKind: segment.segmentKind,
      messageRole: segment.messageRole,
      ...(segment.modelSource ? { modelSource: segment.modelSource } : {}),
      ...(segment.sourceRecipeObjectId ? { sourceRecipeObjectId: segment.sourceRecipeObjectId } : {}),
      ...(segment.sourceModelRequestId ? { sourceModelRequestId: segment.sourceModelRequestId } : {}),
      contentType: logicalMessageContentType(contentType),
      content
    };
  });
  if (cache) {
    // Hit-first promotion keeps every already-cached segment warm before admitting newly decoded misses.
    for (const id of hitIds) cache.touch(id);
    for (const [id, entry] of newlyDecoded) cache.set(id, entry.value, entry.byteLength);
  }
  return resolved;
}

function isCompressionRecipe(recipe: PlainJsonValue): boolean {
  return isRecord(recipe) && recipe.kind === 'reliable-context-compression';
}

function compressionSourceSegmentCount(recipe: PlainJsonValue): number {
  if (!isRecord(recipe) || recipe.kind !== 'reliable-context-compression') {
    throw new TypeError('ModelRequest recipe is not a compression request.');
  }
  const count = recipe.sourceSegmentCount;
  if (!Number.isSafeInteger(count) || (count as number) <= 0) {
    throw new RangeError('Compression recipe sourceSegmentCount must be a positive safe integer.');
  }
  return count as number;
}

function frozenPrimaryMaxOutputTokens(authority: PlainJsonValue): number {
  const document = isRecord(authority) ? authority : undefined;
  const model = document && isRecord(document.model) ? document.model : undefined;
  const value = model?.maxOutputTokens;
  return Number.isSafeInteger(value) && (value as number) > 0
    ? value as number
    : DEFAULT_OUTPUT_RESERVE_TOKENS;
}

function fallbackRequestBreakdown(estimatedTokens: number): ProjectedRequestTokenBreakdown {
  return {
    systemTokens: 0,
    toolSchemaTokens: 0,
    providerFramingTokens: 0,
    contextTokens: estimatedTokens,
    currentInputTokens: 0,
    runtimeDeliveryTokens: 0,
    turnReminderTokens: 0,
    mediaTokens: 0,
    fixedTokens: 0,
    bodyTokens: estimatedTokens,
    fullTokens: estimatedTokens
  };
}

function assertAttachmentProjectionCoverage(
  relationCatalog: readonly AttachmentCatalogEntry[],
  storedItems: ReadonlyArray<{ content: string; contentType?: string }>
): void {
  const referenced = collectAttachmentCatalogFromStoredItems(storedItems);
  if (referenced.length === 0) return;
  mergeAttachmentCatalog(relationCatalog, referenced);
  const relationIds = new Set(relationCatalog.map((entry) => entry.attachmentId));
  if (referenced.some((entry) => !relationIds.has(entry.attachmentId))) {
    throw new Error('Managed attachment metadata has no AttachmentLink in the frozen Context lineage.');
  }
}

function estimateFullProviderContextFallback(request: FullProviderRequest): number {
  return request.context.reduce((total, item) => {
    const next = total + Math.ceil(Buffer.byteLength(item.content, 'utf8') / 4);
    if (!Number.isSafeInteger(next)) throw new RangeError('Fallback Provider Context estimate is too large.');
    return next;
  }, 0);
}

// Keep repository metadata queries batched independently of CAS body memory.
const HISTORICAL_REMINDER_READ_BATCH = 200;
const HISTORICAL_REMINDER_BODY_MAX_BYTES = 4n * 1024n * 1024n;
const HISTORICAL_REMINDER_BODY_MAX_OBJECTS = 32;

/** Ordered, bounded body windows. One oversized immutable object must be read alone, never truncated. */
function* historicalReminderBodyRanges(
  metadata: readonly ContentObjectMetadata[]
): Generator<{ start: number; end: number }> {
  let start = 0;
  while (start < metadata.length) {
    let end = start;
    let bytes = 0n;
    while (end < metadata.length && end - start < HISTORICAL_REMINDER_BODY_MAX_OBJECTS) {
      const size = metadata[end].byte_length;
      // Runtime ContentObject metadata uses bigint. Do not coerce malformed sizes or lose precision.
      if (typeof size !== 'bigint' || size < 0n) throw new TypeError('Historical recipe byte_length must be a non-negative bigint.');
      if (end > start && bytes + size > HISTORICAL_REMINDER_BODY_MAX_BYTES) break;
      bytes += size;
      end++;
      if (bytes >= HISTORICAL_REMINDER_BODY_MAX_BYTES) break;
    }
    yield { start, end };
    start = end;
  }
}
const HISTORICAL_REMINDER_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** Pure negative eligibility: never turn an absent/unknown legacy flag into false. */
function historicalReminderAuthorityCanSkip(bytes: Buffer): boolean {
  let authority: unknown;
  try { authority = JSON.parse(bytes.toString('utf8')); } catch { return false; }
  if (!isRecord(authority) || !isRecord(authority.model)) return false;
  const provider = canonicalLlmProviderKind(authority.model.provider);
  if (!provider) return false;
  return provider !== 'openai-responses'
    && (provider !== 'claude' || authority.model.claudeTurnScopedReminders === false);
}

function historicalReminderAuthorityKey(source: ContextReminderAuthoritySource): string {
  // The selected-source join proves producer/Turn/authority agreement on every call. Once
  // resolved, eligibility is a pure fact of this immutable authority CAS object, not its producer.
  return source.contentObjectId;
}

/** Bound to this control plane's DB/store lifetime; shared immutable authorities share one boolean. */
class HistoricalReminderEligibilityCache {
  private readonly entries = new Map<string, { skip: boolean; bytes: number }>();
  private bytes = 0;
  public get(key: string): boolean | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key); this.entries.set(key, entry);
    return entry.skip;
  }
  public set(key: string, skip: boolean): void {
    const bytes = 128 + key.length * 2;
    if (bytes > HISTORICAL_REMINDER_CACHE_MAX_BYTES) return;
    const prior = this.entries.get(key);
    if (prior) { this.entries.delete(key); this.bytes -= prior.bytes; }
    this.entries.set(key, { skip, bytes }); this.bytes += bytes;
    while (this.bytes > HISTORICAL_REMINDER_CACHE_MAX_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.bytes -= this.entries.get(oldest)!.bytes; this.entries.delete(oldest);
    }
  }
}

/**
 * Owned by one ModelProviderControlPlane: the database/store lifetime and immutable recipe CAS
 * identity are unchanged. Cache only projected scalar facts, never recipes, catalogs, source
 * membership or current authority. Source membership and delivery eligibility are checked per call.
 * The budget counts UTF-16 scalar lengths plus fixed envelope/key/Map overhead, not exact V8 heap.
 * A count cap made even tiny negative facts re-read fat recipes on every >4096-producer scan.
 */
class HistoricalTurnReminderCache {
  private readonly entries = new Map<string, { facts: HistoricalRequestFacts | null; bytes: number }>();
  private bytes = 0;

  public get(recipeObjectId: string): HistoricalRequestFacts | null | undefined {
    const entry = this.entries.get(recipeObjectId);
    if (!entry) return undefined;
    this.entries.delete(recipeObjectId);
    this.entries.set(recipeObjectId, entry);
    return entry.facts;
  }

  public set(recipeObjectId: string, facts: HistoricalRequestFacts | null): void {
    // Fixed scalar work at insertion. Do not recursively measure a retained recipe or stringify
    // attachment/catalog graphs merely to decide whether the small projection fits.
    const bytes = 128 + recipeObjectId.length * 2 + (facts === null ? 0 : 256 + 2 * (
      (facts.reminder?.length ?? 0)
      + (facts.reminderIdentitySplit?.user.length ?? 0)
      + (facts.reminderIdentitySplit?.system?.length ?? 0)
      + facts.reinjectedInputs.reduce((sum, input) => sum + 64 + input.messageRevisionId.length
        + input.contentObjectId.length + (input.currentTurnAttachmentText?.length ?? 0), 0)
    ));
    // An oversized fact must not empty the cache of useful small/negative facts.
    if (!Number.isSafeInteger(bytes) || bytes > HISTORICAL_REMINDER_CACHE_MAX_BYTES) return;
    const prior = this.entries.get(recipeObjectId);
    if (prior) { this.entries.delete(recipeObjectId); this.bytes -= prior.bytes; }
    this.entries.set(recipeObjectId, { facts, bytes });
    this.bytes += bytes;
    while (this.bytes > HISTORICAL_REMINDER_CACHE_MAX_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.bytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
  }
}

/**
 * JSON syntax and verified CAS identity still apply to every historical recipe. Only a recipe
 * frozen with historical reminder delivery can contribute reminder facts. Do not recursively normalize an
 * unrelated legacy recipe's tools/handle catalog merely to establish this negative result.
 * Positive candidates retain the existing full normalization and consumed-field validation.
 */
function parseHistoricalRequestFacts(bytes: Buffer, recipeObjectId: string): HistoricalRequestFacts | null {
  const label = `ModelRequest recipe ${recipeObjectId}`;
  let recipe: PlainJsonValue;
  try {
    const parsed: PlainJsonValue = JSON.parse(bytes.toString('utf8'));
    if (!isRecord(parsed) || !recipeTurnReminderDelivery(parsed)) return null;
    recipe = normalizePlainJson(parsed, label);
  } catch (error) {
    throw new Error(`${label} is not valid plain JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return historicalRequestFacts(recipe, recipeObjectId);
}

/**
 * 一次历史请求要原样放回的内容：它的提醒，以及它作为易失尾巴重新注入的当前 Turn 输入（连同那次一起渲染的
 * current_turn_delta 附件目录，用那次 recipe 冻结的附件目录与模型句柄，与当时 llmCapabilityProviderAdapter 渲染的逐字节相同）。
 * 只有 recipe 记着当时就保留历史的请求才有：易失尾巴方式的提醒与输入副本不补回历史。
 */
function historicalRequestFacts(recipe: PlainJsonValue, recipeObjectId: string): HistoricalRequestFacts | null {
  const delivery = recipeTurnReminderDelivery(recipe);
  if (!delivery) return null;
  const projected = projectTurnReminder(recipe);
  const reminder = projected?.content;
  const inputs = recipeReinjectedCurrentTurnInputs(recipe);
  if (reminder === undefined && inputs.length === 0) return null;
  let currentTurnAttachmentText: string | undefined;
  if (inputs.length && isRecord(recipe)) {
    const state = normalizeAttachmentCatalogState(
      recipe.attachmentCatalogState,
      `ModelRequest recipe ${recipeObjectId}.attachmentCatalogState`
    );
    const delta = state.placements.find((placement) => placement.kind === 'current_turn_delta');
    if (delta) {
      const handles = prepareModelHandleCatalog(frozenRecipeAttachmentHandles(recipe));
      const rendered = renderAttachmentCatalogPlacement(delta, (entry) => {
        const ref = modelHandleRef(handles, 'attachment', entry.attachmentId);
        if (!ref) throw new Error(`Attachment ${entry.attachmentId} has no frozen model handle.`);
        return ref;
      });
      const part = rendered.parts[0];
      if (rendered.role !== 'user' || rendered.parts.length !== 1 || !part || !('text' in part) || typeof part.text !== 'string') {
        throw new Error('Historical Turn attachment placement must contain exactly one user text part.');
      }
      currentTurnAttachmentText = part.text;
    }
  }
  return Object.freeze({
    delivery,
    ...(reminder !== undefined ? { reminder } : {}),
    ...(projected?.identitySplit ? { reminderIdentitySplit: Object.freeze({ ...projected.identitySplit }) } : {}),
    reinjectedInputs: Object.freeze(inputs.map((input, index) => Object.freeze({ ...input,
      ...(index === inputs.length - 1 && currentTurnAttachmentText !== undefined ? { currentTurnAttachmentText } : {}) })))
  });
}

function withTurnReminderHistory(
  addenda: Pick<FullProviderRequest, 'requestAddenda'>,
  history: TurnReminderHistoryEntry[] | undefined
): Pick<FullProviderRequest, 'requestAddenda'> {
  if (!history) return addenda;
  return { requestAddenda: { ...addenda.requestAddenda, turnReminderHistory: history } };
}

function requestAddendaReuseKey(
  turnId: string,
  authoritySnapshotId: string,
  settingsSnapshotContentObjectId: string | undefined,
  recipe: PlainJsonValue
): string {
  const record = isRecord(recipe) ? recipe : undefined;
  return JSON.stringify([
    turnId,
    authoritySnapshotId,
    settingsSnapshotContentObjectId ?? null,
    record?.kind ?? null,
    record?.currentTurnInput ?? null,
    record?.currentTurnInputs ?? null,
    record?.turnTaskCard ?? null,
    record?.turnTaskCardReminderEnabled ?? null,
    record?.runtimeStatusCard ?? null,
    record?.openTaskCompletionCheck ?? null,
    record?.turnReminderDelivery ?? null,
    record?.compressionMethodKind ?? null,
    record?.sourceReplay ?? null
  ]);
}

function dispatchResult(
  modelRequestId: string,
  identity: StreamIdentity,
  options: { superseded?: boolean; terminalState?: string } = {}
): ProviderDispatchResult {
  return {
    modelRequestId,
    attemptSeq: identity.attemptSeq.toString(),
    socketGeneration: identity.socketGeneration.toString(),
    ...(options.terminalState ? { terminalState: options.terminalState } : {}),
    ...(options.superseded ? { superseded: true as const } : {})
  };
}

function relayAbort(source: AbortSignal | undefined, target: AbortController): () => void {
  if (!source) return () => undefined;
  const abort = () => target.abort(source.reason);
  if (source.aborted) target.abort(source.reason);
  else source.addEventListener('abort', abort, { once: true });
  return () => source.removeEventListener('abort', abort);
}

function createAbortWaiter(signal: AbortSignal): {
  promise: Promise<{ kind: 'aborted' }>;
  dispose(): void;
} {
  let listener: (() => void) | null = null;
  const promise = signal.aborted
    ? Promise.resolve({ kind: 'aborted' as const })
    : new Promise<{ kind: 'aborted' }>((resolve) => {
        listener = () => resolve({ kind: 'aborted' });
        signal.addEventListener('abort', listener, { once: true });
      });
  return {
    promise,
    dispose: () => {
      if (listener) signal.removeEventListener('abort', listener);
      listener = null;
    }
  };
}

function isCancellationTerminalState(value: string): boolean {
  return value !== 'completed'
    && value !== 'provider_failed'
    && !value.startsWith('provider_transient_');
}

function isProviderFailureTerminalState(value: string): boolean {
  return value === 'provider_failed' || value.startsWith('provider_transient_');
}

function providerFailureTerminalState(error: unknown): string {
  return error instanceof ProviderTransientError
    ? `provider_transient_${error.reason}`
    : 'provider_failed';
}

function decodeUtf8Exact(bytes: Buffer, label: string): string {
  const value = bytes.toString('utf8');
  if (!Buffer.from(value, 'utf8').equals(bytes)) {
    throw new Error(`${label} is not valid UTF-8 and cannot enter a full Provider request.`);
  }
  return value;
}

function assertExactStreamCheckpoint(
  row: DomainRow,
  expected: {
    modelRequestId: string;
    attemptSeq: bigint;
    socketGeneration: bigint;
    streamSeq: bigint;
    checkpointKind: string;
    contentObjectId: string;
  }
): void {
  if (
    row.model_request_id !== expected.modelRequestId
    || row.attempt_seq !== expected.attemptSeq
    || row.socket_generation !== expected.socketGeneration
    || row.stream_seq !== expected.streamSeq
    || row.checkpoint_kind !== expected.checkpointKind
    || row.content_object_id !== expected.contentObjectId
  ) {
    const error = new Error(`ModelStream checkpoint ${String(row.id)} conflicts with an existing event identity.`) as Error & {
      code: string;
    };
    error.code = 'MODEL_STREAM_IDEMPOTENCY_CONFLICT';
    throw error;
  }
}

function normalizeStreamEvent(event: ProviderStreamEvent): {
  kind: ProviderOutputStreamEventKind;
  streamSeq: bigint;
  content: PlainJsonValue;
  usage?: PlainJsonValue;
  timing?: ProviderStreamTiming;
  claudeThinkingBinding?: 'drop_block' | 'strip_thinking';
} {
  if (!event || !['output_delta', 'output_item_done', 'completed', 'native_control'].includes(event.kind)) {
    throw new TypeError(`Unsupported Provider stream event: ${String(event?.kind)}`);
  }
  const streamSeq = decimalBigInt(event.streamSeq, 'streamSeq');
  if (streamSeq <= 0n) throw new TypeError('streamSeq must be positive.');
  return {
    kind: event.kind as ProviderOutputStreamEventKind,
    streamSeq,
    content: normalizePlainJson(event.content, 'Provider stream event content'),
    ...(event.usage !== undefined ? { usage: normalizePlainJson(event.usage, 'Provider stream usage') } : {}),
    ...(event.timing !== undefined ? { timing: normalizeProviderTiming(event.timing) } : {}),
    ...(event.claudeThinkingBinding === 'drop_block' || event.claudeThinkingBinding === 'strip_thinking'
      ? { claudeThinkingBinding: event.claudeThinkingBinding }
      : {})
  };
}

/** 发送窗口里各条模型输出所属请求终态里记下的 Claude 保留思考处理中最强的一种。 */
function conversationClaudeThinkingBinding(
  segments: readonly Pick<MaterializedContextSegment, 'sourceClaudeThinkingBinding'>[]
): Pick<FullProviderRequest, 'claudeThinkingBinding'> {
  let binding: FullProviderRequest['claudeThinkingBinding'];
  for (const segment of segments) {
    if (segment.sourceClaudeThinkingBinding === 'strip_thinking') return { claudeThinkingBinding: 'strip_thinking' };
    if (segment.sourceClaudeThinkingBinding === 'drop_block') binding = 'drop_block';
  }
  return binding ? { claudeThinkingBinding: binding } : {};
}

const MAX_NATIVE_PHYSICAL_RESPONSE_COUNT = 8;

/** Raw Responses usage alone is evidence of per-response billing, not of Context coverage. */
export function foldNativeResponseUsage(
  previous: NativeLatestResponseUsage | undefined,
  observation: NativePhysicalResponseUsageObservation,
  attemptSeqInput: string | bigint,
  socketGenerationInput: string | bigint
): NativeLatestResponseUsage {
  const responseId = requireId(observation.responseId, 'native responseId');
  const streamSeq = decimalBigInt(observation.streamSeq, 'native streamSeq').toString();
  const attemptSeq = decimalBigInt(attemptSeqInput, 'native attemptSeq').toString();
  const socketGeneration = decimalBigInt(socketGenerationInput, 'native socketGeneration').toString();
  const previousResponseId = observation.previousResponseId === undefined
    ? undefined : requireId(observation.previousResponseId, 'native previousResponseId');
  const contextRootId = observation.contextRootId === undefined
    ? undefined : requireId(observation.contextRootId, 'native contextRootId');
  if (observation.contextCovered === true && !contextRootId) {
    throw new Error('Native physical response cannot claim full Context coverage without a root identity.');
  }
  if (observation.contextCovered !== undefined && typeof observation.contextCovered !== 'boolean') {
    throw new TypeError('Native physical response Context coverage must be boolean.');
  }
  const usage = observation.usage;
  if (usage !== undefined && !isRecord(usage)) throw new TypeError('Native response usage must be a record.');
  // OpenAI Responses raw usage is *independent per physical response*. Cache-read tokens are a
  // subset of input_tokens, not an additional amount; no provider-independent metadata guesses.
  const inputTokens = optionalNonNegativeTokenCount(usage?.input_tokens);
  const outputTokens = optionalNonNegativeTokenCount(usage?.output_tokens);
  const old = previous ? parseNativeLatestResponseUsage(previous) : undefined;
  const count = old?.physicalResponseCount ?? 0;
  const candidate: NativeLatestResponseUsage = {
    responseId,
    ...(previousResponseId ? { previousResponseId } : {}),
    streamSeq,
    attemptSeq,
    socketGeneration,
    physicalResponseCount: Math.min(MAX_NATIVE_PHYSICAL_RESPONSE_COUNT, count + 1),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(contextRootId ? { contextRootId } : {}),
    ...(contextRootId && observation.contextCovered === true ? { contextCovered: true as const } : {})
  };
  if (!old) return candidate;
  const attemptOrder = BigInt(attemptSeq) - BigInt(old.attemptSeq);
  if (attemptOrder < 0n) return previous!;
  const generationOrder = BigInt(socketGeneration) - BigInt(old.socketGeneration);
  if (attemptOrder === 0n && generationOrder < 0n) return previous!;
  const sameIdentity = old.responseId === responseId;
  // Same responseId is one physical bill even if a newer socket replays its events. Its usage and
  // coverage must never be silently upgraded or changed; a conflict is not an exact observation.
  if (sameIdentity) {
    if (old.previousResponseId !== candidate.previousResponseId
      || old.inputTokens !== candidate.inputTokens
      || old.outputTokens !== candidate.outputTokens
      || old.contextRootId !== candidate.contextRootId
      || old.contextCovered !== candidate.contextCovered) {
      throw new Error(`Native physical response ${responseId} usage/frontier conflict.`);
    }
    return previous!;
  }
  if (attemptOrder === 0n && generationOrder === 0n) {
    if (BigInt(streamSeq) < BigInt(old.streamSeq)) return previous!;
    if (BigInt(streamSeq) === BigInt(old.streamSeq)) {
      throw new Error('Native physical response streamSeq identity conflict.');
    }
  } else if (previousResponseId !== old.responseId) {
    // A different socket resets its streamSeq. Count/sequence alone cannot distinguish a new
    // response from a replay of r1 after r3, so only the committed latest ID can anchor a
    // continuation. The SQLite worker enforces the same fence on every persisted transition.
    return previous!;
  }
  // A broken provider predecessor chain cannot attest coverage or an exact response count. Force
  // the bounded safety batch checkpoint while retaining the independent observed input count.
  if (previousResponseId && previousResponseId !== old.responseId && attemptOrder === 0n) {
    candidate.physicalResponseCount = MAX_NATIVE_PHYSICAL_RESPONSE_COUNT;
    delete candidate.contextCovered;
  }
  return candidate;
}

/** Exact only if an explicit full-wire coverage proof matches the current Context root. */
export function nativeResponseContextTokens(
  response: NativeLatestResponseUsage | undefined,
  currentRootId: string | undefined
): number | undefined {
  return response?.contextCovered === true && currentRootId && response.contextRootId === currentRootId
    ? optionalNonNegativeTokenCount(response.inputTokens)
    : undefined;
}

function parseNativeLatestResponseUsage(value: unknown): NativeLatestResponseUsage {
  if (!isRecord(value)) throw new TypeError('Native latest response usage must be a record.');
  const count = value.physicalResponseCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1
    || count > MAX_NATIVE_PHYSICAL_RESPONSE_COUNT) {
    throw new TypeError('Native latest response count must be a bounded positive integer.');
  }
  const contextRootId = value.contextRootId === undefined
    ? undefined : requireId(value.contextRootId, 'native contextRootId');
  if (value.contextCovered === true && !contextRootId) {
    throw new Error('Native latest response full Context coverage needs a root identity.');
  }
  if (value.contextCovered !== undefined && value.contextCovered !== true) {
    throw new TypeError('Native latest response has an invalid Context coverage flag.');
  }
  if (value.inputTokens !== undefined && optionalNonNegativeTokenCount(value.inputTokens) === undefined) {
    throw new TypeError('Native latest response inputTokens must be non-negative safe integer.');
  }
  if (value.outputTokens !== undefined && optionalNonNegativeTokenCount(value.outputTokens) === undefined) {
    throw new TypeError('Native latest response outputTokens must be non-negative safe integer.');
  }
  return {
    responseId: requireId(value.responseId, 'native responseId'),
    ...(value.previousResponseId === undefined ? {}
      : { previousResponseId: requireId(value.previousResponseId, 'native previousResponseId') }),
    streamSeq: decimalBigInt(value.streamSeq, 'native streamSeq').toString(),
    attemptSeq: decimalBigInt(value.attemptSeq, 'native attemptSeq').toString(),
    socketGeneration: decimalBigInt(value.socketGeneration, 'native socketGeneration').toString(),
    physicalResponseCount: count,
    ...(value.inputTokens === undefined ? {} : { inputTokens: value.inputTokens as number }),
    ...(value.outputTokens === undefined ? {} : { outputTokens: value.outputTokens as number }),
    ...(contextRootId ? { contextRootId } : {}),
    ...(value.contextCovered === true ? { contextCovered: true as const } : {})
  };
}

function parseStreamStats(value: unknown): StreamStats {
  if (!isRecord(value)) throw new Error('ModelRequest.stream_stats_json must be an object.');
  const attemptSeq = decimalString(value.attemptSeq, 'stream_stats.attemptSeq');
  const socketGeneration = decimalString(value.socketGeneration, 'stream_stats.socketGeneration');
  if (value.retryReason !== null && !isTransientReason(value.retryReason)) {
    throw new Error('ModelRequest.stream_stats_json has an invalid retryReason.');
  }
  return {
    attemptSeq,
    socketGeneration,
    ...(typeof value.thinkingSelection === 'string' ? { thinkingSelection: value.thinkingSelection } : {}),
    ...(value.claudeThinkingBinding === 'drop_block' || value.claudeThinkingBinding === 'strip_thinking'
      ? { claudeThinkingBinding: value.claudeThinkingBinding }
      : {}),
    retryReason: value.retryReason as ProviderTransientReason | null,
    ...compressionExecutionMetadata(value),
    ...(value.failure === undefined ? {} : { failure: readProviderRequestFailure(value.failure) }),
    ...(value.lastRetryFailure === undefined ? {} : { lastRetryFailure: readProviderRetryFailure(value.lastRetryFailure) }),
    ...(optionalBoundedInteger(value.retryMaxAttempts, 'retryMaxAttempts', 1, 10) !== undefined
      ? { retryMaxAttempts: optionalBoundedInteger(value.retryMaxAttempts, 'retryMaxAttempts', 1, 10) }
      : {}),
    ...(optionalBoundedInteger(value.retryDelayMs, 'retryDelayMs', 0, Number.MAX_SAFE_INTEGER) !== undefined
      ? { retryDelayMs: optionalBoundedInteger(value.retryDelayMs, 'retryDelayMs', 0, Number.MAX_SAFE_INTEGER) }
      : {}),
    ...(optionalBoundedInteger(value.retryConfiguredDelayMs, 'retryConfiguredDelayMs', 0, Number.MAX_SAFE_INTEGER) !== undefined
      ? { retryConfiguredDelayMs: optionalBoundedInteger(value.retryConfiguredDelayMs, 'retryConfiguredDelayMs', 0, Number.MAX_SAFE_INTEGER) } : {}),
    ...(optionalBoundedInteger(value.retryProviderDelayMs, 'retryProviderDelayMs', 0, Number.MAX_SAFE_INTEGER) !== undefined
      ? { retryProviderDelayMs: optionalBoundedInteger(value.retryProviderDelayMs, 'retryProviderDelayMs', 0, Number.MAX_SAFE_INTEGER) } : {}),
    ...(typeof value.retryForced === 'boolean' ? { retryForced: value.retryForced } : {}),
    ...(optionalBoundedInteger(value.retryNotBeforeAt, 'retryNotBeforeAt', 1, Number.MAX_SAFE_INTEGER) !== undefined
      ? { retryNotBeforeAt: optionalBoundedInteger(value.retryNotBeforeAt, 'retryNotBeforeAt', 1, Number.MAX_SAFE_INTEGER) }
      : {}),
    ...normalizeProviderTiming(value),
    ...(optionalDecimalString(value.lastStreamSeq, 'lastStreamSeq') !== undefined
      ? { lastStreamSeq: optionalDecimalString(value.lastStreamSeq, 'lastStreamSeq') }
      : {}),
    ...(optionalTimestamp(value.lastStreamEventAt, 'lastStreamEventAt') !== undefined
      ? { lastStreamEventAt: optionalTimestamp(value.lastStreamEventAt, 'lastStreamEventAt') }
      : {}),
    ...(isRecord(value.nativeCapabilities)
      ? { nativeCapabilities: normalizeNativeCapabilitiesSummary(value.nativeCapabilities) }
      : {}),
    ...(optionalNonNegativeTokenCount(value.nativeInitialPromptTokenCount) !== undefined
      ? { nativeInitialPromptTokenCount: optionalNonNegativeTokenCount(value.nativeInitialPromptTokenCount) }
      : {}),
    ...(value.nativeLatestResponseUsage !== undefined
      ? { nativeLatestResponseUsage: parseNativeLatestResponseUsage(value.nativeLatestResponseUsage) }
      : {}),
    ...(value.nativeResponseMetrics !== undefined
      ? { nativeResponseMetrics: parseNativeResponseMetrics(value.nativeResponseMetrics) }
      : {})
  };
}

function optionalNonNegativeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeNativeCapabilitiesSummary(value: unknown): OpenAIResponsesNativeCapabilities {
  const record = isRecord(value) ? value : {};
  return {
    asyncTools: record.asyncTools === true,
    steering: record.steering === true,
    reasoningUpdates: record.reasoningUpdates === true,
    multiplexing: record.multiplexing === true,
    explicitCaching: record.explicitCaching === true
  };
}

function terminalStreamStats(
  stats: StreamStats,
  timing?: ProviderStreamTiming,
  claudeThinkingBinding?: 'drop_block' | 'strip_thinking'
): DomainRow {
  const terminal: DomainRow = { ...stats, ...(timing ?? {}), ...(claudeThinkingBinding ? { claudeThinkingBinding } : {}) };
  delete terminal.failure;
  delete terminal.lastStreamSeq;
  delete terminal.lastStreamEventAt;
  return terminal;
}

function normalizeProviderTiming(value: unknown): ProviderStreamTiming {
  if (!isRecord(value)) throw new TypeError('Provider stream timing must be an object.');
  return {
    ...(optionalTimestamp(value.providerStartedAt, 'providerStartedAt') !== undefined
      ? { providerStartedAt: optionalTimestamp(value.providerStartedAt, 'providerStartedAt') }
      : {}),
    ...(optionalTimestamp(value.firstOutputAt, 'firstOutputAt') !== undefined
      ? { firstOutputAt: optionalTimestamp(value.firstOutputAt, 'firstOutputAt') }
      : {}),
    ...(optionalTimestamp(value.completedAt, 'completedAt') !== undefined
      ? { completedAt: optionalTimestamp(value.completedAt, 'completedAt') }
      : {}),
    ...(optionalTimestamp(value.streamOutputDurationMs, 'streamOutputDurationMs', true) !== undefined
      ? { streamOutputDurationMs: optionalTimestamp(value.streamOutputDurationMs, 'streamOutputDurationMs', true) }
      : {})
  };
}

function optionalBoundedInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new TypeError(`Provider stream ${label} must be an integer in [${minimum}, ${maximum}].`);
  }
  return value as number;
}

function domainTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function optionalDecimalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return decimalString(value, label);
}

function optionalTimestamp(value: unknown, label: string, allowZero = false): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (allowZero ? (value as number) < 0 : (value as number) <= 0)) {
    throw new TypeError(`Provider stream timing ${label} must be a ${allowZero ? 'non-negative' : 'positive'} safe integer.`);
  }
  return value as number;
}

function sameStats(left: StreamStats, right: StreamStats): boolean {
  return left.attemptSeq === right.attemptSeq
    && left.socketGeneration === right.socketGeneration
    && left.retryReason === right.retryReason
    && left.retryMaxAttempts === right.retryMaxAttempts
    && left.retryDelayMs === right.retryDelayMs
    && left.retryNotBeforeAt === right.retryNotBeforeAt
    && left.retryConfiguredDelayMs === right.retryConfiguredDelayMs
    && left.retryProviderDelayMs === right.retryProviderDelayMs
    && left.retryForced === right.retryForced;
}

function parsePlainJson(bytes: Buffer, label: string): PlainJsonValue {
  try {
    return normalizePlainJson(JSON.parse(bytes.toString('utf8')), label);
  } catch (error) {
    throw new Error(`${label} is not valid plain JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function freezeRecipeValue(value: PlainJsonValue): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.values(value).forEach(freezeRecipeValue);
  Object.freeze(value);
}

function allocatedValue(
  allocated: readonly { domain: string; id: string; column: string; value: string }[],
  domain: string,
  id: string,
  column: string
): string {
  const entry = allocated.find((candidate) =>
    candidate.domain === domain && candidate.id === id && candidate.column === column
  );
  if (!entry) throw new Error(`Missing writer allocation ${domain}.${column} for ${id}.`);
  return entry.value;
}

export function modelRequestIdFor(turnIdInput: string, idempotencyKeyInput: string): string {
  return stableId(
    'model_request',
    requireId(turnIdInput, 'turnId'),
    requireText(idempotencyKeyInput, 'idempotencyKey')
  );
}

function stableId(kind: string, ...parts: string[]): string {
  const digest = createHash('sha256')
    .update('limcode-reliable-kernel-provider\0')
    .update(kind)
    .update('\0')
    .update(parts.join('\0'))
    .digest('hex');
  return `${kind}_${digest}`;
}

function asContentObjectMetadata(row: DomainRow): ContentObjectMetadata {
  return row as ContentObjectMetadata;
}

function isTransientReason(value: unknown): value is ProviderTransientReason {
  return value === 'connection_interrupted'
    || value === 'rate_limited'
    || value === 'temporary_service_error'
    || value === 'first_semantic_timeout'
    || value === 'stream_stalled'
    || value === 'compression_timeout';
}

function isRecoverableProviderRace(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'SQLITE_CONSTRAINT_UNIQUE'
    || code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
    || code === 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
}

function isAssertionFailure(error: unknown): boolean {
  return errorCode(error) === 'RUNTIME_TRANSACTION_ASSERTION_FAILED';
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as Error & { code?: string }).code : undefined;
}

function providerConflict(message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = 'MODEL_REQUEST_IDEMPOTENCY_CONFLICT';
  return error;
}

function staleStreamError(message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = 'MODEL_STREAM_IDENTITY_STALE';
  return error;
}

function abortError(): Error {
  const error = new Error('Provider request was cancelled.');
  error.name = 'AbortError';
  return error;
}

function rows(value: unknown): DomainRow[] {
  if (!Array.isArray(value)) throw new TypeError('Repository list result must be an array.');
  return value as DomainRow[];
}

function requireRow(value: unknown, label: string): DomainRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} does not exist.`);
  return value as DomainRow;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string.`);
  return value;
}

function optionalId(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : requireId(value, label);
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${label} must be non-empty text.`);
  return value.trim();
}

function requireBigInt(value: unknown, label: string): bigint {
  if (typeof value !== 'bigint' || value < 0n) throw new TypeError(`${label} must be a non-negative SQLite INTEGER.`);
  return value;
}

function decimalBigInt(value: unknown, label: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TypeError(`${label} must be non-negative.`);
    return value;
  }
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new TypeError(`${label} must be a decimal integer string or bigint.`);
  }
  return BigInt(value);
}

function decimalString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new TypeError(`${label} must be a decimal integer string.`);
  }
  return value;
}

function normalizeModelRequestRecipe(value: PlainJsonValue, label: string): PlainJsonValue {
  if (preparedFrozenModelHandleCatalog(value)) return value;
  const normalized = normalizePlainJson(value, label);
  if (!isRecord(normalized)) throw new TypeError(`${label} must be an object.`);
  if ('attachmentCatalog' in normalized) {
    throw new TypeError(`${label} must use attachmentCatalogState, not attachmentCatalog.`);
  }
  const attachmentCatalogState = normalized.attachmentCatalogState === undefined
    ? { catalog: [], placements: [] }
    : normalizeAttachmentCatalogState(normalized.attachmentCatalogState, `${label}.attachmentCatalogState`);
  return normalizePlainJson({
    ...normalized,
    attachmentCatalogState
  }, label);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Preserve the error's classification atomically with request termination, not only its formatted string. */
function providerFailureFact(error: unknown): ProviderRequestFailureFact {
  const raw = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const message = safeProviderFailureMessage(error instanceof Error ? error.message : String(error));
  const code = typeof raw.code === 'string' ? raw.code.slice(0, 128) : undefined;
  const status = Number.isInteger(raw.status) && Number(raw.status) >= 100 && Number(raw.status) <= 599
    ? Number(raw.status) : undefined;
  const category: ProviderRequestFailureFact['category'] = error instanceof ProviderCapabilityError ? 'capability'
    : error instanceof ProviderTransientError ? 'transient'
      : error instanceof Error && (error.name === 'AbortError' || isExecutionHandoffError(error)) ? 'cancelled'
        : raw.category === 'internal' || error instanceof TypeError || code && /^(SQLITE|RUNTIME|LOCAL_EXECUTION_|MODEL_|CONTENT_)/.test(code) ? 'internal'
          : 'permanent';
  return {
    category, message,
    ...(code ? { code } : {}), ...(status === undefined ? {} : { status }),
    ...(typeof raw.reason === 'string' && raw.reason ? { reason: raw.reason.slice(0, 128) } : {}),
    ...(typeof raw.endpointKind === 'string' && raw.endpointKind ? { endpointKind: raw.endpointKind.slice(0, 128) } : {})
  };
}

export function restoredProviderRequestFailure(factInput: unknown, terminalState: string): Error {
  const fact = readProviderRequestFailure(factInput);
  return markRestoredTerminalFailure(Object.assign(new Error(fact.message), fact, { terminalState }));
}
