import type { ChatModelOverrideRecord, LlmGenerationConfigRecord, LlmRequestBodyRecord } from '../../shared/protocol';
import { DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS, canonicalLlmProviderKind, defaultMaxOutputTokensForProvider } from '../../shared/protocol';
import type { ContentAddressedStore, ContentObjectMetadata } from './contentAddressedStore';
import {
  frozenCompressionPolicy,
  frozenContextProfile,
  frozenModelSelection,
  readFrozenTurnAuthority,
  type FrozenContextProfile
} from './frozenAuthority';
import { canonicalPlainJson, normalizePlainJson, type PlainJsonValue } from './plainJson';
import { DOMAIN_REPOSITORIES } from './repositories';
import { sameBindingIdentity } from './rootAuthority';
import type { RuntimeDatabase } from './runtimeDatabase';

export interface RequestCompressionSettings {
  model: ChatModelOverrideRecord;
  modelProfile: FrozenContextProfile;
  compression: PlainJsonValue;
}

export interface RequestGenerationSettings {
  model: ChatModelOverrideRecord;
  generationConfig: LlmGenerationConfigRecord;
  requestBody: LlmRequestBodyRecord;
  thinkingControlledByBody: boolean;
}

export interface CompressionSettingsAuthority {
  loadRequestGenerationSettings?(model: ChatModelOverrideRecord, conversationId: string): Promise<RequestGenerationSettings>;
  loadRequestCompressionSettings(model: ChatModelOverrideRecord, generationConfig?: LlmGenerationConfigRecord): Promise<RequestCompressionSettings>;
}

/** 单次请求可以独立选择压缩设置；空设置引用明确表示使用本轮原配置。 */
export function applyRequestCompressionSettings(
  authority: PlainJsonValue,
  settings: PlainJsonValue | undefined
): PlainJsonValue {
  if (record(settings) && Object.prototype.hasOwnProperty.call(settings, 'requestGeneration')) {
    const generation = settings.requestGeneration;
    if (!record(authority) || !record(authority.model) || !record(generation) || !record(generation.generationConfig)
      || !sameModelSelection(generation.model, authority)) throw new Error('请求生成设置不能更换本轮模型。');
    authority = normalizePlainJson({ ...authority, model: {
      ...authority.model, generationConfig: generation.generationConfig,
      maxOutputTokens: generation.generationConfig.maxOutputTokens ?? defaultMaxOutputTokensForProvider(authority.model.provider)
        ?? DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS,
      requestBody: generation.requestBody, thinkingControlledByBody: generation.thinkingControlledByBody,
      thinkingConfig: generation.generationConfig.thinkingConfig ?? {}
    } }, '请求生成设置');
  }
  if (!record(settings) || !Object.prototype.hasOwnProperty.call(settings, 'requestCompression')) return authority;
  const selected = settings.requestCompression;
  if (!record(authority) || !record(selected) || !record(selected.modelProfile) || !record(selected.compression)) {
    throw new TypeError('请求压缩设置不完整。');
  }
  if (!sameModelSelection(selected.model, authority)) {
    throw new Error('请求压缩设置不能更换本轮的模型选择。');
  }
  const effective = normalizePlainJson({
    ...authority,
    modelProfile: { ...(record(authority.modelProfile) ? authority.modelProfile : {}), ...selected.modelProfile },
    compression: selected.compression
  }, '请求压缩设置');
  const profile = frozenContextProfile(effective);
  const enabled = selected.compression.enabled;
  const config = selected.compression.config;
  if (typeof enabled !== 'boolean' || !record(config)
    || selected.compression.methodKind !== config.kind || enabled !== (config.kind !== 'disabled')
    || selected.compression.thresholdTokens !== profile.compressionThresholdTokens) {
    throw new TypeError('请求压缩开关或阈值不一致。');
  }
  frozenCompressionPolicy(effective);
  return effective;
}

const REQUEST_SETTINGS_CACHE_LIMITS = Object.freeze({ entries: 64, bytes: 4 * 1024 * 1024 });
const MERGED_AUTHORITY_CACHE_LIMITS = Object.freeze({ entries: 64, bytes: 16 * 1024 * 1024 });

