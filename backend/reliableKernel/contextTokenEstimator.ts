import { modelRequestObservedUsage } from '../../shared/modelRequestMeasurement';
import { logicalMessageContentType } from './logicalMessageContent';
import { needsSingleResponseMeasurement } from './singleResponseMeasurement';
import { providerRequestToolDefinitions } from './frozenToolDefinitions';
import type { ReliableAgentToolDefinition } from './agentLoop';
import type { MessageContent } from '../../shared/protocol';
import type { AttachmentCatalogState } from './attachmentCatalog';
import { AttachmentCatalogProjection, type PreparedAttachmentCatalogProjection } from './attachmentCatalogProjection';
import { ConversationAttachmentHandleRegistry, type ConversationAttachmentHandleProjection } from './conversationAttachmentHandles';
import { ContentAddressedStore } from './contentAddressedStore';
import {
  ContextSequenceControlPlane,
  type MaterializedContext,
  type MaterializedContextSegment
} from './contextSequence';
import type { PlainJsonValue } from './plainJson';
import { DOMAIN_REPOSITORIES, type DomainRow } from './repositories';
import { listAllDomainRows, recentDomainRows } from './repositoryPagination';
import { RuntimeDatabase } from './runtimeDatabase';
import { projectStoredModelFacingWindow } from './modelFacingContextProjection';
import {
  createModelHandleCatalogBuilder,
  scanContextSegmentModelHandlesBatch,
  type ModelHandleCatalog
} from './modelHandleCatalog';
import { toolAllowedByPolicy } from '../../shared/toolPolicyResolution';
import {
  canonicalizeCompressionContents,
  estimateJsonTokens,
  estimateMessageContentTokens,
  estimateMessageContentsMediaTokens,
  estimateMessageContentsTokens,
  estimateTextTokens,
  hasOpaqueProviderCompaction
} from './modelTokenEstimator';

export {
  canonicalizeCompressionContents,
  estimateJsonTokens,
  estimateMessageContentTokens,
  estimateMessageContentsMediaTokens,
  estimateMessageContentsTokens,
  estimateTextTokens,
  hasOpaqueProviderCompaction
} from './modelTokenEstimator';

/**
 * Model-visible size of a compression result, in local estimator tokens. Contents the estimator can
 * read (summary text, Claude compaction text, rendered Attachment observation state) are measured;
 * an OpenAI compaction item is ciphertext, so its share comes from the Provider's output count for
 * the compaction, converted by the Conversation's calibration ratio.
 */
export function estimateCompressionResultTokens(
  contents: readonly MessageContent[],
  providerOutputTokens: number | undefined,
  calibrationRatio = 1
): number {
  const measured = estimateMessageContentsTokens(contents);
  if (providerOutputTokens === undefined || !hasOpaqueProviderCompaction(contents)) return measured;
  const ratio = Number.isFinite(calibrationRatio) && calibrationRatio >= 1 ? calibrationRatio : 1;
  return safeTokenCount(measured + Math.floor(providerOutputTokens / ratio), 'compression result estimate');
}

const CONTENT_TYPE_MESSAGE = 'application/vnd.limcode.message+json';
const CONTENT_TYPE_TOOL_PAIR = 'application/vnd.limcode.context-tool-pair+json';
const CONTENT_TYPE_COMPRESSION = 'application/vnd.limcode.compression-contents+json';
const MESSAGE_OVERHEAD_TOKENS = 4;
const FUNCTION_OVERHEAD_TOKENS = 4;

export type ReliableContextTokenEstimateSource =
  | 'provider-observed-delta'
  | 'compression-output'
  | 'semantic';

export interface ReliableContextTokenEstimate {
  estimatedTokens: number;
  source: ReliableContextTokenEstimateSource;
  conversationId: string;
  observedPromptTokens?: number;
  observedModelRequestId?: string;
  coveredSegmentCount: number;
}

interface ObservedPrefixAnchor {
  promptTokens: number;
  modelRequestId: string;
  coveredSegmentCount: number;
  outputSegmentIndex?: number;
  totalTokens?: number;
}

type ContextTokenEstimateSegment = Omit<MaterializedContextSegment, 'content'> & { content: Buffer | string };
export type ContextTokenEstimateSource = Pick<MaterializedContext, 'root'> & {
  segments: ContextTokenEstimateSegment[];
  preparedAttachments?: {
    conversationId: string;
    segmentCount: number;
    projection: PreparedAttachmentCatalogProjection;
    handles: ConversationAttachmentHandleProjection;
  };
};

function estimateSegmentText(segment: ContextTokenEstimateSegment): string {
  return typeof segment.content === 'string' ? segment.content : segment.content.toString('utf8');
}

/**
 * Provider-aligned Context accounting.
 *
 * ContextSequence stores durable replay envelopes. Those bytes are deliberately not the provider
 * token stream: they can contain base64 attachments, duplicate convenience fields and source facts
 * that materialization later drops. This estimator therefore works on the materialized semantic
 * parts and, when possible, anchors the prefix to a provider-observed prompt/total token count.
 */
const ROOT_SEGMENT_IDS_CACHE_MAX_ENTRIES = 128;
const PREFIX_PROJECTION_CACHE_MAX_ENTRIES = 64;

interface CachedWindowProjection {
  readonly fullProjected: number;
  readonly discoveredTargetKeys: ReadonlySet<string>;
  readonly discoveredCatalog: ModelHandleCatalog;
}

