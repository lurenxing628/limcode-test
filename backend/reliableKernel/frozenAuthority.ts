import { ContentAddressedStore, type ContentObjectMetadata } from './contentAddressedStore';
import { normalizePlainJson, type PlainJsonValue } from './plainJson';
import { DOMAIN_REPOSITORIES, type DomainRow } from './repositories';
import { sameBindingIdentity } from './rootAuthority';
import { RuntimeDatabase } from './runtimeDatabase';
import type { FrozenWorkEnvironmentBoundaryPolicy } from './workEnvironmentBoundary';
import { requireSkillSourceConfigs } from '../world/modules/skill/policy';
import { MAX_LLM_RETRY_DELAY_SECONDS, canonicalLlmProviderKind } from '../../shared/protocol';
import type { ChatModelOverrideRecord, LlmCompressionConfigRecord, LlmProviderKind, SkillPolicyRecord } from '../../shared/protocol';
import type {
  CompressionExecutionPlan,
  ModelCapabilitySnapshot,
  ResolvedSummaryReasoning
} from '../../shared/modelCapabilities';

export interface FrozenContextProfile {
  contextWindowTokens: number;
  compressionThresholdTokens: number;
  tokenEstimator: {
    kind: 'utf8-bytes-ceil';
    bytesPerToken: number;
  };
}

export interface FrozenTurnAuthority {
  snapshot: DomainRow;
  turn: DomainRow;
  document: PlainJsonValue;
  turnId: string;
  conversationId: string;
}

export interface FrozenProviderRetryPolicy {
  /** Explicit opt-in: retry provider errors with local timing, ignoring server delay hints. */
  forceAllErrors?: boolean;
  enabled: boolean;
  /** Number of retries after the original Provider attempt. */
  maxRetries: number;
  /** Fixed wait before each retry; 0 keeps the kernel automatic exponential backoff. */
  retryDelayMs: number;
}

export interface FrozenCompressionPolicy {
  enabled: boolean;
  methodKind: LlmCompressionConfigRecord['kind'];
  config: LlmCompressionConfigRecord;
  triggerMode: LlmCompressionConfigRecord['trigger']['mode'];
  thresholdTokens: number;
  executionPlan: CompressionExecutionPlan;
  provider: {
    providerConfigId: string;
    provider: LlmProviderKind;
    modelId: string;
    contextWindowTokens: number;
    maxOutputTokens: number;
    capabilities: ModelCapabilitySnapshot;
    summaryReasoning: ResolvedSummaryReasoning;
    retryPolicy: FrozenProviderRetryPolicy;
  };
}

const FROZEN_AUTHORITY_CACHE_LIMITS = Object.freeze({ entries: 64, bytes: 16 * 1024 * 1024 });
interface CachedFrozenAuthority {
  readonly value: FrozenTurnAuthority;
  readonly charge: number;
}
interface FrozenAuthorityStoreCache {
  readonly entries: Map<string, CachedFrozenAuthority>;
  readonly inFlight: Map<string, Promise<FrozenTurnAuthority>>;
  bytes: number;
  generation: number;
}
const authorityCaches = new WeakMap<RuntimeDatabase, WeakMap<ContentAddressedStore, FrozenAuthorityStoreCache>>();

function canCacheFrozenAuthority(database: RuntimeDatabase, contentStore: ContentAddressedStore): boolean {
  return !database.maintenance
    && typeof database.assertUsableBinding === 'function'
    && typeof database.onCommit === 'function'
    && typeof database.onClose === 'function'
    && Boolean(database.binding && contentStore.binding)
    && sameBindingIdentity(database.binding, contentStore.binding);
}