interface RequestSettingsCache {
  readonly settings: Map<string, { value: PlainJsonValue; charge: number }>;
  settingsBytes: number;
  readonly merged: Map<string, { value: Awaited<ReturnType<typeof readFrozenTurnAuthority>>; charge: number }>;
  mergedBytes: number;
  generation: number;
}
const requestSettingsCaches = new WeakMap<RuntimeDatabase, WeakMap<ContentAddressedStore, RequestSettingsCache>>();

function canCacheRequestSettings(database: RuntimeDatabase, contentStore: ContentAddressedStore): boolean {
  return !database.maintenance
    && typeof database.assertUsableBinding === 'function'
    && typeof database.onCommit === 'function'
    && typeof database.onClose === 'function'
    && Boolean(database.binding && contentStore.binding)
    && sameBindingIdentity(database.binding, contentStore.binding);
}

function requestSettingsCacheFor(database: RuntimeDatabase, contentStore: ContentAddressedStore): RequestSettingsCache {
  let stores = requestSettingsCaches.get(database);
  if (!stores) {
    stores = new WeakMap();
    requestSettingsCaches.set(database, stores);
  }
  let cache = stores.get(contentStore);
  if (!cache) {
    cache = { settings: new Map(), settingsBytes: 0, merged: new Map(), mergedBytes: 0, generation: 0 };
    const created = cache;
    const clearAll = () => {
      created.generation += 1;
      created.settings.clear();
      created.settingsBytes = 0;
      created.merged.clear();
      created.mergedBytes = 0;
    };
    database.onCommit((commit) => {
      for (const change of commit.changes) {
        if (change.kind !== 'remove') continue;
        if (change.domain === 'ContentObject' || change.domain === 'AuthoritySnapshot'
          || change.domain === 'Turn' || change.domain === 'Conversation') {
          clearAll();
          return;
        }
      }
    });
    database.onClose(() => {
      clearAll();
      requestSettingsCaches.get(database)?.delete(contentStore);
    });
    stores.set(contentStore, created);
  }
  return cache;
}

function freezeDeepPlain(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) freezeDeepPlain(child);
}