export class ReliableContextTokenEstimator {
  private readonly context: ContextSequenceControlPlane;
  private readonly attachmentCatalog: AttachmentCatalogProjection;
  private readonly attachmentHandles: ConversationAttachmentHandleRegistry;
  private readonly rootSegmentIdsCache = new Map<string, readonly string[]>();
  private readonly prefixProjectionCache = new Map<string, CachedWindowProjection>();

  public constructor(
    private readonly database: RuntimeDatabase,
    contentStore: ContentAddressedStore
  ) {
    this.context = new ContextSequenceControlPlane(database, contentStore);
    this.attachmentCatalog = new AttachmentCatalogProjection(database);
    this.attachmentHandles = new ConversationAttachmentHandleRegistry(database, { contentStore });
    if (!database.maintenance && typeof database.onCommit === 'function' && typeof database.onClose === 'function') {
      database.onCommit((commit) => {
        for (const change of commit.changes) {
          if (change.kind !== 'remove') continue;
          if (change.domain === 'ContextSequenceRoot'
            || change.domain === 'ContextSequenceNode'
            || change.domain === 'ContextSegment') {
            this.rootSegmentIdsCache.clear();
            this.prefixProjectionCache.clear();
            return;
          }
        }
      });
      database.onClose(() => {
        this.rootSegmentIdsCache.clear();
        this.prefixProjectionCache.clear();
        this.observedRequestAnchors.clear();
      });
    }
  }

  public async estimateRoot(rootIdInput: string, prepared?: ContextTokenEstimateSource): Promise<ReliableContextTokenEstimate> {
    const rootId = requireId(rootIdInput, 'rootId');
    if (prepared && prepared.root.id !== rootId) throw new Error('Prepared token estimate differs from the selected Context root.');
    const materialized = prepared ?? await this.context.materialize(rootId);
    return (await this.estimateMaterializedRoot(materialized)).full;
  }

  /** Estimates the exact projected prefix while preserving any full-root Provider usage anchor. */
  public async estimateRootPrefix(rootIdInput: string, segmentCountInput: number): Promise<number> {
    const rootId = requireId(rootIdInput, 'rootId');
    const materialized = await this.context.materialize(rootId);
    const segmentCount = requireSegmentCount(segmentCountInput, materialized.segments.length);
    return (await this.estimateMaterializedRoot(materialized, segmentCount)).prefixTokens;
  }

  /** Context bytes and attachment facts are shared only within this public estimator call. */
  private async estimateMaterializedRoot(
    materialized: ContextTokenEstimateSource,
    requestedPrefix = materialized.segments.length
  ): Promise<{ full: ReliableContextTokenEstimate; prefixTokens: number }> {
    const conversationId = requireId(materialized.root.conversation_id, 'ContextSequenceRoot.conversation_id');
    // Resolve history first, then take the call's fresh attachment relationship view. Preserve the
    // earlier full-validation error precedence if read-only anchor discovery encounters corruption.
    let anchor: ObservedPrefixAnchor | null = null;
    let discoveryFailure: { error: unknown } | undefined;
    try {
      anchor = await this.findObservedPrefix(conversationId, materialized.segments);
    } catch (error) {
      discoveryFailure = { error };
    }
    const reusableAttachments = materialized.preparedAttachments
      && materialized.preparedAttachments.conversationId === conversationId
      && materialized.preparedAttachments.segmentCount === materialized.segments.length
      ? materialized.preparedAttachments
      : undefined;
    const attachments = reusableAttachments
      ? reusableAttachments.projection
      : await this.attachmentCatalog.prepare(
          conversationId,
          materialized.segments.map((segment) => ({ segmentId: segment.segmentId }))
        );
    const fullAttachmentState = reusableAttachments
      ? attachments.projectRange(0, materialized.segments.length)
      : attachments.projectState();
    const modelHandleCatalog = reusableAttachments
      ? selectPreparedAttachmentHandles(reusableAttachments.handles, fullAttachmentState)
        ?? await this.attachmentHandles.ensure(conversationId, fullAttachmentState.catalog)
      : await this.attachmentHandles.ensure(conversationId, fullAttachmentState.catalog);
    const fullProjected = this.estimateWindowProjectedTokens(
      materialized.segments,
      fullAttachmentState,
      modelHandleCatalog,
      anchor,
      attachments
    );
    const compressed = compressionEstimate(materialized.segments);
    if (discoveryFailure) throw discoveryFailure.error;
    const full = anchor
      ? this.estimateObservedPrefix(conversationId, materialized.segments, fullProjected, anchor, attachments, modelHandleCatalog)
      : {
          estimatedTokens: fullProjected,
          source: compressed ? 'compression-output' as const : 'semantic' as const,
          conversationId,
          coveredSegmentCount: materialized.segments.length
        };
    if (requestedPrefix === materialized.segments.length) {
      return { full, prefixTokens: full.estimatedTokens };
    }
    const prefixProjected = estimateMaterializedContextTokens(
      materialized.segments.slice(0, requestedPrefix),
      attachments.projectRange(0, requestedPrefix),
      modelHandleCatalog
    );
    return {
      full,
      prefixTokens: Math.max(0, full.estimatedTokens - Math.max(0, fullProjected - prefixProjected))
    };
  }