function authorityCacheFor(database: RuntimeDatabase, contentStore: ContentAddressedStore): FrozenAuthorityStoreCache {
  let stores = authorityCaches.get(database);
  if (!stores) {
    stores = new WeakMap();
    authorityCaches.set(database, stores);
  }
  let cache = stores.get(contentStore);
  if (!cache) {
    cache = { entries: new Map(), inFlight: new Map(), bytes: 0, generation: 0 };
    const created = cache;
    const clear = () => {
      created.generation += 1;
      created.entries.clear();
      created.inFlight.clear();
      created.bytes = 0;
    };
    database.onCommit((commit) => {
      for (const change of commit.changes) {
        if (change.kind !== 'remove') continue;
        if (change.domain === 'AuthoritySnapshot') {
          created.generation += 1;
          const old = created.entries.get(change.id);
          if (old) {
            created.entries.delete(change.id);
            created.bytes -= old.charge;
          }
          created.inFlight.delete(change.id);
        } else if (change.domain === 'Turn' || change.domain === 'Conversation' || change.domain === 'ContentObject') {
          clear();
          return;
        }
      }
    });
    database.onClose(() => {
      clear();
      authorityCaches.get(database)?.delete(contentStore);
    });
    stores.set(contentStore, created);
  }
  return cache;
}

function rememberFrozenAuthority(
  cache: FrozenAuthorityStoreCache,
  snapshotId: string,
  value: FrozenTurnAuthority,
  byteLength: number
): void {
  const charge = 512 + snapshotId.length * 2 + byteLength * 4;
  const old = cache.entries.get(snapshotId);
  if (old) {
    cache.entries.delete(snapshotId);
    cache.bytes -= old.charge;
  }
  if (!Number.isSafeInteger(charge) || charge > FROZEN_AUTHORITY_CACHE_LIMITS.bytes) return;
  cache.entries.set(snapshotId, { value, charge });
  cache.bytes += charge;
  while (cache.entries.size > FROZEN_AUTHORITY_CACHE_LIMITS.entries || cache.bytes > FROZEN_AUTHORITY_CACHE_LIMITS.bytes) {
    const oldestKey = cache.entries.keys().next().value;
    if (oldestKey === undefined) break;
    cache.bytes -= cache.entries.get(oldestKey)!.charge;
    cache.entries.delete(oldestKey);
  }
}

function freezeDeepValue(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) freezeDeepValue(child);
}