function requireNormalizedId(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

export async function readRequestSettings(
  database: RuntimeDatabase,
  contentStore: ContentAddressedStore,
  contentObjectIdInput: string
): Promise<PlainJsonValue> {
  const contentObjectId = requireNormalizedId(contentObjectIdInput, 'settingsSnapshotContentObjectId');
  if (canCacheRequestSettings(database, contentStore)) {
    const cache = requestSettingsCacheFor(database, contentStore);
    const cached = cache.settings.get(contentObjectId);
    if (cached) {
      const hitGeneration = cache.generation;
      await database.assertUsableBinding();
      if (cache.generation === hitGeneration && cache.settings.get(contentObjectId) === cached) {
        cache.settings.delete(contentObjectId);
        cache.settings.set(contentObjectId, cached);
        return cached.value;
      }
    }
    const loadGeneration = cache.generation;
    const result = await database.snapshot([DOMAIN_REPOSITORIES.domain('ContentObject').get(contentObjectId)]);
    const row = result.snapshot[0];
    if (!row || Array.isArray(row)) throw new Error('请求设置记录不存在。');
    const bytes = await contentStore.read(row as ContentObjectMetadata);
    const value = normalizePlainJson(JSON.parse(bytes.toString('utf8')), '请求设置');
    freezeDeepPlain(value);
    const charge = 256 + contentObjectId.length * 2 + bytes.byteLength * 4;
    if (cache.generation === loadGeneration && Number.isSafeInteger(charge) && charge <= REQUEST_SETTINGS_CACHE_LIMITS.bytes) {
      const old = cache.settings.get(contentObjectId);
      if (old) { cache.settings.delete(contentObjectId); cache.settingsBytes -= old.charge; }
      cache.settings.set(contentObjectId, { value, charge });
      cache.settingsBytes += charge;
      while (cache.settings.size > REQUEST_SETTINGS_CACHE_LIMITS.entries || cache.settingsBytes > REQUEST_SETTINGS_CACHE_LIMITS.bytes) {
        const oldestKey = cache.settings.keys().next().value;
        if (oldestKey === undefined) break;
        cache.settingsBytes -= cache.settings.get(oldestKey)!.charge;
        cache.settings.delete(oldestKey);
      }
    }
    return value;
  }
  const result = await database.snapshot([DOMAIN_REPOSITORIES.domain('ContentObject').get(contentObjectId)]);
  const row = result.snapshot[0];
  if (!row || Array.isArray(row)) throw new Error('请求设置记录不存在。');
  return normalizePlainJson(JSON.parse((await contentStore.read(row as ContentObjectMetadata)).toString('utf8')), '请求设置');
}

export async function readRequestTurnAuthority(
  database: RuntimeDatabase,
  contentStore: ContentAddressedStore,
  authoritySnapshotIdInput: string,
  turnIdInput?: string,
  settingsSnapshotContentObjectIdInput?: string
) {
  if (!settingsSnapshotContentObjectIdInput) {
    return readFrozenTurnAuthority(database, contentStore, authoritySnapshotIdInput, turnIdInput);
  }
  const authoritySnapshotId = requireNormalizedId(authoritySnapshotIdInput, 'authoritySnapshotId');
  const turnId = turnIdInput === undefined ? undefined : requireNormalizedId(turnIdInput, 'expectedTurnId');
  const settingsSnapshotContentObjectId = requireNormalizedId(
    settingsSnapshotContentObjectIdInput,
    'settingsSnapshotContentObjectId'
  );
  if (canCacheRequestSettings(database, contentStore)) {
    const cache = requestSettingsCacheFor(database, contentStore);
    const key = `${authoritySnapshotId}\0${settingsSnapshotContentObjectId}`;
    const cached = cache.merged.get(key);
    if (cached) {
      const hitGeneration = cache.generation;
      await database.assertUsableBinding();
      if (cache.generation === hitGeneration && cache.merged.get(key) === cached) {
        cache.merged.delete(key);
        cache.merged.set(key, cached);
        if (turnId !== undefined && cached.value.turnId !== turnId) {
          throw new Error('AuthoritySnapshot belongs to another Turn.');
        }
        return cached.value;
      }
    }
    const loadGeneration = cache.generation;
    const [frozen, settings] = await Promise.all([
      readFrozenTurnAuthority(database, contentStore, authoritySnapshotId, turnId),
      readRequestSettings(database, contentStore, settingsSnapshotContentObjectId)
    ]);
    const document = applyRequestCompressionSettings(frozen.document, settings);
    freezeDeepPlain(document);
    const merged = Object.freeze({ ...frozen, document });
    const charge = 512 + key.length * 2 + (cache.settings.get(settingsSnapshotContentObjectId)?.charge ?? 4096) * 2;
    if (cache.generation === loadGeneration && Number.isSafeInteger(charge) && charge <= MERGED_AUTHORITY_CACHE_LIMITS.bytes) {
      const old = cache.merged.get(key);
      if (old) { cache.merged.delete(key); cache.mergedBytes -= old.charge; }
      cache.merged.set(key, { value: merged, charge });
      cache.mergedBytes += charge;
      while (cache.merged.size > MERGED_AUTHORITY_CACHE_LIMITS.entries || cache.mergedBytes > MERGED_AUTHORITY_CACHE_LIMITS.bytes) {
        const oldestKey = cache.merged.keys().next().value;
        if (oldestKey === undefined) break;
        cache.mergedBytes -= cache.merged.get(oldestKey)!.charge;
        cache.merged.delete(oldestKey);
      }
    }
    return merged;
  }
  const frozen = await readFrozenTurnAuthority(database, contentStore, authoritySnapshotId, turnId);
  const settings = await readRequestSettings(database, contentStore, settingsSnapshotContentObjectId);
  return { ...frozen, document: applyRequestCompressionSettings(frozen.document, settings) };
}

/**
 * 两边都先规范化再比较：升级前冻结的请求设置快照里仍是原 DeepSeek 渠道类型（'deepseek'），
 * 而 frozenModelSelection 已把它读作 OpenAI 兼容。
 */
function sameModelSelection(value: PlainJsonValue | undefined, authority: PlainJsonValue): boolean {
  if (!record(value)) return false;
  const provider = canonicalLlmProviderKind(value.provider);
  const selection = provider ? { ...value, provider } : value;
  return canonicalPlainJson(selection) === canonicalPlainJson(frozenModelSelection(authority));
}

function record(value: unknown): value is { [key: string]: PlainJsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