  private readonly observedRequestAnchors = new Map<string, { rootId: string; outputSegmentId: string }>();

  private estimateObservedPrefix(
    conversationId: string,
    current: readonly ContextTokenEstimateSegment[],
    currentProjected: number,
    anchor: ObservedPrefixAnchor,
    attachments: PreparedAttachmentCatalogProjection,
    modelHandleCatalog: ModelHandleCatalog
  ): ReliableContextTokenEstimate {
    let anchoredTokens = anchor.promptTokens;
    if (anchor.outputSegmentIndex !== undefined) {
      const index = anchor.outputSegmentIndex;
      anchoredTokens = anchor.totalTokens ?? (anchor.promptTokens + estimateMaterializedContextTokens(
        [current[index]],
        attachments.projectRange(index, index + 1),
        modelHandleCatalog
      ));
    }
    // The full window has already been validated and projected with this call's attachment facts.
    // When the suffix past `anchor.coveredSegmentCount` contains no `tool_pair` segments, the
    // 3-batch tool recency horizon in the covered prefix is unchanged, so projecting only the tiny
    // suffix (`O(delta)`) is bit-for-bit identical to `currentProjected - coveredProjected`.
    const suffixStart = anchor.coveredSegmentCount;
    let deltaProjected = 0;
    if (suffixStart < current.length) {
      let suffixHasToolPair = false;
      for (let i = suffixStart; i < current.length; i += 1) {
        if (current[i]?.segmentKind === 'tool_pair') {
          suffixHasToolPair = true;
          break;
        }
      }
      if (!suffixHasToolPair) {
        deltaProjected = estimateMaterializedContextTokens(
          current.slice(suffixStart),
          attachments.projectRange(suffixStart, current.length),
          modelHandleCatalog
        );
      } else {
        const coveredProjected = this.estimateCoveredPrefixProjectedTokens(
          current,
          suffixStart,
          anchor,
          attachments,
          modelHandleCatalog
        );
        deltaProjected = Math.max(0, currentProjected - coveredProjected);
      }
    }
    const estimatedTokens = anchoredTokens + deltaProjected;
    return {
      estimatedTokens: safeTokenCount(estimatedTokens, 'provider-observed Context estimate'),
      source: 'provider-observed-delta',
      conversationId,
      observedPromptTokens: anchor.promptTokens,
      observedModelRequestId: anchor.modelRequestId,
      coveredSegmentCount: anchor.coveredSegmentCount
    };
  }

  private async findObservedPrefix(
    conversationId: string,
    current: readonly ContextTokenEstimateSegment[]
  ): Promise<ObservedPrefixAnchor | null> {
    // Stable creation/sequence indexes give the actual latest request, independent of later
    // status/usage updates. Stop at its usable prefix instead of loading and sorting all history.
    for await (const turn of recentDomainRows(this.database, 'Turn', { conversation_id: conversationId }, 'created_at')) {
      for await (const request of recentDomainRows(this.database, 'ModelRequest', {
        turn_id: requireId(turn.id, 'Turn.id'), status: 'terminal', terminal_state: 'completed'
      }, 'request_seq')) {
        const measurement = needsSingleResponseMeasurement(request)
          ? await this.database.singleResponseMeasurement(request) : undefined;
        const observedUsage = modelRequestObservedUsage(measurement
          ? { ...request, single_response_measurement: measurement } : request);
        const calibration = nativePromptCalibration(request.stream_stats_json);
        // A native logical ModelRequest spans multiple physical responses whose usage_json is
        // cumulative billing; only the FIRST physical response's prompt count calibrates the
        // initial projection root. A native anchor without that count yields no calibration at
        // all rather than an invalid aggregate. Other providers keep the usage_json anchor.
        const input = calibration.native
          ? calibration.promptTokens
          : providerPromptTokens(observedUsage);
        if (input === undefined) continue;
        const requestId = requireId(request.id, 'ModelRequest.id');
        let cachedMeta = this.observedRequestAnchors.get(requestId);
        let rootId: string;
        let messageId: string | undefined;
        if (cachedMeta) {
          this.observedRequestAnchors.delete(requestId);
          this.observedRequestAnchors.set(requestId, cachedMeta);
          rootId = cachedMeta.rootId;
        } else {
          const related = await this.database.snapshot([
            DOMAIN_REPOSITORIES.domain('ModelRequestMessageLink').list({
              where: { model_request_id: requestId }, limit: 2
            }),
            DOMAIN_REPOSITORIES.domain('ModelContextProjection').list({
              where: { owner_kind: 'model_request', owner_id: requestId }, limit: 2
            })
          ]);
          const links = rows(related.snapshot[0]);
          const projections = rows(related.snapshot[1]);
          // Compression requests never own an assistant Message link. Excluding them is essential:
          // their usage describes the compaction call, not the ordinary model prompt shown to users.
          if (links.length === 0) continue;
          if (links.length !== 1 || projections.length !== 1) return null;
          rootId = requireId(projections[0].root_id, 'ModelContextProjection.root_id');
          messageId = requireId(links[0].message_id, 'ModelRequestMessageLink.message_id');
        }
        // Historical calibration only needs ordered segment identity and count. Immutable
        // ContextSequenceRoots keep their exact segment sequence for the lifetime of this DB.
        const projectedSegmentIds = await this.readRootSegmentIds(rootId);
        // Conversation Context is linear between explicit compression/edit operations. Once the latest
        // ordinary request is not a prefix, no older ordinary request can be a safer calibration.
        if (!isSegmentIdPrefix(projectedSegmentIds, current)) return null;

        const anchor: ObservedPrefixAnchor = {
          promptTokens: input,
          modelRequestId: requestId,
          coveredSegmentCount: projectedSegmentIds.length
        };
        const outputSegmentId = cachedMeta
          ? cachedMeta.outputSegmentId
          : await this.messageSegmentId(messageId!);
        if (!cachedMeta && outputSegmentId) {
          while (this.observedRequestAnchors.size >= 256) {
            this.observedRequestAnchors.delete(this.observedRequestAnchors.keys().next().value!);
          }
          this.observedRequestAnchors.set(requestId, { rootId, outputSegmentId });
        }
        if (outputSegmentId && current[anchor.coveredSegmentCount]?.segmentId === outputSegmentId) {
          anchor.outputSegmentIndex = anchor.coveredSegmentCount;
          anchor.totalTokens = calibration.native ? undefined : providerTotalTokens(observedUsage);
          anchor.coveredSegmentCount += 1;
        }
        return anchor;
      }
    }
    return null;
  }