async function loadFrozenTurnAuthority(
  database: RuntimeDatabase,
  contentStore: ContentAddressedStore,
  snapshotId: string,
  expectedTurnId?: string
): Promise<{ authority: FrozenTurnAuthority; byteLength: number }> {
  const snapshotRead = await database.snapshot([
    DOMAIN_REPOSITORIES.domain('AuthoritySnapshot').get(snapshotId)
  ]);
  const snapshot = requireRow(snapshotRead.snapshot[0], `AuthoritySnapshot ${snapshotId}`);
  const turnId = requireId(snapshot.turn_id, 'AuthoritySnapshot.turn_id');
  if (expectedTurnId !== undefined && turnId !== requireId(expectedTurnId, 'expectedTurnId')) {
    throw new Error('AuthoritySnapshot belongs to another Turn.');
  }
  const linked = await database.snapshot([
    DOMAIN_REPOSITORIES.domain('ContentObject').get(requireId(
      snapshot.content_object_id,
      'AuthoritySnapshot.content_object_id'
    )),
    DOMAIN_REPOSITORIES.domain('Turn').get(turnId)
  ]);
  const contentObject = requireRow(linked.snapshot[0], `AuthoritySnapshot ${snapshotId} ContentObject`);
  const turn = requireRow(linked.snapshot[1], `Turn ${turnId}`);
  const bytes = await contentStore.read(contentObject as ContentObjectMetadata);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(
      `AuthoritySnapshot ${snapshotId} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const authority: FrozenTurnAuthority = {
    snapshot,
    turn,
    document: normalizePlainJson(parsed, `AuthoritySnapshot ${snapshotId}`),
    turnId,
    conversationId: requireId(turn.conversation_id, 'Turn.conversation_id')
  };
  return { authority, byteLength: bytes.byteLength };
}

export async function readFrozenTurnAuthority(
  database: RuntimeDatabase,
  contentStore: ContentAddressedStore,
  authoritySnapshotId: string,
  expectedTurnId?: string
): Promise<FrozenTurnAuthority> {
  const snapshotId = requireId(authoritySnapshotId, 'authoritySnapshotId');
  const checkedTurnId = expectedTurnId === undefined ? undefined : requireId(expectedTurnId, 'expectedTurnId');
  if (!canCacheFrozenAuthority(database, contentStore)) {
    return (await loadFrozenTurnAuthority(database, contentStore, snapshotId, checkedTurnId)).authority;
  }
  const cache = authorityCacheFor(database, contentStore);
  const cached = cache.entries.get(snapshotId);
  if (cached) {
    const hitGeneration = cache.generation;
    await database.assertUsableBinding();
    if (cache.generation === hitGeneration && cache.entries.get(snapshotId) === cached) {
      cache.entries.delete(snapshotId);
      cache.entries.set(snapshotId, cached);
      if (checkedTurnId !== undefined && cached.value.turnId !== checkedTurnId) {
        throw new Error('AuthoritySnapshot belongs to another Turn.');
      }
      return cached.value;
    }
  }
  let pending = cache.inFlight.get(snapshotId);
  if (!pending) {
    const loadGeneration = cache.generation;
    pending = (async () => {
      const { authority, byteLength } = await loadFrozenTurnAuthority(database, contentStore, snapshotId);
      freezeDeepValue(authority.document);
      Object.freeze(authority.snapshot);
      Object.freeze(authority.turn);
      Object.freeze(authority);
      if (cache.generation === loadGeneration) {
        rememberFrozenAuthority(cache, snapshotId, authority, byteLength);
      }
      return authority;
    })();
    cache.inFlight.set(snapshotId, pending);
    void pending.finally(() => {
      if (cache.inFlight.get(snapshotId) === pending) cache.inFlight.delete(snapshotId);
    }).catch(() => undefined);
  }
  const authority = await pending;
  if (checkedTurnId !== undefined && authority.turnId !== checkedTurnId) {
    throw new Error('AuthoritySnapshot belongs to another Turn.');
  }
  return authority;
}

export function frozenInteractionAutoApproval(
  document: PlainJsonValue,
  toolName: 'ask_user' | 'submit_plan'
): boolean {
  if (!isRecord(document) || !isRecord(document.toolPolicy)) return false;
  const policy = document.toolPolicy;
  if (!Array.isArray(policy.allowedTools) || !policy.allowedTools.includes(toolName) || !isRecord(policy.toolConfigs)) {
    return false;
  }
  const tool = policy.toolConfigs[toolName];
  return isRecord(tool) && isRecord(tool.config) && tool.config.autoApprove === true;
}

/**
 * The skill settings frozen in one AuthoritySnapshot. Absent means every skill is on (skills are
 * opt-out); a malformed value throws. Listing skills to the model and loading one both use this.
 */
export function frozenSkillPolicy(document: PlainJsonValue): Pick<SkillPolicyRecord, 'sourceConfigs'> | undefined {
  if (!isRecord(document)) throw new TypeError('AuthoritySnapshot must be an object.');
  if (document.skillPolicy === undefined || document.skillPolicy === null) return undefined;
  if (!isRecord(document.skillPolicy)) throw new TypeError('AuthoritySnapshot.skillPolicy must be an object.');
  const sourceConfigs = document.skillPolicy.sourceConfigs;
  if (sourceConfigs === undefined || sourceConfigs === null) return {};
  return { sourceConfigs: requireSkillSourceConfigs(sourceConfigs, 'AuthoritySnapshot.skillPolicy.sourceConfigs') };
}

export function frozenModelIdentity(document: PlainJsonValue): { providerId: string; modelId: string } {
  if (!isRecord(document) || !isRecord(document.model)) {
    throw new Error('AuthoritySnapshot is missing frozen model identity.');
  }
  return {
    providerId: requireText(document.model.providerConfigId, 'AuthoritySnapshot.model.providerConfigId'),
    modelId: requireText(document.model.modelId, 'AuthoritySnapshot.model.modelId')
  };
}

/** Exact effective provider/model selection frozen for one Turn. */
export function frozenModelSelection(document: PlainJsonValue): ChatModelOverrideRecord {
  if (!isRecord(document) || !isRecord(document.model)) {
    throw new Error('AuthoritySnapshot is missing frozen model selection.');
  }
  // 历史回合冻结的 'deepseek' 读作 OpenAI 兼容，与迁移后的渠道配置一致。
  const provider = canonicalLlmProviderKind(document.model.provider);
  if (!provider) throw new Error('AuthoritySnapshot.model.provider is invalid.');
  return {
    providerConfigId: requireText(
      document.model.providerConfigId,
      'AuthoritySnapshot.model.providerConfigId'
    ),
    provider,
    model: requireText(document.model.modelId, 'AuthoritySnapshot.model.modelId')
  };
}

/**
 * Retry authority is frozen with the Turn. Legacy snapshots predate this field and retain their
 * original one-retry contract instead of inheriting mutable live settings.
 */
export function frozenProviderRetryPolicy(document: PlainJsonValue): FrozenProviderRetryPolicy {
  if (!isRecord(document) || !isRecord(document.model)) {
    throw new Error('AuthoritySnapshot is missing frozen model retry authority.');
  }
  return normalizeFrozenRetryPolicy(
    document.model.retryPolicy,
    'model.retryPolicy',
    { enabled: true, maxRetries: 1, retryDelayMs: 0 }
  );
}

export function frozenContextProfile(document: PlainJsonValue): FrozenContextProfile {
  if (!isRecord(document) || !isRecord(document.modelProfile)) {
    throw new Error('AuthoritySnapshot is missing frozen modelProfile context settings.');
  }
  const threshold = document.modelProfile.compressionThresholdTokens;
  const contextWindow = document.modelProfile.contextWindowTokens;
  const estimator = document.modelProfile.tokenEstimator;
  if (!Number.isSafeInteger(threshold) || (threshold as number) <= 0) {
    throw new Error('Frozen modelProfile.compressionThresholdTokens must be a positive integer.');
  }
  if (!Number.isSafeInteger(contextWindow) || (contextWindow as number) <= 0) {
    throw new Error('Frozen modelProfile.contextWindowTokens must be a positive integer.');
  }
  if ((threshold as number) > (contextWindow as number)) {
    throw new Error('Frozen modelProfile.compressionThresholdTokens cannot exceed contextWindowTokens.');
  }
  if (
    !isRecord(estimator)
    || estimator.kind !== 'utf8-bytes-ceil'
    || !Number.isSafeInteger(estimator.bytesPerToken)
    || (estimator.bytesPerToken as number) <= 0
  ) throw new Error('Frozen modelProfile token estimator is unsupported or incomplete.');
  return {
    contextWindowTokens: contextWindow as number,
    compressionThresholdTokens: threshold as number,
    tokenEstimator: {
      kind: 'utf8-bytes-ceil',
      bytesPerToken: estimator.bytesPerToken as number
    }
  };
}

/** 解析已固定的有效配置；新请求可由独立请求设置覆盖压缩部分，重放不读当前配置。 */
export function frozenCompressionPolicy(document: PlainJsonValue): FrozenCompressionPolicy | undefined {
  if (!isRecord(document) || !isRecord(document.compression)) return undefined;
  const compression = document.compression;
  if (compression.enabled !== true) return undefined;
  const config = compression.config;
  const provider = compression.provider;
  if (!isRecord(config) || !isRecord(provider)) {
    throw new Error('AuthoritySnapshot compression policy is incomplete.');
  }
  const methodKind = requireCompressionKind(compression.methodKind);
  if (config.kind !== methodKind) throw new Error('Frozen compression method/config kind mismatch.');
  const trigger = config.trigger;
  if (!isRecord(trigger) || (trigger.mode !== 'manual' && trigger.mode !== 'token_threshold')) {
    throw new Error('Frozen compression trigger is invalid.');
  }
  const thresholdTokens = positiveSafeInteger(compression.thresholdTokens, 'compression.thresholdTokens');
  const providerKind = canonicalLlmProviderKind(provider.provider);
  if (!providerKind) throw new Error('Frozen compression provider kind is invalid.');
  const executionPlan = requireCompressionExecutionPlan(compression.executionPlan, methodKind);
  const capabilities = requireModelCapabilities(provider.capabilities, providerKind);
  const summaryReasoning = requireSummaryReasoning(provider.summaryReasoning);
  return {
    enabled: true,
    methodKind,
    config: normalizePlainJson(config, 'AuthoritySnapshot.compression.config') as unknown as LlmCompressionConfigRecord,
    triggerMode: trigger.mode,
    thresholdTokens,
    executionPlan,
    provider: {
      providerConfigId: requireText(provider.providerConfigId, 'AuthoritySnapshot.compression.provider.providerConfigId'),
      provider: providerKind,
      modelId: requireText(provider.modelId, 'AuthoritySnapshot.compression.provider.modelId'),
      contextWindowTokens: positiveSafeInteger(
        provider.contextWindowTokens,
        'compression.provider.contextWindowTokens'
      ),
      maxOutputTokens: positiveSafeInteger(
        provider.maxOutputTokens,
        'compression.provider.maxOutputTokens'
      ),
      capabilities,
      summaryReasoning,
      retryPolicy: normalizeFrozenRetryPolicy(
        provider.retryPolicy,
        'compression.provider.retryPolicy',
        { enabled: true, maxRetries: 1, retryDelayMs: 0 }
      )
    }
  };
}

/**
 * Work-environment boundary frozen with the Turn. Legacy snapshots predate this field and impose
 * no inherited boundary on child executions.
 */
export function frozenWorkEnvironmentPolicy(document: PlainJsonValue): FrozenWorkEnvironmentBoundaryPolicy | undefined {
  if (!isRecord(document) || document.workEnvironmentPolicy === undefined || document.workEnvironmentPolicy === null) {
    return undefined;
  }
  const policy = document.workEnvironmentPolicy;
  if (!isRecord(policy) || typeof policy.enabled !== 'boolean' || !Array.isArray(policy.allowedWorkEnvironmentIds)) {
    throw new Error('AuthoritySnapshot workEnvironmentPolicy is incomplete.');
  }
  if (policy.defaultWorkEnvironmentId !== null && typeof policy.defaultWorkEnvironmentId !== 'string') {
    throw new Error('AuthoritySnapshot workEnvironmentPolicy.defaultWorkEnvironmentId is invalid.');
  }
  return {
    enabled: policy.enabled,
    allowedWorkEnvironmentIds: policy.allowedWorkEnvironmentIds.map((value) =>
      requireId(value, 'workEnvironmentPolicy.allowedWorkEnvironmentIds')
    ),
    defaultWorkEnvironmentId: policy.defaultWorkEnvironmentId as string | null
  };
}

function normalizeFrozenRetryPolicy(
  value: unknown,
  label: string,
  legacy: FrozenProviderRetryPolicy
): FrozenProviderRetryPolicy {
  if (value === undefined) return legacy;
  if (!isRecord(value) || typeof value.enabled !== 'boolean') {
    throw new Error(`Frozen ${label} must contain enabled and maxRetries.`);
  }
  const maxRetries = nonNegativeSafeInteger(value.maxRetries, `${label}.maxRetries`);
  if (maxRetries > 10) throw new Error(`Frozen ${label}.maxRetries exceeds the reliable limit.`);
  if (value.enabled !== (maxRetries > 0)) {
    throw new Error(`Frozen ${label}.enabled must exactly match whether maxRetries is non-zero.`);
  }
  const retryDelayMs = value.retryDelayMs === undefined
    ? legacy.retryDelayMs
    : nonNegativeSafeInteger(value.retryDelayMs, `${label}.retryDelayMs`);
  if (retryDelayMs > MAX_LLM_RETRY_DELAY_SECONDS * 1_000) {
    throw new Error(`Frozen ${label}.retryDelayMs exceeds the reliable limit.`);
  }
  return { enabled: value.enabled, maxRetries, retryDelayMs,
    ...(value.forceAllErrors === true ? { forceAllErrors: true } : {}) };
}

function requireCompressionKind(value: unknown): LlmCompressionConfigRecord['kind'] {
  if (!['disabled', 'auto', 'provider_native', 'llm_summary', 'segmented_summary', 'deterministic_summary', 'manual_summary'].includes(String(value))) {
    throw new Error(`Unsupported frozen compression method: ${String(value)}.`);
  }
  return value as LlmCompressionConfigRecord['kind'];
}

function requireCompressionExecutionPlan(
  value: unknown,
  strategy: LlmCompressionConfigRecord['kind']
): CompressionExecutionPlan {
  if (!isRecord(value) || value.strategy !== strategy || !Array.isArray(value.attempts)
    || typeof value.continueUncompressedIfFits !== 'boolean' || !isRecord(value.nativeCapability)) {
    throw new Error('Frozen compression execution plan is incomplete.');
  }
  for (const attempt of value.attempts) {
    if (!isRecord(attempt)
      || !['provider_native', 'llm_summary', 'segmented_summary', 'deterministic_summary', 'manual_summary'].includes(String(attempt.methodKind))) {
      throw new Error('Frozen compression execution plan contains an unsupported attempt.');
    }
    if (attempt.methodKind === 'provider_native'
      && attempt.nativeKind !== 'openai_responses'
      && attempt.nativeKind !== 'anthropic_messages') {
      throw new Error('Frozen native compression attempt is missing its Provider adapter kind.');
    }
  }
  return normalizePlainJson(value, 'AuthoritySnapshot.compression.executionPlan') as unknown as CompressionExecutionPlan;
}

function requireModelCapabilities(value: unknown, provider: LlmProviderKind): ModelCapabilitySnapshot {
  if (!isRecord(value) || canonicalLlmProviderKind(value.providerKind) !== provider || !isRecord(value.reasoning)
    || !isRecord(value.nativeCompaction) || typeof value.modelId !== 'string'
    || typeof value.endpointFingerprint !== 'string' || typeof value.source !== 'string') {
    throw new Error('Frozen compression Provider capability snapshot is incomplete.');
  }
  const snapshot = normalizePlainJson(value, 'AuthoritySnapshot.compression.provider.capabilities') as unknown as ModelCapabilitySnapshot;
  return snapshot.providerKind === provider ? snapshot : { ...snapshot, providerKind: provider };
}

function requireSummaryReasoning(value: unknown): ResolvedSummaryReasoning {
  if (!isRecord(value) || typeof value.intent !== 'string' || typeof value.status !== 'string'
    || typeof value.description !== 'string') {
    throw new Error('Frozen compression summary reasoning plan is incomplete.');
  }
  return normalizePlainJson(value, 'AuthoritySnapshot.compression.provider.summaryReasoning') as unknown as ResolvedSummaryReasoning;
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`Frozen ${label} must be positive.`);
  return value as number;
}

function nonNegativeSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`Frozen ${label} must be non-negative.`);
  return value as number;
}

function requireRow(value: unknown, label: string): DomainRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} does not exist.`);
  return value as DomainRow;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string.`);
  return value;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${label} must be non-empty.`);
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