  private async messageSegmentId(messageId: string): Promise<string | null> {
    const revisions = (await listAllDomainRows(this.database, 'MessageRevision', {
      message_id: messageId
    })).sort((left, right) => {
      const leftSeq = nonNegativeBigInt(left.revision_seq);
      const rightSeq = nonNegativeBigInt(right.revision_seq);
      return leftSeq < rightSeq ? -1 : leftSeq > rightSeq ? 1 : 0;
    });
    // ModelRequestMessageLink owns the original provider output Message, not a later user edit.
    const providerRevision = revisions[0];
    if (!providerRevision) return null;
    const sources = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ContextSegmentSource').list({
        where: {
          source_kind: 'message_revision',
          source_id: requireId(providerRevision.id, 'MessageRevision.id')
        },
        limit: 2
      })
    ]);
    const occurrences = rows(sources.snapshot[0]);
    return occurrences.length === 1
      ? requireId(occurrences[0].segment_id, 'ContextSegmentSource.segment_id')
      : null;
  }

  private async readRootSegmentIds(rootId: string): Promise<readonly string[]> {
    const canCache = !this.database.maintenance
      && this.context.materializeStructure === ContextSequenceControlPlane.prototype.materializeStructure;
    if (canCache) {
      const cached = this.rootSegmentIdsCache.get(rootId);
      if (cached) {
        this.rootSegmentIdsCache.delete(rootId);
        this.rootSegmentIdsCache.set(rootId, cached);
        return cached;
      }
    }
    const projected = await this.context.materializeStructure(rootId);
    const segmentIds = Object.freeze(projected.records.map((record) => requireId(record.segment.id, 'ContextSegment.id')));
    if (canCache) {
      this.rootSegmentIdsCache.set(rootId, segmentIds);
      while (this.rootSegmentIdsCache.size > ROOT_SEGMENT_IDS_CACHE_MAX_ENTRIES) {
        const oldest = this.rootSegmentIdsCache.keys().next().value;
        if (oldest === undefined) break;
        this.rootSegmentIdsCache.delete(oldest);
      }
    }
    return segmentIds;
  }

  private getCachedProjection(key: string): CachedWindowProjection | undefined {
    const cached = this.prefixProjectionCache.get(key);
    if (!cached) return undefined;
    this.prefixProjectionCache.delete(key);
    this.prefixProjectionCache.set(key, cached);
    return cached;
  }

  private putCachedProjection(key: string, value: CachedWindowProjection): void {
    if (this.database.maintenance) return;
    this.prefixProjectionCache.set(key, value);
    while (this.prefixProjectionCache.size > PREFIX_PROJECTION_CACHE_MAX_ENTRIES) {
      const oldest = this.prefixProjectionCache.keys().next().value;
      if (oldest === undefined) break;
      this.prefixProjectionCache.delete(oldest);
    }
  }

  private tryIncrementalProjection(
    segments: readonly ContextTokenEstimateSegment[],
    prefixLength: number,
    attachments: PreparedAttachmentCatalogProjection,
    modelHandleCatalog: ModelHandleCatalog
  ): CachedWindowProjection | undefined {
    if (this.database.maintenance
      || modelHandleCatalog.identityContractRevision !== undefined
      || prefixLength <= 0
      || prefixLength >= segments.length) {
      return undefined;
    }
    const boundary = segments[prefixLength];
    if (!boundary || boundary.segmentKind !== 'message' || boundary.messageRole !== 'model') {
      return undefined;
    }
    if (estimateSegmentText(boundary).includes('functionResponse')) return undefined;
    if (attachments.projectRange(prefixLength, segments.length).placements.length > 0) return undefined;
    const prefixState = attachments.projectRange(0, prefixLength);
    const prefixKey = projectedWindowCacheKey(segments.slice(0, prefixLength), prefixState, modelHandleCatalog);
    const prev = this.getCachedProjection(prefixKey);
    if (!prev) return undefined;
    const tail = segments.slice(prefixLength);
    const tailItems = new Array<{ segmentId: string; contentObjectId: string; content: string }>(tail.length);
    for (let index = 0; index < tail.length; index += 1) {
      const segment = tail[index]!;
      const text = estimateSegmentText(segment);
      if (text.includes('inlineData')) return undefined;
      tailItems[index] = {
        segmentId: segment.segmentId,
        contentObjectId: segment.contentObject.id,
        content: text
      };
    }
    const tailFacts = scanContextSegmentModelHandlesBatch(this.database, tailItems);
    for (const facts of tailFacts) {
      for (const candidate of facts.candidates) {
        if (!prev.discoveredTargetKeys.has(`${candidate.kind}\u0000${candidate.target}`)) {
          return undefined;
        }
      }
    }
    const tailProjected = estimateMaterializedContextTokens(
      tail,
      { catalog: [], placements: [] },
      prev.discoveredCatalog
    );
    return {
      fullProjected: safeTokenCount(prev.fullProjected + tailProjected, 'projected Context estimate'),
      discoveredTargetKeys: prev.discoveredTargetKeys,
      discoveredCatalog: prev.discoveredCatalog
    };
  }

  private buildCachedProjection(
    segments: readonly ContextTokenEstimateSegment[],
    attachmentState: AttachmentCatalogState,
    modelHandleCatalog: ModelHandleCatalog,
    fullProjected: number
  ): CachedWindowProjection {
    const builder = createModelHandleCatalogBuilder(modelHandleCatalog);
    const factsList = scanContextSegmentModelHandlesBatch(
      this.database,
      segments.map((segment) => ({
        segmentId: segment.segmentId,
        contentObjectId: segment.contentObject.id,
        content: typeof segment.content === 'string' ? segment.content : () => estimateSegmentText(segment)
      }))
    );
    for (const facts of factsList) {
      builder.addFacts(facts, false);
    }
    builder.add(attachmentState.catalog);
    const catalog = builder.finish();
    const discoveredTargetKeys = new Set<string>(
      catalog.entries.map((entry) => `${entry.kind}\u0000${entry.target}`)
    );
    return {
      fullProjected,
      discoveredTargetKeys,
      discoveredCatalog: { entries: catalog.entries }
    };
  }

  private estimateWindowProjectedTokens(
    segments: readonly ContextTokenEstimateSegment[],
    fullAttachmentState: AttachmentCatalogState,
    modelHandleCatalog: ModelHandleCatalog,
    anchor: ObservedPrefixAnchor | null,
    attachments: PreparedAttachmentCatalogProjection
  ): number {
    const fullKey = projectedWindowCacheKey(segments, fullAttachmentState, modelHandleCatalog);
    const cached = this.getCachedProjection(fullKey);
    if (cached) return cached.fullProjected;

    if (anchor) {
      const prefixLength = anchor.outputSegmentIndex ?? anchor.coveredSegmentCount;
      const incremental = this.tryIncrementalProjection(segments, prefixLength, attachments, modelHandleCatalog);
      if (incremental) {
        this.putCachedProjection(fullKey, incremental);
        return incremental.fullProjected;
      }
    }

    const fullProjected = estimateMaterializedContextTokens(segments, fullAttachmentState, modelHandleCatalog);
    if (!this.database.maintenance && modelHandleCatalog.identityContractRevision === undefined) {
      this.putCachedProjection(
        fullKey,
        this.buildCachedProjection(segments, fullAttachmentState, modelHandleCatalog, fullProjected)
      );
    }
    return fullProjected;
  }

  private estimateCoveredPrefixProjectedTokens(
    current: readonly ContextTokenEstimateSegment[],
    suffixStart: number,
    anchor: ObservedPrefixAnchor,
    attachments: PreparedAttachmentCatalogProjection,
    modelHandleCatalog: ModelHandleCatalog
  ): number {
    const coveredSegments = current.slice(0, suffixStart);
    const coveredState = attachments.projectRange(0, suffixStart);
    const coveredKey = projectedWindowCacheKey(coveredSegments, coveredState, modelHandleCatalog);
    const cached = this.getCachedProjection(coveredKey);
    if (cached) return cached.fullProjected;

    if (anchor.outputSegmentIndex !== undefined && suffixStart === anchor.outputSegmentIndex + 1) {
      const incremental = this.tryIncrementalProjection(
        coveredSegments,
        anchor.outputSegmentIndex,
        attachments,
        modelHandleCatalog
      );
      if (incremental) {
        this.putCachedProjection(coveredKey, incremental);
        return incremental.fullProjected;
      }
    }

    const coveredProjected = estimateMaterializedContextTokens(coveredSegments, coveredState, modelHandleCatalog);
    if (!this.database.maintenance && modelHandleCatalog.identityContractRevision === undefined) {
      this.putCachedProjection(
        coveredKey,
        this.buildCachedProjection(coveredSegments, coveredState, modelHandleCatalog, coveredProjected)
      );
    }
    return coveredProjected;
  }
}

function selectPreparedAttachmentHandles(
  handles: ConversationAttachmentHandleProjection,
  attachmentState: AttachmentCatalogState
): ModelHandleCatalog | undefined {
  if (attachmentState.catalog.length === 0) return { entries: [] };
  const byTarget = new Map(handles.entries.map((entry) => [entry.target, entry]));
  const entries = [];
  for (const item of attachmentState.catalog) {
    const entry = byTarget.get(item.attachmentId);
    if (!entry) return undefined;
    entries.push(entry);
  }
  return { entries };
}

function projectedWindowCacheKey(
  segments: readonly ContextTokenEstimateSegment[],
  attachmentState: AttachmentCatalogState,
  modelHandleCatalog: ModelHandleCatalog
): string {
  const segmentKey = segments.map((segment) => `${segment.segmentId}:${segment.contentObject.id}`).join('\u0001');
  if (attachmentState.catalog.length === 0
    && attachmentState.placements.length === 0
    && modelHandleCatalog.entries.length === 0
    && modelHandleCatalog.identityContractRevision === undefined) {
    return segmentKey;
  }
  return `${segmentKey}\u0000${JSON.stringify({
    catalog: attachmentState.catalog,
    placements: attachmentState.placements,
    handles: modelHandleCatalog.entries,
    rev: modelHandleCatalog.identityContractRevision ?? null
  })}`;
}

function isSegmentIdPrefix(
  prefixSegmentIds: readonly string[],
  current: readonly ContextTokenEstimateSegment[]
): boolean {
  if (prefixSegmentIds.length > current.length) return false;
  for (let index = 0; index < prefixSegmentIds.length; index += 1) {
    if (prefixSegmentIds[index] !== current[index]?.segmentId) return false;
  }
  return true;
}

export function estimateMaterializedContextTokens(
  segments: readonly ContextTokenEstimateSegment[],
  attachmentCatalogState: AttachmentCatalogState | unknown = { catalog: [], placements: [] },
  modelHandleCatalog: ModelHandleCatalog | unknown = { entries: [] }
): number {
  const projected = projectStoredModelFacingWindow(segments.map((segment) => ({
    segmentId: segment.segmentId,
    segmentKind: segment.segmentKind,
    messageRole: segment.messageRole,
    contentType: logicalMessageContentType(segment.contentObject.content_type),
    content: estimateSegmentText(segment)
  })), attachmentCatalogState, modelHandleCatalog);
  const compressed = compressionEstimate(segments);
  if (compressed === undefined || segments.length === 0) return projected.tokenCount;
  const projectedCompression = projectStoredModelFacingWindow([{
    segmentId: segments[0].segmentId,
    segmentKind: segments[0].segmentKind,
    messageRole: segments[0].messageRole,
    contentType: logicalMessageContentType(segments[0].contentObject.content_type),
    content: estimateSegmentText(segments[0])
  }]).tokenCount;
  // A stored estimate may count rendered state the projection does not, but it never undercuts what
  // the block's contents measure: blocks written before Claude compaction text was counted stored
  // only the envelope overhead.
  return safeTokenCount(
    projected.tokenCount - projectedCompression + Math.max(compressed, projectedCompression),
    'projected Context estimate'
  );
}

export function estimateContextSegmentTokens(segment: Pick<
  MaterializedContextSegment,
  'segmentKind' | 'messageRole' | 'contentObject' | 'content'
>): number {
  const content = segment.content.toString('utf8');
  const contentType = logicalMessageContentType(segment.contentObject.content_type);
  if (segment.segmentKind === 'tool_pair' || contentType === CONTENT_TYPE_TOOL_PAIR) {
    return estimateToolPairContentTokens(content);
  }
  if (segment.segmentKind === 'compression' || contentType === CONTENT_TYPE_COMPRESSION) {
    return estimateCompressionEnvelopeTokens(content);
  }
  if (contentType === CONTENT_TYPE_MESSAGE) {
    const message = parseMessageContent(content);
    if (message) return estimateMessageContentTokens(message);
  }
  return estimateTextTokens(contextText(content, contentType));
}

export function estimateStoredMessageContentTokens(
  content: string | Uint8Array,
  contentType: string
): number {
  const text = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
  if (contentType === CONTENT_TYPE_MESSAGE) {
    const message = parseMessageContent(text);
    if (message) return estimateMessageContentTokens(message);
  }
  return estimateTextTokens(contextText(text, contentType));
}

export function estimateRequestAuthorityTokens(
  authorityValue: PlainJsonValue,
  recipeValue: PlainJsonValue,
  resolvedTools?: readonly ReliableAgentToolDefinition[]
): number {
  const authority = asRecord(authorityValue);
  const recipe = asRecord(recipeValue);
  if (!authority || !recipe || recipe.kind === 'reliable-context-compression') return 0;
  let total = 0;
  const systemPrompt = asRecord(authority.systemPrompt);
  const runtimeContext = asRecord(authority.runtimeContext);
  if (typeof systemPrompt?.text === 'string') total += estimateTextTokens(systemPrompt.text.trim());
  if (typeof runtimeContext?.template === 'string') total += estimateTextTokens(runtimeContext.template.trim());

  const policy = asRecord(authority.toolPolicy);
  const allowed = new Set(Array.isArray(policy?.allowedTools)
    ? policy.allowedTools.filter((value): value is string => typeof value === 'string')
    : []);
  const sourceConfigs = asRecord(policy?.sourceConfigs) ?? {};
  const toolConfigs = asRecord(policy?.toolConfigs) ?? {};
  const tools = providerRequestToolDefinitions({ recipe, resolvedTools });
  for (const value of tools) {
    const tool = asRecord(value as unknown as PlainJsonValue);
    if (!tool || !providerToolAllowed(tool, { allowedTools: allowed, sourceConfigs, toolConfigs })) continue;
    total += 10;
    if (typeof tool.name === 'string') total += estimateTextTokens(tool.name);
    if (typeof tool.description === 'string') total += estimateTextTokens(tool.description);
    total += estimateJsonTokens(tool.parameters ?? {});
  }
  return safeTokenCount(total, 'request authority token estimate');
}

export function estimateToolPairContentTokens(content: string): number {
  const pair = parseRecord(content);
  const call = asRecord(pair?.toolCall);
  const result = asRecord(pair?.toolModelResult);
  if (!call) return estimateTextTokens(content);
  if (!result) {
    // A native async call admitted before its delayed result arrives: count the call item only.
    return MESSAGE_OVERHEAD_TOKENS
      + FUNCTION_OVERHEAD_TOKENS
      + estimateTextTokens(typeof call.toolName === 'string' ? call.toolName : '')
      + estimateJsonTokens(parseNestedJson(call.arguments) ?? {});
  }
  const response = parseNestedJson(result.result);
  return MESSAGE_OVERHEAD_TOKENS
    + FUNCTION_OVERHEAD_TOKENS
    + estimateTextTokens(typeof call.toolName === 'string' ? call.toolName : '')
    + estimateJsonTokens(response);
}

function estimateCompressionEnvelopeTokens(content: string): number {
  const envelope = parseRecord(content);
  if (!envelope || envelope.kind !== 'compression_contents' || !Array.isArray(envelope.contents)) {
    return estimateTextTokens(content);
  }
  const measured = compressionEnvelopeResultTokens(envelope);
  const stored = optionalTokenCount(envelope.estimatedTokens);
  // Same rule as estimateMaterializedContextTokens: the stored estimate never undercuts the contents.
  return stored === undefined ? measured : Math.max(stored, measured);
}

/**
 * Re-measures a stored compression result. Blocks written before the result estimate counted Claude
 * compaction text or OpenAI compaction output stored 4 and 0 tokens for summaries of thousands.
 */
function compressionEnvelopeResultTokens(envelope: Record<string, unknown>): number {
  const contents = Array.isArray(envelope.contents) ? envelope.contents.filter(isMessageContent) : [];
  const ratio = typeof envelope.providerCalibrationRatio === 'number' ? envelope.providerCalibrationRatio : 1;
  return estimateCompressionResultTokens(contents, optionalTokenCount(envelope.providerOutputTokens), ratio);
}

/**
 * Whether a stored compression's after-figure counts its whole result. An OpenAI compaction item is
 * ciphertext sized by the Provider's output count; blocks stored before that was counted, or without
 * any usage from the gateway, recorded it as 0 and would show an inflated saving.
 */
export function compressionResultSizeCounted(envelope: Record<string, unknown>): boolean {
  const contents = Array.isArray(envelope.contents) ? envelope.contents.filter(isMessageContent) : [];
  if (!hasOpaqueProviderCompaction(contents)) return true;
  const stored = optionalTokenCount(envelope.estimatedTokens);
  if (stored === undefined || optionalTokenCount(envelope.providerOutputTokens) === undefined) return false;
  return stored >= compressionEnvelopeResultTokens(envelope);
}

/**
 * True when the Context opens with an OpenAI compaction item whose size nobody reported: its
 * ciphertext is invisible to the estimator and the gateway returned no output count, so any Context
 * total that includes it is only a lower bound.
 */
export function hasUnsizedOpaqueCompaction(segments: readonly MaterializedContextSegment[]): boolean {
  const first = segments[0];
  if (!first || first.segmentKind !== 'compression') return false;
  const envelope = parseRecord(first.content.toString('utf8'));
  if (!envelope || envelope.kind !== 'compression_contents' || !Array.isArray(envelope.contents)) return false;
  return hasOpaqueProviderCompaction(envelope.contents.filter(isMessageContent))
    && optionalTokenCount(envelope.providerOutputTokens) === undefined;
}

function compressionEstimate(segments: readonly ContextTokenEstimateSegment[]): number | undefined {
  const first = segments[0];
  if (!first || first.segmentKind !== 'compression') return undefined;
  const envelope = parseRecord(estimateSegmentText(first));
  const stored = optionalTokenCount(envelope?.estimatedTokens);
  if (!envelope || stored === undefined) return stored;
  return envelope.kind === 'compression_contents' ? Math.max(stored, compressionEnvelopeResultTokens(envelope)) : stored;
}

function parseMessageContent(content: string): MessageContent | undefined {
  const parsed = parseRecord(content);
  return parsed && isMessageContent(parsed) ? parsed : undefined;
}

function isMessageContent(value: unknown): value is MessageContent {
  const record = asRecord(value);
  return Boolean(record)
    && (record?.role === 'user' || record?.role === 'model')
    && Array.isArray(record.parts);
}

function contextText(content: string, contentType: string): string {
  if (contentType === 'application/json' || contentType.endsWith('+json')) {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (typeof parsed === 'string') return parsed;
      const record = asRecord(parsed);
      if (typeof record?.text === 'string') return record.text;
      if (typeof record?.summary === 'string') return record.summary;
    } catch {
      return content;
    }
  }
  return content;
}

function providerToolAllowed(
  tool: Record<string, unknown>,
  policy: { allowedTools: ReadonlySet<string>; sourceConfigs: Record<string, unknown>; toolConfigs: Record<string, unknown> }
): boolean {
  const source = asRecord(tool.source);
  return toolAllowedByPolicy(policy, {
    name: typeof tool.name === 'string' ? tool.name : '',
    ...(source ? { source } : {})
  });
}

export function providerPromptTokens(value: unknown): number | undefined {
  const usage = usageRecord(value);
  // A native logical request may bill many separate physical prompts; TurnOutput's no-item
  // fallback must not write their summed bill as the resulting Context root's occupancy.
  if (usage?.nativeChainBilling === true) return undefined;
  return firstTokenCount(usage, ['promptTokenCount', 'prompt_tokens', 'input_tokens', 'inputTokens']);
}

export function providerTotalTokens(value: unknown): number | undefined {
  const usage = usageRecord(value);
  if (usage?.nativeChainBilling === true) return undefined;
  const explicit = firstTokenCount(usage, ['totalTokenCount', 'total_tokens', 'totalTokens']);
  const input = firstTokenCount(usage, ['promptTokenCount', 'prompt_tokens', 'input_tokens', 'inputTokens']);
  const output = firstTokenCount(usage, ['candidatesTokenCount', 'completion_tokens', 'output_tokens', 'outputTokens']);
  // Some Gemini relays occasionally report a total that counts the prompt twice (about 2 × prompt
  // + output). Taken as Context occupancy it doubled the estimate and fired compression far below
  // the configured threshold. A total exceeding prompt + output + thoughts by a whole prompt is not
  // occupancy; fall back to the parts.
  if (input === undefined || output === undefined) return explicit;
  const thoughts = optionalTokenCount(usage?.thoughtsTokenCount) ?? 0;
  if (explicit === undefined) return input + output;
  return input > 0 && explicit - (input + output + thoughts) >= input ? input + output + thoughts : explicit;
}

/**
 * Output tokens of a compaction that come back into the Context, without the Provider's reasoning.
 * OpenAI counts reasoning inside its output tokens, and the unified usage keeps that sum as
 * `candidatesTokenCount` beside `thoughtsTokenCount`; Gemini reports thoughts on top of candidates,
 * which its total then shows. Counting OpenAI's reasoning made a ciphertext compaction look as large
 * as everything the model thought while writing it.
 */
export function compressionOutputTokens(value: unknown): number | undefined {
  const usage = usageRecord(value);
  const output = firstTokenCount(usage, ['candidatesTokenCount', 'completion_tokens', 'output_tokens', 'outputTokens']);
  if (output === undefined) return undefined;
  return Math.max(0, output - Math.min(output, reasoningInsideOutputTokens(usage, output)));
}

function reasoningInsideOutputTokens(usage: Record<string, unknown> | undefined, output: number): number {
  const detailed = optionalTokenCount(asRecord(usage?.output_tokens_details)?.reasoning_tokens)
    ?? optionalTokenCount(asRecord(usage?.completion_tokens_details)?.reasoning_tokens);
  if (detailed !== undefined) return detailed;
  const thoughts = optionalTokenCount(usage?.thoughtsTokenCount);
  if (!thoughts) return 0;
  const prompt = firstTokenCount(usage, ['promptTokenCount', 'prompt_tokens', 'input_tokens', 'inputTokens']);
  const total = firstTokenCount(usage, ['totalTokenCount', 'total_tokens', 'totalTokens']);
  // A total that holds thoughts on top of the output means the output never included them.
  return prompt !== undefined && total !== undefined && total >= prompt + output + thoughts ? 0 : thoughts;
}

/**
 * Detects a native logical ModelRequest anchor from its persisted stream stats. A native chain
 * spans multiple physical responses, so the terminal usage_json is cumulative billing that must
 * never calibrate the initial ModelContextProjection root: the FIRST physical response's actual
 * usage.input_tokens is the only valid anchor, and a marked native anchor without it yields no
 * calibration (the caller skips the request instead of falling back to the aggregate).
 */
export function nativePromptCalibration(streamStats: unknown): { native: boolean; promptTokens?: number } {
  const stats = typeof streamStats === 'string' ? parseRecord(streamStats) : asRecord(streamStats);
  if (!stats || (stats.nativeCapabilities === undefined
    && stats.nativeInitialPromptTokenCount === undefined
    && stats.nativeLatestResponseUsage === undefined)) {
    return { native: false };
  }
  const initial = stats.nativeInitialPromptTokenCount;
  return {
    native: true,
    ...(typeof initial === 'number' && Number.isSafeInteger(initial) && initial >= 0
      ? { promptTokens: initial }
      : {})
  };
}

function usageRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value) as unknown);
    } catch {
      return undefined;
    }
  }
  return asRecord(value);
}

function firstTokenCount(value: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  if (!value) return undefined;
  for (const key of keys) {
    const parsed = optionalTokenCount(value[key]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function parseNestedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function parseRecord(content: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(content) as unknown);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function optionalTokenCount(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function safeTokenCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} is outside the safe integer range.`);
  return value;
}

function requireSegmentCount(value: number, total: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > total) {
    throw new RangeError(`segmentCount must be from 1 to ${Math.max(1, total)}.`);
  }
  return value;
}

function rows(value: unknown): DomainRow[] {
  if (!Array.isArray(value)) throw new TypeError('Repository list result must be an array.');
  return value as DomainRow[];
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${label} must be non-empty.`);
  return value.trim();
}

function nonNegativeBigInt(value: unknown): bigint {
  return typeof value === 'bigint' && value >= 0n ? value : 0n;
}
