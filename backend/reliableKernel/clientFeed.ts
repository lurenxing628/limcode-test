import { CLIENT_STRUCTURAL_REMOVAL_DOMAINS, clientRemovalAffectsSession } from './clientChangeScope';
import { AGENT_MESSAGE_MAX_TEXT_BYTES } from './collaborationOutputBudget';
import { needsSingleResponseMeasurement } from './singleResponseMeasurement';
import { AcceptedAnswerTextPages } from './acceptedAnswerTextPages';
import { CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE } from './deliverySettlementSteps';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  RELIABLE_KERNEL_CHANGES_MESSAGE,
  RELIABLE_KERNEL_CLIENT_CHANGE_TYPES,
  RELIABLE_KERNEL_SNAPSHOT_MESSAGE,
  type ReliableKernelChangesMessage,
  type ReliableKernelClientChange,
  type ReliableKernelClientDetailKind,
  type ReliableKernelDataMessage,
  type ReliableKernelHistoryPage,
  type ReliableKernelCollaborationHistoryPage,
  type ReliableKernelRuntimeContinuationSource,
  type ReliableKernelRuntimeContinuationTurnIntentPreview,
  type ReliableKernelSnapshotMessage,
  type ReliableKernelTurnIntentPreview
} from '../../shared/reliableKernelClientFeed';
import type { PlainData } from '../../shared/plainData';
import { buildFileDiffRecordAsync, FileDiffPreviewBusyError, FileDiffPreviewTooLargeError } from '../capabilities/fileDiffAsync';
import {
  initialGuidancePosition,
  parseInputTurnIntentEnvelopeText,
  parseRuntimeContinuationTurnIntentEnvelopeText,
  TURN_INTENT_ENVELOPE_CONTENT_TYPE,
  type RuntimeContinuationTurnIntentEnvelope
} from './guidanceIntent';
import {
  CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE,
  CLIENT_COLLABORATION_SCAN_MAX_ROWS,
  CLIENT_CHANGE_BATCH_MAX_BYTES,
  CLIENT_CHANGE_BATCH_MAX_RECORDS,
  CLIENT_DETAIL_MAX_RESPONSE_BYTES,
  CLIENT_MAX_INFLIGHT_DATA_MESSAGES,
  CLIENT_MAX_QUEUED_BATCHES,
  CLIENT_MAX_QUEUED_BYTES,
  CLIENT_MESSAGE_WINDOW_LIMIT,
  CLIENT_PAGE_MAX_BYTES,
  CLIENT_PAGE_MAX_ROWS,
  CLIENT_SNAPSHOT_MAX_BYTES
} from './clientFeedBounds';
import {
  boundClientRecordSummary as boundRecord,
  boundPlainClientRecordSummary,
  clientWireBytes as wireBytes,
  markClientWirePlainMessage,
  settleClientWireResponseBytes,
  toClientWirePlain as toWirePlain
} from './clientWireData';
import { LogicalMessageContentReader, logicalMessageContentType } from './logicalMessageContent';
import type {
  ClientCollaborationHistoryPageInput,
  ClientKeysetPageInput,
  ClientKeysetPageResult,
  ClientProjectionSnapshot,
  ClientVisibleMessageHistoryPageInput
} from './databaseWorkerProtocol';
import {
  ContentAddressedStore,
  type ContentObjectMetadata
} from './contentAddressedStore';
import type { RuntimeChange, RuntimeCommitResult } from './contracts';
import { compressionResultSizeCounted } from './contextTokenEstimator';
import { answerSubmissionClientOutcome } from './answerSubmissionOutcome';
import { requirePhaseFId, requirePhaseFText } from './phaseFIdentity';
import { DOMAIN_REPOSITORIES, type DomainRow } from './repositories';
import { RuntimeDatabase, type ExternalDataVersionSubscription } from './runtimeDatabase';
import type { ClientFeedSnapshotReason } from './runtimePerformanceMetrics';
import {
  RUNTIME_DOMAIN_SCHEMA_BY_KEY,
  RUNTIME_DOMAIN_SCHEMA_BY_TABLE
} from './schema/domainManifest';

export interface ClientFeedSessionView {
  sessionId: string;
  hostBootId: string;
  nextMessageSeq: string;
  inflightMessageSeq: string | null;
  lastAckedCommitSeq: string | null;
  snapshotRequired: boolean;
  paused: boolean;
  queuedBatches: number;
  queuedBytes: number;
  activeRecordKeyCount: number;
  materializedRecordCount: number;
  maxMaterializedRecordsPerType: number;
  latestMessageSeq: string;
  latestVisibleMessageFloor: string;
}

export interface ClientFeedConnection {
  sessionId: string;
  hostBootId: string;
}

export interface BoundedClientFeedOptions {
  activePollIntervalMs?: number;
  idlePollIntervalMs?: number;
}

const CLIENT_FEED_ACTIVE_POLL_INTERVAL_MS = 1_000;
const CLIENT_FEED_IDLE_POLL_INTERVAL_MS = 15_000;

interface QueuedDataMessage {
  message: ReliableKernelDataMessage;
  bytes: number;
  commitSeq: string;
}

interface PendingChangesBatch {
  commitSeq: string;
  changes: ReliableKernelClientChange[];
  bytes: number;
  reservedMessageSeqLength: number;
}

type ClientScopedRuntimeChange = RuntimeChange & {
  removalCause?: 'window-eviction';
};

interface ClientFeedSession {
  sessionId: string;
  hostBootId: string;
  activeConversationId: string | null;
  nextMessageSeq: bigint;
  inflight: QueuedDataMessage | null;
  lastAckedCommitSeq: string | null;
  snapshotRequired: boolean;
  snapshotRequestGeneration: number;
  /** First unmet reason of the pending snapshot, and of one requested while a refresh reads. */
  snapshotReason: ClientFeedSnapshotReason | null;
  nextSnapshotReason: ClientFeedSnapshotReason | null;
  queue: PendingChangesBatch[];
  queuedBytes: number;
  send(message: ReliableKernelDataMessage): void;
  onFailure?: (error: unknown) => void;
  unsubscribe: (() => void) | null;
  initializing: boolean;
  refreshing: boolean;
  collectingRefresh: boolean;
  handoffCommits: RuntimeCommitResult[];
  /** Typed (domain,id) identities reachable from the active conversation projection. */
  activeRecordKeys: Set<string>;
  activeRecordKeyRefCounts: Map<string, number>;
  materializedRecordKeys: Set<string>;
  materializedRecords: Map<string, Record<string, unknown>>;
  materializedRecordReferences: Map<string, Set<string>>;
  materializedReverseReferences: Map<string, Set<string>>;
  materializedByDomainFieldValue: Map<string, Set<string>>;
  materializedRecordTemporal: Map<string, string>;
  activeRecordCounts: Map<string, number>;
  /**
   * Authoritative per-domain counts produced by the latest snapshot. Closure-bound roots (e.g.
   * primary Turns plus childTurns, or merged RuntimeDelivery windows) can legitimately start above
   * CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE; re-requesting snapshots without exceeding that baseline
   * causes an infinite commit_scope full-snapshot storm on every subsequent commit.
   */
  snapshotBaselineCounts: Map<string, number>;
  latestMessageSeq: bigint;
  latestVisibleMessageFloor: bigint;
  messageDisplayFloors: Map<string, bigint>;
  navigationConversationIds: Set<string>;
  /** Primary active-conversation rows, kept distinct from child-summary rows of the same domain. */
  primaryTurnIds: Set<string>;
  visibleMessageIds: Set<string>;
  projectedToolCallIds: Set<string>;
  /** Materialized active Turn/Process/ChildExecution keys that warrant fast external polling. */
  activeRuntimeWorkKeys: Set<string>;
  paused: boolean;
  closed: boolean;
}

export class UnknownClientSessionError extends Error {
  public readonly code = 'unknown-session';

  public constructor(sessionId: string) {
    super(`Unknown bounded client feed session: ${sessionId}`);
    this.name = 'UnknownClientSessionError';
  }
}

/** Memory-only, one-inflight bounded Extension Host feed. */
export class BoundedClientFeed {
  private readonly sessions = new Map<string, ClientFeedSession>();
  private readonly sharedSnapshotReads = new Map<string, Promise<Awaited<ReturnType<RuntimeDatabase['clientProjectionSnapshot']>>>>();
  private externalDataVersion: string | null = null;
  private externalPollUnsubscribe: (ExternalDataVersionSubscription | (() => void)) | null = null;
  private externalPollInitialization: Promise<void> | null = null;
  private externalPollInFlight = false;
  private externalPollPromise: Promise<void> | null = null;
  private pendingExternalDataVersion: string | null = null;
  private readonly activePollIntervalMs: number;
  private readonly idlePollIntervalMs: number;

  public constructor(
    private readonly database: RuntimeDatabase,
    options: BoundedClientFeedOptions = {}
  ) {
    if (CLIENT_MAX_INFLIGHT_DATA_MESSAGES !== 1) {
      throw new Error('BoundedClientFeed implementation requires maxInflightDataMessages=1.');
    }
    const activePollIntervalMs = options.activePollIntervalMs ?? CLIENT_FEED_ACTIVE_POLL_INTERVAL_MS;
    const idlePollIntervalMs = options.idlePollIntervalMs ?? CLIENT_FEED_IDLE_POLL_INTERVAL_MS;
    if (!Number.isSafeInteger(activePollIntervalMs) || activePollIntervalMs <= 0) {
      throw new RangeError('BoundedClientFeed activePollIntervalMs must be a positive integer.');
    }
    if (!Number.isSafeInteger(idlePollIntervalMs) || idlePollIntervalMs <= 0) {
      throw new RangeError('BoundedClientFeed idlePollIntervalMs must be a positive integer.');
    }
    this.activePollIntervalMs = activePollIntervalMs;
    this.idlePollIntervalMs = idlePollIntervalMs;
  }

  public async connect(input: {
    activeConversationId?: string | null;
    send(message: ReliableKernelDataMessage): void;
    /** Called after an already-connected asynchronous feed session becomes unusable. */
    onFailure?(error: unknown): void;
  }): Promise<ClientFeedConnection> {
    if (typeof input.send !== 'function') throw new TypeError('Client feed send callback is required.');
    const activeConversationId = input.activeConversationId === undefined || input.activeConversationId === null
      ? null
      : requirePhaseFId(input.activeConversationId, 'activeConversationId');
    const session: ClientFeedSession = {
      sessionId: randomUUID(),
      hostBootId: this.database.hostBootId,
      activeConversationId,
      nextMessageSeq: 1n,
      inflight: null,
      lastAckedCommitSeq: null,
      snapshotRequired: false,
      snapshotRequestGeneration: 0,
      snapshotReason: null,
      nextSnapshotReason: null,
      queue: [],
      queuedBytes: 0,
      send: input.send,
      onFailure: input.onFailure,
      unsubscribe: null,
      initializing: true,
      refreshing: false,
      collectingRefresh: false,
      handoffCommits: [],
      activeRecordKeys: new Set<string>(),
      activeRecordKeyRefCounts: new Map<string, number>(),
      materializedRecordKeys: new Set<string>(),
      materializedRecords: new Map<string, Record<string, unknown>>(),
      materializedRecordReferences: new Map<string, Set<string>>(),
      materializedReverseReferences: new Map<string, Set<string>>(),
      materializedByDomainFieldValue: new Map<string, Set<string>>(),
      materializedRecordTemporal: new Map<string, string>(),
      activeRecordCounts: new Map<string, number>(),
      snapshotBaselineCounts: new Map<string, number>(),
      latestMessageSeq: 0n,
      latestVisibleMessageFloor: 0n,
      messageDisplayFloors: new Map<string, bigint>(),
      navigationConversationIds: new Set<string>(),
      primaryTurnIds: new Set<string>(),
      visibleMessageIds: new Set<string>(),
      projectedToolCallIds: new Set<string>(),
      activeRuntimeWorkKeys: new Set<string>(),
      paused: false,
      closed: false
    };
    this.sessions.set(session.sessionId, session);
    try {
      // Establish the external-writer baseline before the initial snapshot. A commit racing after
      // this read is consequently discovered by the poller and cannot fall through the handoff.
      await this.ensureExternalCommitPolling();
      const readStartedAt = this.database.performanceMetrics ? performance.now() : undefined;
      const subscription = await this.database.clientProjectionSnapshotAndSubscribe(
        activeConversationId,
        (commit) => this.onCommit(session, commit)
      );
      session.unsubscribe = subscription.unsubscribe;
      const snapshot = this.createSnapshotMessage(session, subscription.barrier.snapshotCommitSeq, subscription.barrier.snapshot);
      const bytes = this.sendNow(session, snapshot.message, subscription.barrier.snapshotCommitSeq, snapshot.bytes);
      this.recordSnapshotMetric('initial', bytes, readStartedAt);
      session.initializing = false;
      const buffered = session.handoffCommits;
      session.handoffCommits = [];
      for (const commit of buffered) this.enqueueCommit(session, commit);
      this.reconcileExternalCommitPollingIdle();
      return { sessionId: session.sessionId, hostBootId: session.hostBootId };
    } catch (error) {
      session.unsubscribe?.();
      this.sessions.delete(session.sessionId);
      this.stopExternalCommitPollingIfIdle();
      throw error;
    }
  }

  public acknowledge(input: {
    sessionId: string;
    hostBootId: string;
    messageSeq: string;
  }): void {
    const session = this.requireSession(input.sessionId);
    if (input.hostBootId !== session.hostBootId) throw new UnknownClientSessionError(input.sessionId);
    const messageSeq = requireDecimal(input.messageSeq, 'messageSeq');
    if (!session.inflight || session.inflight.message.messageSeq !== messageSeq) {
      throw new Error(`Client ACK ${messageSeq} does not match the one inflight data message.`);
    }
    session.lastAckedCommitSeq = session.inflight.commitSeq;
    session.inflight = null;
    if (session.paused) return;
    if (session.snapshotRequired) {
      void this.refreshSnapshot(session).catch((error) => this.closeFailedSession(session, error));
      return;
    }
    this.flushNext(session);
    this.reconcileExternalCommitPollingIdle();
  }

  public pause(sessionIdInput: string): void {
    const sessionId = requirePhaseFId(sessionIdInput, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return;
    session.paused = true;
    this.reconcileExternalCommitPollingIdle();
  }

  public resume(sessionIdInput: string): boolean {
    const sessionId = requirePhaseFId(sessionIdInput, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return false;
    if (!session.paused) return true;
    session.paused = false;
    this.reconcileExternalCommitPollingIdle();
    if (session.inflight || session.refreshing || session.initializing) return true;
    if (session.snapshotRequired) {
      void this.refreshSnapshot(session).catch((error) => this.closeFailedSession(session, error));
      return true;
    }
    this.flushNext(session);
    return true;
  }

  public requestSnapshot(sessionIdInput: string, activeConversationId?: string | null): void {
    const session = this.requireSession(sessionIdInput);
    session.activeConversationId = activeConversationId === undefined || activeConversationId === null
      ? null
      : requirePhaseFId(activeConversationId, 'activeConversationId');
    this.enterSnapshotRequired(session, 'client_request');
  }

  public disconnect(sessionIdInput: string): void {
    const sessionId = requirePhaseFId(sessionIdInput, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closed = true;
    session.unsubscribe?.();
    session.queue = [];
    session.queuedBytes = 0;
    session.inflight = null;
    this.sessions.delete(sessionId);
    this.stopExternalCommitPollingIfIdle();
  }

  public inspectSession(sessionIdInput: string): ClientFeedSessionView {
    const session = this.requireSession(sessionIdInput);
    return {
      sessionId: session.sessionId,
      hostBootId: session.hostBootId,
      nextMessageSeq: session.nextMessageSeq.toString(),
      inflightMessageSeq: session.inflight?.message.messageSeq ?? null,
      lastAckedCommitSeq: session.lastAckedCommitSeq,
      snapshotRequired: session.snapshotRequired,
      paused: session.paused,
      queuedBatches: session.queue.length,
      queuedBytes: session.queuedBytes,
      activeRecordKeyCount: session.activeRecordKeys.size,
      materializedRecordCount: session.materializedRecordKeys.size,
      maxMaterializedRecordsPerType: Math.max(0, ...session.activeRecordCounts.values()),
      latestMessageSeq: session.latestMessageSeq.toString(),
      latestVisibleMessageFloor: session.latestVisibleMessageFloor.toString()
    };
  }

  public close(): void {
    for (const session of [...this.sessions.values()]) this.disconnect(session.sessionId);
  }

  private onCommit(session: ClientFeedSession, commit: RuntimeCommitResult): void {
    const metricStartedAt = this.database.performanceMetrics ? performance.now() : undefined;
    try {
      if (session.closed) return;
      if (session.initializing || session.collectingRefresh) {
        session.handoffCommits.push(commit);
        return;
      }
      if (session.snapshotRequired) return;
      this.enqueueCommit(session, commit);
    } finally {
      if (metricStartedAt !== undefined) {
        this.database.recordPerformanceMetric({
          kind: 'client_feed.sync_listener',
          listenerKind: 'feed_projection',
          listenerCount: 1,
          durationMs: performance.now() - metricStartedAt
        });
      }
    }
  }

  private enqueueCommit(session: ClientFeedSession, commit: RuntimeCommitResult): void {
    if (session.closed || session.snapshotRequired) return;
    const scoped = this.scopeCommit(session, commit);
    this.reconcileExternalCommitPollingIdle();
    // Imported terminal rows may carry the erroneous single-response chain label. Interpret
    // them at the bounded snapshot boundary, not by doing CAS I/O inside this sync commit listener.
    if (scoped.changes.some(change => change.domain === 'ModelRequest' && change.record
      && needsSingleResponseMeasurement(change.record))) {
      this.enterSnapshotRequired(session, 'commit_scope');
      return;
    }
    if (scoped.requiresSnapshot) {
      this.enterSnapshotRequired(session, 'commit_scope');
      return;
    }
    // Database commitSeq is intentionally allowed to jump on the wire. Commits with no visible
    // records must not consume the one-inflight ACK channel or invalidate the Webview projection.
    if (scoped.changes.length === 0) return;
    const pending = this.createPendingChanges(session, commit.commitSeq, scoped.changes);
    if (
      pending.changes.length > CLIENT_CHANGE_BATCH_MAX_RECORDS
      || pending.bytes > CLIENT_CHANGE_BATCH_MAX_BYTES
    ) {
      this.enterSnapshotRequired(session, 'change_batch_limit');
      return;
    }
    if (!session.paused && !session.inflight && session.queue.length === 0 && !session.refreshing) {
      this.sendPendingNow(session, pending);
      return;
    }
    if (this.compactPendingQueue(session, pending)) return;
    if (
      session.queue.length + 1 > CLIENT_MAX_QUEUED_BATCHES
      || session.queuedBytes + pending.bytes > CLIENT_MAX_QUEUED_BYTES
    ) {
      this.enterSnapshotRequired(session, 'queue_limit');
      return;
    }
    session.queue.push(pending);
    session.queuedBytes += pending.bytes;
  }

  private enterSnapshotRequired(session: ClientFeedSession, reason: ClientFeedSnapshotReason): void {
    if (session.closed) return;
    if (session.refreshing) session.nextSnapshotReason ??= reason;
    else session.snapshotReason ??= reason;
    session.queue = [];
    session.queuedBytes = 0;
    session.snapshotRequired = true;
    session.snapshotRequestGeneration += 1;
    this.reconcileExternalCommitPollingIdle();
    if (!session.paused && !session.inflight && !session.refreshing && !session.initializing) {
      void this.refreshSnapshot(session).catch((error) => this.closeFailedSession(session, error));
    }
  }

  private async refreshSnapshot(session: ClientFeedSession): Promise<void> {
    if (session.closed || session.paused || session.refreshing || session.inflight) return;
    session.refreshing = true;
    session.collectingRefresh = true;
    session.handoffCommits = [];
    const refreshRequestGeneration = session.snapshotRequestGeneration;
    const reason = session.snapshotReason ?? 'client_request';
    session.snapshotReason = null;
    const readStartedAt = this.database.performanceMetrics ? performance.now() : undefined;
    try {
      const barrier = await this.sharedProjectionSnapshot(session.activeConversationId);
      if (session.closed) return;
      if (session.paused) {
        session.handoffCommits = [];
        session.collectingRefresh = false;
        session.snapshotRequired = true;
        session.snapshotReason ??= reason;
        return;
      }
      const visible = BigInt(barrier.snapshotCommitSeq);
      const buffered = session.handoffCommits.filter((commit) => BigInt(commit.commitSeq) > visible);
      session.handoffCommits = [];
      session.collectingRefresh = false;
      // An external commit may arrive while the read transaction is materializing this snapshot.
      // Preserve that later request so the ACK of this snapshot schedules one more refresh.
      session.snapshotRequired = session.snapshotRequestGeneration !== refreshRequestGeneration;
      if (session.snapshotRequired) session.snapshotReason = session.nextSnapshotReason ?? reason;
      const snapshot = this.createSnapshotMessage(session, barrier.snapshotCommitSeq, barrier.snapshot);
      const bytes = this.sendNow(session, snapshot.message, barrier.snapshotCommitSeq, snapshot.bytes);
      this.recordSnapshotMetric(reason, bytes, readStartedAt);
      for (const commit of buffered) this.enqueueCommit(session, commit);
    } finally {
      // A commit replayed above may have required the next snapshot while this refresh still ran;
      // keep that reason for it instead of reporting the next snapshot as a client request.
      if (session.snapshotRequired) session.snapshotReason ??= session.nextSnapshotReason;
      session.nextSnapshotReason = null;
      session.collectingRefresh = false;
      session.refreshing = false;
      this.reconcileExternalCommitPollingIdle();
    }
  }

  private flushNext(session: ClientFeedSession): void {
    if (session.closed || session.paused || session.inflight || session.snapshotRequired || session.refreshing) return;
    const next = session.queue.shift();
    if (!next) return;
    session.queuedBytes -= next.bytes;
    this.sendPendingNow(session, next);
  }

  private sendPendingNow(session: ClientFeedSession, pending: PendingChangesBatch): void {
    const message = this.createChangesMessage(session, pending.commitSeq, pending.changes);
    const bytes = pending.bytes - pending.reservedMessageSeqLength + message.messageSeq.length;
    markClientWirePlainMessage(message, bytes);
    this.sendQueuedNow(session, {
      message,
      bytes,
      commitSeq: pending.commitSeq
    });
  }

  private sendQueuedNow(session: ClientFeedSession, queued: QueuedDataMessage): void {
    if (session.inflight) throw new Error('Client feed attempted more than one inflight data message.');
    session.inflight = queued;
    session.send(queued.message);
  }

  private sendNow(
    session: ClientFeedSession,
    message: ReliableKernelDataMessage,
    commitSeq: string,
    precomputedBytes?: number
  ): number {
    const bytes = precomputedBytes ?? wireBytes(message);
    markClientWirePlainMessage(message, bytes);
    const queued: QueuedDataMessage = {
      message,
      bytes,
      commitSeq
    };
    this.sendQueuedNow(session, queued);
    return queued.bytes;
  }

  private recordSnapshotMetric(reason: ClientFeedSnapshotReason, bytes: number, readStartedAt: number | undefined): void {
    if (readStartedAt === undefined) return;
    this.database.recordPerformanceMetric({
      kind: 'client_feed.snapshot',
      reason,
      bytes,
      durationMs: performance.now() - readStartedAt
    });
  }

  private createSnapshotMessage(
    session: ClientFeedSession,
    snapshotCommitSeq: string,
    projectionInput: ClientProjectionSnapshot
  ): { message: ReliableKernelSnapshotMessage; bytes: number } {
    const messageSeq = this.allocateMessageSeq(session);
    const projections = boundProjectionRecords(toWirePlain(projectionInput) as Record<string, PlainData>);
    const { dataSetId, rootInstanceId, rootGeneration } = this.database.binding;
    projections.runtimeIdentity = { dataSetId, rootInstanceId, rootGeneration };
    const message: ReliableKernelSnapshotMessage = {
      type: RELIABLE_KERNEL_SNAPSHOT_MESSAGE,
      sessionId: session.sessionId,
      hostBootId: session.hostBootId,
      messageSeq,
      snapshotCommitSeq: requireDecimal(snapshotCommitSeq, 'snapshotCommitSeq'),
      projections
    };
    const bytes = enforceSnapshotBounds(message);
    // Seed visibility from exactly what survived all byte/row bounds. Seeding before final
    // truncation leaves ghost identities that can admit unrelated incremental records.
    this.resetVisibleIdentities(session, message.projections);
    return { message, bytes };
  }

  private createChangesMessage(
    session: ClientFeedSession,
    commitSeq: string,
    changes: ReliableKernelClientChange[]
  ): ReliableKernelChangesMessage {
    return {
      type: RELIABLE_KERNEL_CHANGES_MESSAGE,
      sessionId: session.sessionId,
      hostBootId: session.hostBootId,
      messageSeq: this.allocateMessageSeq(session),
      commitSeq: requireDecimal(commitSeq, 'commitSeq'),
      changes
    };
  }

  private createPendingChanges(
    session: ClientFeedSession,
    commitSeq: string,
    scopedChanges: ClientScopedRuntimeChange[]
  ): PendingChangesBatch {
    const changes = compactClientChanges(scopedChanges.map(toReliableClientChange));
    return pendingChangesBatch(session, commitSeq, changes);
  }

  /**
   * Slow renderers need the latest bounded projection delta, not every intermediate repaint of the
   * same records. Only unsent changes sharing the current ACK baseline are compacted; the inflight
   * frame remains byte-for-byte stable for retransmission.
   */
  private compactPendingQueue(session: ClientFeedSession, incoming: PendingChangesBatch): boolean {
    if (session.queue.length === 0) return false;
    const allChanges = compactClientChanges([
      ...session.queue.flatMap((batch) => batch.changes),
      ...incoming.changes
    ]);
    const compacted = pendingChangesBatch(session, incoming.commitSeq, allChanges);
    if (
      compacted.changes.length <= CLIENT_CHANGE_BATCH_MAX_RECORDS
      && compacted.bytes <= CLIENT_CHANGE_BATCH_MAX_BYTES
    ) {
      session.queue = [compacted];
      session.queuedBytes = compacted.bytes;
      return true;
    }

    const tail = session.queue[session.queue.length - 1];
    const tailChanges = compactClientChanges([...tail.changes, ...incoming.changes]);
    const compactedTail = pendingChangesBatch(session, incoming.commitSeq, tailChanges);
    if (
      compactedTail.changes.length > CLIENT_CHANGE_BATCH_MAX_RECORDS
      || compactedTail.bytes > CLIENT_CHANGE_BATCH_MAX_BYTES
    ) return false;
    session.queue[session.queue.length - 1] = compactedTail;
    session.queuedBytes += compactedTail.bytes - tail.bytes;
    return true;
  }

  private scopeCommit(
    session: ClientFeedSession,
    commit: RuntimeCommitResult
  ): { changes: ClientScopedRuntimeChange[]; requiresSnapshot: boolean } {
    const accepted: ClientScopedRuntimeChange[] = [];
    const evictions: ClientScopedRuntimeChange[] = [];
    const pending: RuntimeChange[] = [];
    let requiresSnapshot = false;
    let messageWindowAdvanced = false;

    for (const change of commit.changes) {
      // These persisted facts retain their current-epoch detail/none client mappings. The database
      // worker emits only the derived ConversationContextStatus view for head mutations.
      if (
        change.domain === 'ContextSequenceRoot'
        || change.domain === 'ConversationContextHeadLink'
        || change.domain === 'ProcessOutputChunk'
      ) {
        continue;
      }
      if (change.domain === 'Conversation') {
        accepted.push(change);
        if (change.kind === 'remove') {
          session.navigationConversationIds.delete(change.id);
        } else if (!session.navigationConversationIds.has(change.id)) {
          if (session.navigationConversationIds.size >= CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE) requiresSnapshot = true;
          else session.navigationConversationIds.add(change.id);
        }
        continue;
      }
      if (change.kind === 'remove') {
        const key = recordKey(change.domain, change.id);
        const affectsSession = clientRemovalAffectsSession(change, session.activeConversationId,
          (domain, id) => domain === 'Conversation' ? id === session.activeConversationId
            || session.activeRecordKeys.has(recordKey(domain, id)) : session.materializedRecordKeys.has(recordKey(domain, id)));
        if (CLIENT_STRUCTURAL_REMOVAL_DOMAINS.has(change.domain) && affectsSession) requiresSnapshot = true;
        // Removing the independent relationship changes ProjectContext reachability; a bounded
        // snapshot atomically removes the now-unreferenced context instead of retaining an orphan.
        if (change.domain === 'ConversationProjectLink' && session.materializedRecordKeys.has(key)) {
          requiresSnapshot = true;
        }
        if (session.materializedRecordKeys.has(key)) {
          accepted.push(change);
          removeMaterializedRecord(session, key);
        }
        // Structural owner/link removal is replayed from one fresh causal snapshot. Ephemeral
        // leaves such as an ExecutionLease can still be removed in the atomic live batch.
        continue;
      }
      pending.push(change);
    }

    let changed = true;
    while (changed && pending.length > 0) {
      changed = false;
      for (let index = 0; index < pending.length;) {
        const change = pending[index];
        let record = change.record;
        if (!record || !this.recordVisibleToSession(session, change.domain, change.id, record)) {
          index += 1;
          continue;
        }
        let acceptedChange = change;
        if (change.domain === 'Message') {
          const projected = attachMessageDisplayFloor(session, change.id, record);
          if (!projected) {
            requiresSnapshot = true;
            pending.splice(index, 1);
            changed = true;
            continue;
          }
          record = projected;
          acceptedChange = { ...change, record };
        }
        const ownKey = recordKey(change.domain, change.id);
        const wasKnown = session.materializedRecordKeys.has(ownKey);
        accepted.push(acceptedChange);
        pending.splice(index, 1);
        if (wasKnown) {
          const priorRecord = session.materializedRecords.get(ownKey);
          forgetScopedProjectionIdentity(
            session,
            change.domain,
            change.id,
            priorRecord
          );
          unindexMaterializedRecordFields(session.materializedByDomainFieldValue, change.domain, ownKey, priorRecord);
          releaseMaterializedRecordReferences(session, ownKey);
        }
        session.materializedRecordKeys.add(ownKey);
        session.materializedRecords.set(ownKey, record);
        syncActiveRuntimeWorkKey(session, change.domain, ownKey, record);
        indexMaterializedRecordFields(session.materializedByDomainFieldValue, change.domain, ownKey, record);
        session.materializedRecordTemporal.set(ownKey, recordTemporalKey(change.domain, record, change.id));
        retainMaterializedRecordReferences(session, change.domain, change.id, record);
        rememberScopedProjectionIdentity(session, change.domain, change.id, record);
        if (!wasKnown) {
          if (change.domain === 'Message') messageWindowAdvanced = true;
          incrementRecordCount(session.activeRecordCounts, change.domain);
        }
        changed = true;
      }
    }

    if (!requiresSnapshot && messageWindowAdvanced) {
      const rollover = evictMessagesOutsideLiveWindow(session);
      evictions.push(...rollover.changes);
      requiresSnapshot = rollover.requiresSnapshot;
    }

    if (!requiresSnapshot) {
      evictions.push(...evictOverflowLeafAndTurnWindows(session));
      for (const [domain, baseline] of [...session.snapshotBaselineCounts]) {
        const limit = liveSnapshotRootLimit(domain);
        const count = session.activeRecordCounts.get(domain) ?? 0;
        if (count <= limit) {
          session.snapshotBaselineCounts.delete(domain);
        } else if (count < baseline) {
          session.snapshotBaselineCounts.set(domain, count);
        }
      }
      for (const [domain, count] of session.activeRecordCounts) {
        if (domain === 'Message' || !LIVE_SNAPSHOT_WINDOW_ROOT_DOMAINS.has(domain)) continue;
        const limit = liveSnapshotRootLimit(domain);
        const effectiveLimit = Math.max(limit, session.snapshotBaselineCounts.get(domain) ?? 0);
        if (count > effectiveLimit) {
          // Never evict a still-referenced relationship-bearing root type independently. The
          // snapshot builder chooses temporal roots and returns their complete normalized closure.
          requiresSnapshot = true;
          break;
        }
      }
    }

    const acceptedById = new Map(accepted.map((change) => [
      `${change.domain}\0${change.id}\0${change.kind}`,
      change
    ]));
    return {
      changes: [
        ...commit.changes.flatMap((change) => {
          const acceptedChange = acceptedById.get(`${change.domain}\0${change.id}\0${change.kind}`);
          return acceptedChange ? [acceptedChange] : [];
        }),
        ...evictions
      ],
      requiresSnapshot
    };
  }

  private recordVisibleToSession(
    session: ClientFeedSession,
    domain: string,
    id: string,
    record: Record<string, unknown>
  ): boolean {
    const ownKey = recordKey(domain, id);
    if (session.materializedRecordKeys.has(ownKey)) return true;
    const activeConversationId = session.activeConversationId;
    if (!activeConversationId) return false;
    const field = (key: string): string | undefined => {
      const value = record[key];
      return typeof value === 'string' && value ? value : undefined;
    };
    const materialized = (targetDomain: string, targetId: string | undefined): boolean =>
      Boolean(targetId && session.materializedRecordKeys.has(recordKey(targetDomain, targetId)));
    const referencedBy = (...sourceDomains: string[]): boolean =>
      hasMaterializedReferenceFrom(session, ownKey, sourceDomains);

    switch (domain) {
      case 'ProjectContext':
        return referencedBy('ConversationProjectLink');
      case 'ConversationProjectLink':
      case 'ConversationReuseLink':
      case 'ConversationCommandReceipt':
      case 'TurnIntent':
      case 'CompressionBlock':
      case 'ConversationContextStatus':
      case 'ConversationTaskList':
      case 'ConversationExecutionBoundary':
        return field('conversation_id') === activeConversationId;
      case 'ConversationBranchLink':
        return field('target_conversation_id') === activeConversationId
          || field('source_conversation_id') === activeConversationId;
      case 'ConversationOriginLink':
        return field('conversation_id') === activeConversationId
          || field('source_conversation_id') === activeConversationId;
      case 'AgentConversationLink': {
        const conversationId = field('conversation_id');
        return conversationId === activeConversationId
          || Boolean(conversationId && hasMaterializedReferenceFrom(
            session,
            recordKey('Conversation', conversationId),
            ['ChildExecution']
          ));
      }
      case 'Turn':
        return field('conversation_id') === activeConversationId
          || referencedBy('ChildExecutionTurnLink', 'ChildExecutionActiveTurnLink');
      case 'ExecutionLease':
      case 'TurnTermination':
      case 'TurnExecutorLink':
        return materialized('Turn', field('turn_id'));
      case 'Message':
        return field('conversation_id') === activeConversationId
          && record.deleted_at === null
          && (record.role === 'user' || record.role === 'model');
      // Message window rows already carry the exact current revision identity/metadata. Raw
      // revisions are detail authority and would otherwise accumulate beside evicted roots.
      case 'MessageRevision':
        return false;
      case 'MessageTurnLink': {
        const messageId = field('message_id');
        const turnId = field('turn_id');
        return Boolean(messageId && turnId
          && session.visibleMessageIds.has(messageId)
          && session.primaryTurnIds.has(turnId));
      }
      case 'ModelRequest': {
        const turnId = field('turn_id');
        return Boolean(turnId && session.primaryTurnIds.has(turnId));
      }
      case 'ModelContextProjection':
        return field('owner_kind') === 'model_request'
          && materialized('ModelRequest', field('owner_id'));
      case 'ModelRequestMessageLink': {
        const messageId = field('message_id');
        return materialized('ModelRequest', field('model_request_id'))
          && Boolean(messageId && session.visibleMessageIds.has(messageId));
      }
      case 'ToolCall': {
        const turnId = field('turn_id');
        return Boolean(turnId && session.primaryTurnIds.has(turnId));
      }
      case 'ToolCallSourceLink': {
        const toolCallId = field('tool_call_id');
        const messageId = field('message_id');
        return Boolean(toolCallId && messageId
          && session.projectedToolCallIds.has(toolCallId)
          && session.visibleMessageIds.has(messageId)
          && materialized('ModelRequest', field('model_request_id')));
      }
      case 'ToolCallPolicySnapshot':
      case 'ToolCallEvent':
      case 'ToolExecution':
      case 'ToolOutcome':
      case 'ToolModelResult':
      case 'ToolResultArtifact':
      case 'FileChangeSet': {
        const toolCallId = field('tool_call_id');
        return Boolean(toolCallId && session.projectedToolCallIds.has(toolCallId));
      }
      case 'FileChangeSetMember':
      case 'FileChangeDecision':
      case 'FileMutationReceipt':
        return materialized('FileChangeSet', field('change_set_id'));
      case 'FileMutationReceiptMember':
        return materialized('FileMutationReceipt', field('receipt_id'));
      case 'InteractionOwnerLink': {
        const turnId = field('turn_id');
        return Boolean(turnId && session.primaryTurnIds.has(turnId));
      }
      case 'InteractionToolCallLink': {
        const toolCallId = field('tool_call_id');
        return Boolean(toolCallId && session.projectedToolCallIds.has(toolCallId));
      }
      case 'InteractionRequest':
        return referencedBy('InteractionOwnerLink', 'InteractionToolCallLink');
      case 'InteractionResponse':
        return materialized('InteractionRequest', field('request_id'));
      case 'ProcessOriginLink': {
        const toolCallId = field('tool_call_id');
        return Boolean(toolCallId && session.projectedToolCallIds.has(toolCallId));
      }
      case 'Process':
        return referencedBy('ProcessOriginLink');
      case 'ProcessReceipt':
        return materialized('Process', field('process_id'));
      case 'ChildExecutionParentLink': {
        const toolCallId = field('source_tool_call_id');
        return Boolean(
          (toolCallId && session.projectedToolCallIds.has(toolCallId))
          || materialized('ChildExecution', field('child_execution_id'))
        );
      }
      case 'ChildExecution':
        return field('child_conversation_id') === activeConversationId
          || referencedBy('ChildExecutionParentLink');
      case 'ChildExecutionTurnLink':
      case 'ChildExecutionActiveTurnLink':
        return materialized('ChildExecution', field('child_execution_id'));
      case 'ChildExecutionActivity':
        return materialized('ChildExecution', field('child_execution_id'));
      case 'AnswerBridge':
        return materialized('ChildExecution', field('child_execution_id'));
      case 'AnswerSubmission':
        return materialized('AnswerBridge', field('answer_bridge_id'));
      case 'CollaborationMessageSourceLink':
      case 'CollaborationMessageTargetLink':
        return field('conversation_id') === activeConversationId
          || materialized('CollaborationMessage', field('message_id'));
      case 'CollaborationMessage':
        return referencedBy('CollaborationMessageSourceLink', 'CollaborationMessageTargetLink');
      case 'CollaborationMessageReplyLink':
      case 'CollaborationRequest':
        return materialized('CollaborationMessage', field('message_id'));
      case 'CollaborationRequestTurnLink':
        return materialized('CollaborationRequest', field('request_id'));
      case 'RuntimeDelivery': {
        // The sender also sees the delivery of its own loaded outgoing collaboration messages.
        const inboxItemId = field('inbox_item_id');
        return field('target_conversation_id') === activeConversationId
          || Boolean(inboxItemId && hasMaterializedReferenceFrom(
            session,
            recordKey('RuntimeInboxItem', inboxItemId),
            ['CollaborationMessageTargetLink']
          ));
      }
      case 'RuntimeDeliveryAnswerPresentation':
      case 'RuntimeDeliveryTimelineLink':
      case 'CollaborationSendTimelineLink':
        return field('conversation_id') === activeConversationId;
      case 'RuntimeDeliveryIntentLink':
        return materialized('RuntimeDelivery', field('delivery_id'))
          && materialized('TurnIntent', field('turn_intent_id'));
      case 'RuntimeInboxItem':
        return referencedBy('RuntimeDelivery');
      default:
        return false;
    }
  }

  private resetVisibleIdentities(
    session: ClientFeedSession,
    projections: Record<string, PlainData>
  ): void {
    session.activeRecordKeys.clear();
    session.activeRecordKeyRefCounts.clear();
    session.materializedRecordKeys.clear();
    session.materializedRecords.clear();
    session.materializedRecordReferences.clear();
    session.materializedReverseReferences.clear();
    session.materializedByDomainFieldValue.clear();
    session.materializedRecordTemporal.clear();
    session.activeRecordCounts.clear();
    session.snapshotBaselineCounts.clear();
    session.latestMessageSeq = 0n;
    session.latestVisibleMessageFloor = 0n;
    session.messageDisplayFloors.clear();
    session.navigationConversationIds.clear();
    session.primaryTurnIds.clear();
    session.visibleMessageIds.clear();
    session.projectedToolCallIds.clear();
    session.activeRuntimeWorkKeys.clear();
    const navigation = projections.navigationSummary;
    if (isPlainRecord(navigation) && Array.isArray(navigation.conversations)) {
      for (const conversation of navigation.conversations) {
        if (!isPlainRecord(conversation)) continue;
        const id = conversation.id;
        if (typeof id === 'string' && id) session.navigationConversationIds.add(id);
      }
    }
    const countedRecords = new Set<string>();
    for (const [key, value] of Object.entries(projections)) {
      if (key === 'navigationSummary') continue;
      collectProjectionRecordKeys(
        value,
        session.activeRecordKeys,
        session.activeRecordKeyRefCounts,
        session.materializedRecords,
        session.materializedRecordReferences,
        session.materializedReverseReferences,
        session.materializedByDomainFieldValue,
        session.activeRecordCounts,
        countedRecords,
        session.materializedRecordTemporal
      );
    }
    for (const key of countedRecords) session.materializedRecordKeys.add(key);
    for (const [ownKey, record] of session.materializedRecords) {
      syncActiveRuntimeWorkKey(session, recordDomainFromKey(ownKey), ownKey, record);
    }
    for (const [domain, count] of session.activeRecordCounts) {
      if (domain === 'Message' || !LIVE_SNAPSHOT_WINDOW_ROOT_DOMAINS.has(domain)) continue;
      if (count > liveSnapshotRootLimit(domain)) {
        session.snapshotBaselineCounts.set(domain, count);
      }
    }
    const activeWindow = projections.activeConversationWindow;
    if (isPlainRecord(activeWindow)) {
      session.latestMessageSeq = plainNonNegativeBigInt(activeWindow.lastMessageSeq);
      session.latestVisibleMessageFloor = plainNonNegativeBigInt(activeWindow.visibleMessageCount);
      if (Array.isArray(activeWindow.messages)) {
        for (const message of activeWindow.messages) {
          if (!isPlainRecord(message) || typeof message.id !== 'string') continue;
          session.visibleMessageIds.add(message.id);
          const displayFloor = plainNonNegativeBigInt(message.display_seq);
          if (displayFloor > 0n) session.messageDisplayFloors.set(message.id, displayFloor);
        }
      }
    }
    seedScopedProjectionIdentities(session, projections);
  }

  private allocateMessageSeq(session: ClientFeedSession): string {
    const value = session.nextMessageSeq;
    session.nextMessageSeq += 1n;
    return value.toString();
  }

  private requireSession(sessionIdInput: string): ClientFeedSession {
    const sessionId = requirePhaseFId(sessionIdInput, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) throw new UnknownClientSessionError(sessionId);
    return session;
  }

  private closeFailedSession(session: ClientFeedSession, error: unknown): void {
    if (session.closed) return;
    this.disconnect(session.sessionId);
    // An asynchronous refresh cannot reject the already-resolved connect() promise. Notify its
    // bridge explicitly after closing the unusable session so the bridge can enter its bounded
    // reconnect loop instead of retaining a dead session forever.
    console.error(`[LimCode] Bounded client feed session ${session.sessionId} closed after failure.`, error);
    try {
      session.onFailure?.(error);
    } catch (notificationError) {
      console.error(`[LimCode] Bounded client feed failure notification for ${session.sessionId} failed.`, notificationError);
    }
  }

  private sharedProjectionSnapshot(
    activeConversationId: string | null
  ): Promise<Awaited<ReturnType<RuntimeDatabase['clientProjectionSnapshot']>>> {
    const key = activeConversationId ?? '\0navigation-only';
    const existing = this.sharedSnapshotReads.get(key);
    if (existing) return existing;
    const read = this.database.clientProjectionSnapshot(activeConversationId);
    this.sharedSnapshotReads.set(key, read);
    void read.finally(() => {
      if (this.sharedSnapshotReads.get(key) === read) this.sharedSnapshotReads.delete(key);
    }).catch(() => undefined);
    return read;
  }

  private shouldIdleExternalPoll(): boolean {
    if (this.sessions.size === 0) return true;
    for (const session of this.sessions.values()) {
      if (session.closed || session.paused) continue;
      if (
        session.initializing
        || session.refreshing
        || session.snapshotRequired
        || session.activeRuntimeWorkKeys.size > 0
      ) {
        return false;
      }
    }
    return true;
  }

  private reconcileExternalCommitPollingIdle(): void {
    const subscription = this.externalPollUnsubscribe;
    if (!subscription || this.sessions.size === 0) return;
    if ('setIdle' in subscription && typeof subscription.setIdle === 'function') {
      subscription.setIdle(this.shouldIdleExternalPoll());
    }
  }

  private async ensureExternalCommitPolling(): Promise<void> {
    if (this.externalPollUnsubscribe) {
      this.reconcileExternalCommitPollingIdle();
      return;
    }
    if (!this.externalPollInitialization) {
      this.externalPollInitialization = (async () => {
        this.externalDataVersion = await this.database.externalDataVersion();
        await this.database.externalClientChanges(true);
        if (this.sessions.size === 0 || this.externalPollUnsubscribe) return;
        if (typeof this.database.subscribeExternalDataVersion === 'function') {
          this.externalPollUnsubscribe = this.database.subscribeExternalDataVersion(
            (version) => {
              void this.handleExternalDataVersion(version);
            },
            {
              pollIntervalMs: this.activePollIntervalMs,
              idlePollIntervalMs: this.idlePollIntervalMs,
              // Start idle during initial connect handoff; connect() reconciles immediately after
              // seeding the initial snapshot, and loopback wakeup bells still wake instantly.
              idle: true,
              onError: (error) => {
                for (const session of [...this.sessions.values()]) this.closeFailedSession(session, error);
              }
            }
          );
          this.reconcileExternalCommitPollingIdle();
        } else {
          const timer = setInterval(() => {
            void this.pollExternalCommits();
          }, this.activePollIntervalMs);
          timer.unref();
          this.externalPollUnsubscribe = () => clearInterval(timer);
        }
      })().finally(() => {
        this.externalPollInitialization = null;
      });
    }
    await this.externalPollInitialization;
  }

  private async pollExternalCommits(): Promise<void> {
    if (this.sessions.size === 0) return;
    if (this.externalPollPromise) await this.externalPollPromise;
    if (this.sessions.size === 0) return;
    try {
      const nextVersion = await this.database.externalDataVersion();
      await this.handleExternalDataVersion(nextVersion);
    } catch (error) {
      for (const session of [...this.sessions.values()]) this.closeFailedSession(session, error);
    }
  }

  private handleExternalDataVersion(nextVersion: string): Promise<void> {
    if (this.sessions.size === 0) return Promise.resolve();
    if (this.externalPollInFlight) {
      this.pendingExternalDataVersion = nextVersion;
      return this.externalPollPromise ?? Promise.resolve();
    }
    if (this.externalDataVersion === null) {
      this.externalDataVersion = nextVersion;
      return Promise.resolve();
    }
    if (nextVersion === this.externalDataVersion) return Promise.resolve();
    const task = this.runExternalDataVersionSync(nextVersion);
    this.externalPollPromise = task;
    return task;
  }

  private async runExternalDataVersionSync(initialVersion: string): Promise<void> {
    let nextVersion: string | null = initialVersion;
    this.externalPollInFlight = true;
    try {
      while (nextVersion !== null && nextVersion !== this.externalDataVersion && this.sessions.size > 0) {
        this.externalDataVersion = nextVersion;
        if (this.database.performanceMetrics) {
          this.database.recordPerformanceMetric({ kind: 'client_feed.external_change', sessionCount: this.sessions.size });
        }
        const changes = await this.database.externalClientChanges();
        if (changes === null) {
          for (const session of this.sessions.values()) this.enterSnapshotRequired(session, 'external_commit');
        } else if (
          changes.some(change => change.domain === 'Conversation')
          && !await this.database.refreshExternalClientNavigation()
        ) {
          for (const session of this.sessions.values()) this.enterSnapshotRequired(session, 'external_commit');
        } else {
          const scopedChanges = changes.filter(change => change.domain !== 'Conversation');
          for (const session of this.sessions.values()) {
            // Navigation-only deltas do not include snapshot-only peers outside the bounded list.
            if (changes.some(change => change.domain === 'Conversation'
              && !session.navigationConversationIds.has(change.id)
              && (change.id === session.activeConversationId
                || session.activeRecordKeys.has(recordKey('Conversation', change.id))))) {
              this.enterSnapshotRequired(session, 'external_commit');
              continue;
            }
            if (scopedChanges.length === 0) continue;
            if (session.initializing || session.refreshing || session.snapshotRequired) {
              this.enterSnapshotRequired(session, 'external_commit');
              continue;
            }
            // These notifications only select a scope. Relevant records are read from the current
            // SQLite snapshot, never applied from another Host's potentially superseded row payload.
            const relevant = scopedChanges.some(change => {
              if (['ContextSequenceRoot', 'ConversationContextHeadLink', 'ProcessOutputChunk'].includes(change.domain)) return false;
              if (change.kind === 'remove') return clientRemovalAffectsSession(change, session.activeConversationId,
                (domain, id) => domain === 'Conversation' ? id === session.activeConversationId
                  || session.activeRecordKeys.has(recordKey(domain, id)) : session.materializedRecordKeys.has(recordKey(domain, id)));
              return Boolean(change.record && this.recordVisibleToSession(session, change.domain, change.id, change.record));
            });
            if (relevant) {
              this.enterSnapshotRequired(session, 'external_commit');
            }
          }
        }
        const pending = this.pendingExternalDataVersion;
        this.pendingExternalDataVersion = null;
        nextVersion = pending;
      }
    } catch (error) {
      for (const session of [...this.sessions.values()]) this.closeFailedSession(session, error);
    } finally {
      this.externalPollInFlight = false;
      this.externalPollPromise = null;
      const trailing = this.pendingExternalDataVersion;
      this.pendingExternalDataVersion = null;
      if (trailing !== null && trailing !== this.externalDataVersion && this.sessions.size > 0) {
        void this.handleExternalDataVersion(trailing);
      }
    }
  }

  private stopExternalCommitPollingIfIdle(): void {
    if (this.sessions.size > 0) {
      this.reconcileExternalCommitPollingIdle();
      return;
    }
    if (this.externalPollUnsubscribe) this.externalPollUnsubscribe();
    this.externalPollUnsubscribe = null;
    this.externalDataVersion = null;
    this.pendingExternalDataVersion = null;
    this.database.resetExternalClientChanges();
  }
}

function toReliableClientChange(change: ClientScopedRuntimeChange): ReliableKernelClientChange {
  if (!RELIABLE_KERNEL_CLIENT_CHANGE_TYPES.has(change.domain as never)) {
    throw new Error(`Committed client change uses unknown domain ${change.domain}.`);
  }
  if (change.kind === 'remove') {
    return {
      type: change.domain,
      operation: 'remove',
      id: change.id,
      ...(change.removalCause ? { removalCause: change.removalCause } : {})
    };
  }
  if (!change.record) throw new Error(`Committed client upsert ${change.domain}/${change.id} has no record projection.`);
  // Apply the snapshot's nested item bounds, not one row's summary truncation to the whole card
  // or frozen policy. Normal change-batch bounds still apply to the resulting projection.
  const record = change.domain === 'ConversationTaskList' || change.domain === 'ConversationExecutionBoundary'
    ? boundProjectionRecords(toWirePlain(change.record) as Record<string, PlainData>)
    : boundRecord(change.record, change.domain);
  if (record.id !== change.id) throw new Error('Committed client upsert record identity mismatch.');
  return { type: change.domain, operation: 'upsert', id: change.id, record };
}

/** Last writer wins while the first occurrence retains repository/topological ordering. */
function compactClientChanges(changes: readonly ReliableKernelClientChange[]): ReliableKernelClientChange[] {
  const compacted = new Map<string, ReliableKernelClientChange>();
  for (const change of changes) compacted.set(`${change.type}\0${change.id}`, change);
  return [...compacted.values()];
}

function pendingChangesBatch(
  session: ClientFeedSession,
  commitSeqInput: string,
  changes: ReliableKernelClientChange[]
): PendingChangesBatch {
  const commitSeq = requireDecimal(commitSeqInput, 'commitSeq');
  const reservedMessageSeq = (session.nextMessageSeq + BigInt(CLIENT_MAX_QUEUED_BATCHES + 1)).toString();
  const bytes = wireBytes({
    type: RELIABLE_KERNEL_CHANGES_MESSAGE,
    sessionId: session.sessionId,
    hostBootId: session.hostBootId,
    // Unsent batches have no transport sequence. Reserve every sequence digit reachable while the
    // bounded queue drains, without consuming a sequence that the Webview could observe as a gap.
    messageSeq: reservedMessageSeq,
    commitSeq,
    changes
  });
  return { commitSeq, changes, bytes, reservedMessageSeqLength: reservedMessageSeq.length };
}

/** Fixed keyset pagination facade; offset and mutable sort keys are not accepted. */
export class ClientHistoryReader {
  public constructor(private readonly database: RuntimeDatabase) {}

  public async page(input: ClientKeysetPageInput): Promise<ClientKeysetPageResult> {
    if ('offset' in (input as unknown as Record<string, unknown>)) {
      throw new TypeError('Offset pagination is forbidden.');
    }
    const result = await this.database.clientKeysetPage(input);
    if (result.rows.length > CLIENT_PAGE_MAX_ROWS || result.responseBytes > CLIENT_PAGE_MAX_BYTES) {
      throw new Error('Database worker returned an out-of-bounds keyset page.');
    }
    return toWirePlain(result) as unknown as ClientKeysetPageResult;
  }

  /** Defaults to older history; explicit after cursors rehydrate released newer causal bundles. */
  public async backwardCollaboration(
    input: ClientCollaborationHistoryPageInput
  ): Promise<ReliableKernelCollaborationHistoryPage> {
    if ('offset' in (input as unknown as Record<string, unknown>)) {
      throw new TypeError('Offset pagination is forbidden.');
    }
    const result = await this.database.clientCollaborationHistoryPage(input);
    if ((result.records.CollaborationMessage?.length ?? 0) > CLIENT_PAGE_MAX_ROWS
      || !Number.isSafeInteger(result.scannedRows)
      || result.scannedRows < 0
      || result.scannedRows > CLIENT_COLLABORATION_SCAN_MAX_ROWS
      || result.responseBytes > CLIENT_PAGE_MAX_BYTES) {
      throw new Error('Database worker returned an out-of-bounds collaboration history page.');
    }
    // The Worker produced the final bounded plain page and its exact byte count.
    return result as ReliableKernelCollaborationHistoryPage;
  }

  public async visibleMessages(
    input: ClientVisibleMessageHistoryPageInput
  ): Promise<ReliableKernelHistoryPage> {
    if ('offset' in (input as unknown as Record<string, unknown>)) {
      throw new TypeError('Offset pagination is forbidden.');
    }
    const result = await this.database.clientVisibleMessageHistoryPage(input);
    if (
      (result.records.Message?.length ?? 0) > CLIENT_PAGE_MAX_ROWS
      || result.responseBytes > CLIENT_PAGE_MAX_BYTES
    ) {
      throw new Error('Database worker returned an out-of-bounds visible Message history page.');
    }
    return result as ReliableKernelHistoryPage;
  }
}

export type ClientDetailKind = ReliableKernelClientDetailKind;

export interface ClientDetailChunk {
  recordId: string;
  offset: number;
  chunk: string;
  encoding: 'base64';
  nextOffset?: number;
  totalBytes: number;
  hasMore: boolean;
  responseBytes: number;
  peerState?: 'known' | 'deleted' | 'unknown';
}

interface ProcessStreamChunkIndexEntry {
  row: DomainRow;
  offset: number;
  byteLength: number;
}

interface ProcessOutputDetailIndex {
  retainedBytes: string;
  retainedChunks: string;
  stdout: ProcessStreamChunkIndexEntry[];
  stderr: ProcessStreamChunkIndexEntry[];
  stdoutBytes: number;
  stderrBytes: number;
  lastAccessedAt: number;
}

interface ProcessDetailReconciliation {
  retainedBytes: string;
  retainedChunks: string;
  stdout: Buffer;
  stderr: Buffer;
}

interface MessageContentMetadataWaiter {
  resolve(metadata: ContentObjectMetadata): void;
  reject(error: unknown): void;
}

const FILE_DIFF_INPUT_BYTES = 32 * 1024 * 1024;
const FILE_DIFF_DETAIL_CACHE_ENTRIES = 16;
const FILE_DIFF_DETAIL_CACHE_BYTES = 4 * 1024 * 1024;
const PROCESS_DETAIL_INDEX_CACHE_ENTRIES = 8;
const MESSAGE_CONTENT_METADATA_CACHE_ENTRIES = 1_024;
const IMMUTABLE_DETAIL_JSON_CACHE_ENTRIES = 512;
const TURN_INTENT_PREVIEW_TEXT_CHARACTERS = 512;
const TURN_INTENT_SOURCE_LABEL_CHARACTERS = 240;
const TURN_INTENT_SOURCE_ARGUMENTS_MAX_BYTES = 64 * 1024;

/** On-demand CAS detail reader with an actual wire-byte response cap. */
export class ClientDetailReader {
  private readonly acceptedAnswerPages: AcceptedAnswerTextPages;
  private readonly messageContents: LogicalMessageContentReader;
  /** Immutable member/CAS identities; every access still verifies the member exists. */
  private readonly fileDiffDetails = new Map<string, { identity: string; bytes: Buffer }>();
  private fileDiffDetailBytes = 0;
  private fileDiffInputBytes = 0;
  private readonly pendingFileDiffDetails = new Map<string, { identity: string; result: Promise<Buffer> }>();
  /** Rebuildable chunk metadata only; output bytes remain in CAS and are read one requested page at a time. */
  private readonly processOutputIndexes = new Map<string, ProcessOutputDetailIndex>();
  private readonly processOutputReconciliations = new Map<string, Promise<ProcessDetailReconciliation>>();
  /** MessageRevision and ContentObject are immutable, so continuation pages and revisits can reuse them. */
  private readonly messageContentMetadata = new Map<string, ContentObjectMetadata>();
  private readonly pendingMessageContentMetadata = new Map<string, {
    domain: 'MessageRevision' | 'ContentObject'; id: string; waiters: MessageContentMetadataWaiter[]
  }>();
  private messageContentMetadataFlushScheduled = false;
  /** Immutable recipe/compression presentations keyed by ContentObject ID(s); scope is still verified per read. */
  private readonly modelRequestPurposeCache = new Map<string, Buffer>();
  private readonly compressionPresentationCache = new Map<string, Buffer>();
  private reconcileProcessOutput: ((processId: string) => Promise<ProcessDetailReconciliation>) | undefined;

  public constructor(
    private readonly database: RuntimeDatabase,
    private readonly contentStore: ContentAddressedStore
  ) {
    this.messageContents = new LogicalMessageContentReader(database, contentStore);
    this.acceptedAnswerPages = new AcceptedAnswerTextPages(this.messageContents);
  }

  /** Product composition supplies the verified spool importer after ProcessControlPlane exists. */
  public setProcessOutputReconciler(
    reconcile: (processId: string) => Promise<ProcessDetailReconciliation>
  ): void {
    this.reconcileProcessOutput = reconcile;
  }

  public async read(input: {
    kind: ClientDetailKind;
    recordId: string;
    offset: number;
    maxBytes: number;
    expectedTotalBytes?: number;
    itemAfterSequence?: number;
    itemLimit?: number;
    /** Webview transport scope. Undefined is reserved for trusted in-process callers. */
    conversationId?: string | null;
  }): Promise<ClientDetailChunk> {
    const recordId = requirePhaseFId(input.recordId, 'recordId');
    if (!Number.isSafeInteger(input.offset) || input.offset < 0) throw new RangeError('Detail offset must be non-negative.');
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) throw new RangeError('Detail maxBytes must be positive.');
    const maxRawBytes = detailRawByteLimit(input.maxBytes);
    if (input.kind === 'message-content-items') {
      const metadata = await this.loadMessageContentMetadata(recordId);
      const limit = input.itemLimit ?? 32;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 96) throw new RangeError('Native item page limit must be from 1 to 96.');
      const page = await this.messageContents.readNativeItems(metadata, { afterSequence: input.itemAfterSequence, limit });
      const bytes = Buffer.from(JSON.stringify(page), 'utf8');
      if (input.offset > bytes.length) throw new RangeError('Detail offset exceeds native item page length.');
      return buildDetailChunk(recordId, input.offset, bytes.subarray(input.offset, input.offset + maxRawBytes), bytes.length);
    }
    if (input.kind === 'accepted-answer-content') {
      return this.readAcceptedAnswerDetail(recordId, input.offset, maxRawBytes, input.conversationId, input.expectedTotalBytes);
    }
    if (input.kind === 'process-stdout' || input.kind === 'process-stderr') {
      return this.readProcessStreamDetail(
        recordId,
        input.kind === 'process-stdout' ? 'stdout' : 'stderr',
        input.offset,
        maxRawBytes,
        input.conversationId,
        input.expectedTotalBytes
      );
    }
    if (
      input.kind === 'context-projection-detail'
      || input.kind === 'file-change-diff'
      || input.kind === 'turn-intent-preview'
      || input.kind === 'model-request-purpose'
      || input.kind === 'compression-presentation'
    ) {
      const bytes = input.kind === 'context-projection-detail'
        ? await this.materializeContextProjectionDetail(recordId)
        : input.kind === 'file-change-diff'
          ? await this.materializeFileChangeDiff(recordId)
          : input.kind === 'turn-intent-preview'
            ? await this.materializeTurnIntentPreview(recordId, input.conversationId)
            : input.kind === 'model-request-purpose'
              ? await this.materializeModelRequestPurpose(recordId, input.conversationId)
              : await this.materializeCompressionPresentation(recordId, input.conversationId);
      if (input.offset > bytes.length) throw new RangeError('Detail offset exceeds structural payload length.');
      const end = Math.min(bytes.length, input.offset + maxRawBytes);
      return buildDetailChunk(recordId, input.offset, bytes.subarray(input.offset, end), bytes.length);
    }
    const contentRow = input.kind === 'message-content'
      ? await this.loadMessageContentMetadata(recordId)
      : input.kind === 'message-content-item'
        ? await this.loadMessageContentMetadata(recordId, 'ContentObject')
        : await this.resolveContentMetadata(input.kind, recordId, input.conversationId);
    const range = await this.messageContents.readChunk(contentRow, input.offset, maxRawBytes);
    return buildDetailChunk(recordId, input.offset, range.chunk, range.totalBytes);
  }

  private async readAcceptedAnswerDetail(recordId: string, offset: number, maximum: number,
    conversationId?: string | null, expectedTotalBytes?: number): Promise<ClientDetailChunk> {
    const presentation = await this.requireExisting('RuntimeDeliveryAnswerPresentation', recordId);
    if (!conversationId || presentation.conversation_id !== conversationId) throw new Error('Accepted answer is outside the requesting Conversation.');
    const bodyObjectId = String(presentation.body_content_object_id);
    const hasChildConversation = typeof presentation.child_conversation_id === 'string';
    const needsEffectiveInputLinks = presentation.body_representation === 'effective-input';
    const lookupReads = [
      DOMAIN_REPOSITORIES.domain('ContentObject').get(bodyObjectId),
      ...(hasChildConversation ? [DOMAIN_REPOSITORIES.domain('Conversation').get(presentation.child_conversation_id as string)] : []),
      ...(needsEffectiveInputLinks ? [DOMAIN_REPOSITORIES.domain('RuntimeDeliveryInputLink').list({
        where: { delivery_id: String(presentation.delivery_id) },
        limit: 2
      })] : [])
    ];
    const lookupBarrier = await this.database.snapshot(lookupReads);
    const body = lookupBarrier.snapshot[0] as ContentObjectMetadata | null;
    if (!body) throw new Error(`ContentObject ${bodyObjectId} does not exist.`);
    let nextIndex = 1;
    const childConversationRow = hasChildConversation ? lookupBarrier.snapshot[nextIndex++] as DomainRow | null : null;
    const prefetchedInputLinks = needsEffectiveInputLinks ? lookupBarrier.snapshot[nextIndex++] as DomainRow[] : undefined;
    const expected = { submissionId: String(presentation.submission_id) };
    let range: { chunk: Buffer; totalBytes: number };
    if (presentation.body_representation === 'historical-runtime-envelope') {
      range = await this.acceptedAnswerPages.read(body, 'historical-runtime-envelope', offset, maximum, { expected: {
        ...expected, deliveryId: String(presentation.delivery_id), inboxItemId: String(presentation.inbox_item_id)
      } });
    } else if (body.content_type === CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE) {
      range = await this.acceptedAnswerPages.read(body, 'source-deleted-notice', offset, maximum, { expected });
    } else if (logicalMessageContentType(body.content_type) === 'application/vnd.limcode.message+json' && presentation.body_representation === 'effective-input') {
      // The input's exact normalized text already exists in its committed Context. Read it lazily
      // instead of reparsing or duplicating a potentially large raw MessageContent payload.
      const links = prefetchedInputLinks ?? await this.listRows('RuntimeDeliveryInputLink', { delivery_id: String(presentation.delivery_id) }, 2);
      const sources = links.length === 1 ? await this.listRows('ContextSegmentSource', {
        source_kind: 'runtime_context', source_id: String(links[0].pending_turn_input_id), source_revision: 0n
      }, 2) : [];
      if (sources.length !== 1) throw new Error('Accepted model answer lost its exact Context occurrence.');
      const segment = await this.requireExisting('ContextSegment', String(sources[0].segment_id));
      const context = await this.requireExisting('ContentObject', String(segment.content_object_id)) as ContentObjectMetadata;
      range = await this.acceptedAnswerPages.read(context, 'historical-runtime-envelope', offset, maximum, { expected: {
        ...expected, deliveryId: String(presentation.delivery_id), inboxItemId: String(presentation.inbox_item_id)
      } });
    } else if (logicalMessageContentType(body.content_type) === 'application/vnd.limcode.message+json') {
      range = await this.acceptedAnswerPages.readMessageContent(body, offset, maximum);
    } else {
      range = await this.contentStore.readChunk(body, offset, maximum);
    }
    if (expectedTotalBytes !== undefined && expectedTotalBytes !== range.totalBytes) throw new Error('Accepted answer immutable detail length changed.');
    const peerState = !hasChildConversation ? 'unknown' : childConversationRow ? 'known' : 'deleted';
    const result = { ...buildDetailChunk(recordId, offset, range.chunk, range.totalBytes), peerState } as ClientDetailChunk;
    settleClientWireResponseBytes(result);
    if (result.responseBytes > CLIENT_DETAIL_MAX_RESPONSE_BYTES) throw new Error('Accepted answer detail exceeds its wire bound.');
    return result;
  }

  private async resolveContentMetadata(
    kind: Exclude<
      ClientDetailKind,
      'message-content' | 'message-content-item' | 'message-content-items' | 'context-projection-detail' | 'file-change-diff' | 'turn-intent-preview' | 'model-request-purpose' | 'compression-presentation' | 'process-stdout' | 'process-stderr'
    >,
    recordId: string,
    conversationId?: string | null
  ): Promise<ContentObjectMetadata> {
    const contentObjectId = await this.resolveContentObjectId(kind, recordId, conversationId);
    return await this.requireExisting('ContentObject', contentObjectId) as ContentObjectMetadata;
  }

  private loadMessageContentMetadata(id: string, domain: 'MessageRevision' | 'ContentObject' = 'MessageRevision'): Promise<ContentObjectMetadata> {
    const key = `${domain}\0${id}`;
    const cached = this.messageContentMetadata.get(key);
    if (cached) {
      this.messageContentMetadata.delete(key);
      this.messageContentMetadata.set(key, cached);
      return Promise.resolve(cached);
    }
    return new Promise<ContentObjectMetadata>((resolve, reject) => {
      const entry = this.pendingMessageContentMetadata.get(key) ?? { domain, id, waiters: [] };
      entry.waiters.push({ resolve, reject });
      this.pendingMessageContentMetadata.set(key, entry);
      if (this.messageContentMetadataFlushScheduled) return;
      this.messageContentMetadataFlushScheduled = true;
      // Webview postMessage deliveries and the four CAS completions are separate callbacks. Waiting
      // until the next timer phase lets one transport wave join one immutable metadata batch.
      setTimeout(() => void this.flushMessageContentMetadata(), 0);
    });
  }

  /**
   * Four Webview detail reads normally arrive in one turn. Resolve all revisions in one worker
   * snapshot and all distinct ContentObjects in a second snapshot. Native item CAS references
   * join the content batch directly and keep working after their producer revision is deleted.
   */
  private async flushMessageContentMetadata(): Promise<void> {
    this.messageContentMetadataFlushScheduled = false;
    const batch = [...this.pendingMessageContentMetadata.entries()];
    this.pendingMessageContentMetadata.clear();
    if (batch.length === 0) return;
    const revisions = DOMAIN_REPOSITORIES.domain('MessageRevision');
    const contents = DOMAIN_REPOSITORIES.domain('ContentObject');
    try {
      const revisionEntries = batch.filter(([, entry]) => entry.domain === 'MessageRevision');
      const revisionBarrier = revisionEntries.length > 0 ? await this.database.snapshot(
        revisionEntries.map(([, entry]) => revisions.get(entry.id))
      ) : { snapshot: [] as Array<DomainRow | DomainRow[] | null> };
      if (revisionBarrier.snapshot.length !== revisionEntries.length) {
        throw new Error('Message detail metadata batch returned the wrong revision count.');
      }
      const contentIdByKey = new Map(batch.flatMap(([key, entry]) =>
        entry.domain === 'ContentObject' ? [[key, entry.id] as const] : []));
      revisionEntries.forEach(([key], index) => {
        const row = revisionBarrier.snapshot[index];
        if (!row || Array.isArray(row)) return;
        contentIdByKey.set(
          key,
          requirePhaseFId(row.content_object_id, 'MessageRevision.content_object_id')
        );
      });
      const contentIds = [...new Set(contentIdByKey.values())];
      const contentBarrier = contentIds.length > 0
        ? await this.database.snapshot(contentIds.map((contentId) => contents.get(contentId)))
        : { snapshot: [] as Array<DomainRow | DomainRow[] | null> };
      if (contentBarrier.snapshot.length !== contentIds.length) {
        throw new Error('Message detail metadata batch returned the wrong ContentObject count.');
      }
      const contentById = new Map<string, ContentObjectMetadata>();
      contentIds.forEach((contentId, index) => {
        const row = contentBarrier.snapshot[index];
        if (row && !Array.isArray(row)) contentById.set(contentId, row as ContentObjectMetadata);
      });
      for (const [key, { domain, id, waiters }] of batch) {
        const contentId = contentIdByKey.get(key);
        const metadata = contentId ? contentById.get(contentId) : undefined;
        if (!contentId) {
          const error = new Error(`${domain} ${id} does not exist.`);
          for (const waiter of waiters) waiter.reject(error);
          continue;
        }
        if (!metadata) {
          const error = new Error(`ContentObject ${contentId} does not exist.`);
          for (const waiter of waiters) waiter.reject(error);
          continue;
        }
        this.rememberMessageContentMetadata(key, metadata);
        for (const waiter of waiters) waiter.resolve(metadata);
      }
    } catch (error) {
      for (const [, { waiters }] of batch) {
        for (const waiter of waiters) waiter.reject(error);
      }
    }
  }

  private rememberMessageContentMetadata(key: string, metadata: ContentObjectMetadata): void {
    this.messageContentMetadata.delete(key);
    this.messageContentMetadata.set(key, metadata);
    while (this.messageContentMetadata.size > MESSAGE_CONTENT_METADATA_CACHE_ENTRIES) {
      const oldest = this.messageContentMetadata.keys().next().value as string | undefined;
      if (!oldest) break;
      this.messageContentMetadata.delete(oldest);
    }
  }

  private async readProcessStreamDetail(
    processId: string,
    streamKind: 'stdout' | 'stderr',
    offset: number,
    maxRawBytes: number,
    conversationId?: string | null,
    expectedTotalBytes?: number
  ): Promise<ClientDetailChunk> {
    if (conversationId !== undefined) await this.assertProcessVisible(processId, conversationId);
    // A new demand/refresh captures one verified CAS/live pairing. Continuation pages only need a
    // new pairing while their frozen prefix still extends beyond the now-durable CAS frontier.
    let liveSnapshot = expectedTotalBytes === undefined
      ? await this.reconcileProcessOutputForDetail(processId)
      : undefined;
    let index: ProcessOutputDetailIndex;
    for (;;) {
      const processRow = await this.requireExisting('Process', processId);
      index = await this.processOutputIndex(processId, processRow);
      const durableBytes = streamKind === 'stdout' ? index.stdoutBytes : index.stderrBytes;
      if (expectedTotalBytes !== undefined && expectedTotalBytes <= durableBytes) {
        liveSnapshot = undefined;
        break;
      }
      if (!liveSnapshot) {
        liveSnapshot = await this.reconcileProcessOutputForDetail(processId);
        continue;
      }
      if (
        liveSnapshot.retainedBytes !== index.retainedBytes
        || liveSnapshot.retainedChunks !== index.retainedChunks
      ) {
        liveSnapshot = await this.reconcileProcessOutputForDetail(processId);
        continue;
      }
      break;
    }
    const durableBytes = streamKind === 'stdout' ? index.stdoutBytes : index.stderrBytes;
    const liveBytes = liveSnapshot?.[streamKind] ?? Buffer.alloc(0);
    const currentTotalBytes = durableBytes + liveBytes.byteLength;
    if (!Number.isSafeInteger(currentTotalBytes)) {
      throw new RangeError('Process stream length exceeds the pageable detail protocol integer range.');
    }
    if (expectedTotalBytes === undefined && offset === 0 && currentTotalBytes <= maxRawBytes) {
      const fullBytes = currentTotalBytes === 0
        ? Buffer.alloc(0)
        : await this.readProcessStreamRange(
            processId,
            index[streamKind],
            durableBytes,
            liveBytes,
            0,
            currentTotalBytes
          );
      const totalBytes = currentTotalBytes - incompleteUtf8TailLength(fullBytes.subarray(Math.max(0, fullBytes.byteLength - 4)));
      return buildDetailChunk(processId, 0, fullBytes.subarray(0, totalBytes), totalBytes);
    }
    const renderableTotalBytes = expectedTotalBytes ?? currentTotalBytes - incompleteUtf8TailLength(
      await this.readProcessStreamRange(
        processId,
        index[streamKind],
        durableBytes,
        liveBytes,
        Math.max(0, currentTotalBytes - 4),
        Math.min(4, currentTotalBytes)
      )
    );
    if (
      !Number.isSafeInteger(renderableTotalBytes)
      || renderableTotalBytes < 0
      || renderableTotalBytes > currentTotalBytes
    ) throw new RangeError('Frozen process detail prefix is outside the verified stream.');
    const totalBytes = renderableTotalBytes;
    if (offset > totalBytes) throw new RangeError('Detail offset exceeds process stream length.');
    const bytes = await this.readProcessStreamRange(
      processId,
      index[streamKind],
      durableBytes,
      liveBytes,
      offset,
      Math.min(maxRawBytes, totalBytes - offset)
    );
    return buildDetailChunk(processId, offset, bytes, totalBytes);
  }

  private async readProcessStreamRange(
    processId: string,
    entries: readonly ProcessStreamChunkIndexEntry[],
    durableBytes: number,
    liveBytes: Buffer,
    offset: number,
    byteLength: number
  ): Promise<Buffer> {
    let cursor = offset;
    let remaining = byteLength;
    const slices: Array<{ entry: ProcessStreamChunkIndexEntry; contentObjectId: string; localOffset: number; take: number }> = [];
    let chunkIndex = firstChunkEndingAfter(entries, cursor);
    while (remaining > 0 && cursor < durableBytes && chunkIndex < entries.length) {
      const entry = entries[chunkIndex++]!;
      const localOffset = Math.max(0, cursor - entry.offset);
      const take = Math.min(entry.byteLength - localOffset, durableBytes - cursor, remaining);
      const contentObjectId = requirePhaseFId(entry.row.content_object_id, 'ProcessOutputChunk.content_object_id');
      slices.push({ entry, contentObjectId, localOffset, take });
      cursor += take;
      remaining -= take;
    }
    const parts: Buffer[] = [];
    if (slices.length > 0) {
      const metadataById = await this.loadContentObjectsBatch(slices.map((slice) => slice.contentObjectId));
      const ranges = await Promise.all(
        slices.map(async (slice) => {
          const metadata = metadataById.get(slice.contentObjectId)!;
          const range = await this.contentStore.readChunk(metadata, slice.localOffset, slice.take);
          if (range.totalBytes !== slice.entry.byteLength || range.chunk.byteLength !== slice.take) {
            throw new Error(`ProcessOutputChunk ${String(slice.entry.row.id)} CAS range is incomplete.`);
          }
          return range.chunk;
        })
      );
      parts.push(...ranges);
    }
    if (remaining > 0) {
      const liveOffset = cursor - durableBytes;
      const take = Math.min(Math.max(0, liveBytes.byteLength - liveOffset), remaining);
      if (take > 0) {
        parts.push(liveBytes.subarray(liveOffset, liveOffset + take));
        cursor += take;
        remaining -= take;
      }
    }
    if (remaining !== 0) {
      throw new Error(`Process ${processId} stream snapshot is not continuous.`);
    }
    return Buffer.concat(parts, byteLength);
  }

  private async loadContentObjectsBatch(ids: readonly string[]): Promise<Map<string, ContentObjectMetadata>> {
    const result = new Map<string, ContentObjectMetadata>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const key = `ContentObject\0${id}`;
      const cached = this.messageContentMetadata.get(key);
      if (cached) {
        this.messageContentMetadata.delete(key);
        this.messageContentMetadata.set(key, cached);
        result.set(id, cached);
      } else {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      const repo = DOMAIN_REPOSITORIES.domain('ContentObject');
      const barrier = await this.database.snapshot(missing.map((id) => repo.get(id)));
      for (let index = 0; index < missing.length; index += 1) {
        const id = missing[index]!;
        const row = barrier.snapshot[index] as ContentObjectMetadata | null;
        if (!row) throw new Error(`ContentObject ${id} does not exist.`);
        const key = `ContentObject\0${id}`;
        this.messageContentMetadata.delete(key);
        this.messageContentMetadata.set(key, row);
        if (this.messageContentMetadata.size > MESSAGE_CONTENT_METADATA_CACHE_ENTRIES) {
          const oldest = this.messageContentMetadata.keys().next().value;
          if (oldest !== undefined) this.messageContentMetadata.delete(oldest);
        }
        result.set(id, row);
      }
    }
    return result;
  }

  private reconcileProcessOutputForDetail(processId: string): Promise<ProcessDetailReconciliation> {
    if (!this.reconcileProcessOutput) {
      throw new Error('Process detail reader is not connected to ProcessControlPlane.');
    }
    const existing = this.processOutputReconciliations.get(processId);
    if (existing) return existing;
    const task = Promise.resolve(this.reconcileProcessOutput(processId))
      .finally(() => {
        if (this.processOutputReconciliations.get(processId) === task) {
          this.processOutputReconciliations.delete(processId);
        }
      });
    this.processOutputReconciliations.set(processId, task);
    return task;
  }

  private async processOutputIndex(processId: string, processRow: DomainRow): Promise<ProcessOutputDetailIndex> {
    const retainedChunks = requireRuntimeNonNegativeBigInt(processRow.retained_chunks, 'Process.retained_chunks');
    const retainedBytes = requireRuntimeNonNegativeBigInt(processRow.retained_bytes, 'Process.retained_bytes');
    const cached = this.processOutputIndexes.get(processId);
    if (
      cached
      && cached.retainedChunks === retainedChunks.toString()
      && cached.retainedBytes === retainedBytes.toString()
    ) {
      cached.lastAccessedAt = Date.now();
      return cached;
    }
    const chunks = await this.database.snapshotAll(DOMAIN_REPOSITORIES.domain('ProcessOutputChunk').list({
      where: { process_id: processId },
      orderBy: { column: 'id', direction: 'asc' },
      limit: 1_000
    }));
    // Reconciliation publishes chunk rows in bounded transactions and advances Process counters as
    // its final fence. Rows beyond that fence belong to a later prefix and are not visible yet.
    const retainedChunkCount = runtimeNonNegativeSafeInteger(retainedChunks, 'Process.retained_chunks');
    const allRows = chunks.snapshot
      .sort((left, right) => compareRuntimeIntegers(left.chunk_seq, right.chunk_seq))
      .slice(0, retainedChunkCount);
    let allBytes = 0n;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdout: ProcessStreamChunkIndexEntry[] = [];
    const stderr: ProcessStreamChunkIndexEntry[] = [];
    for (let rowIndex = 0; rowIndex < allRows.length; rowIndex += 1) {
      const row = allRows[rowIndex]!;
      if (requireRuntimeNonNegativeBigInt(row.chunk_seq, 'ProcessOutputChunk.chunk_seq') !== BigInt(rowIndex + 1)) {
        throw new Error(`Process ${processId} output chunk sequence is not contiguous.`);
      }
      const byteLength = runtimeNonNegativeSafeInteger(row.byte_length, 'ProcessOutputChunk.byte_length');
      allBytes += BigInt(byteLength);
      if (row.stream_kind === 'stdout') {
        stdout.push({ row, offset: stdoutBytes, byteLength });
        stdoutBytes += byteLength;
      } else if (row.stream_kind === 'stderr') {
        stderr.push({ row, offset: stderrBytes, byteLength });
        stderrBytes += byteLength;
      } else {
        throw new Error(`ProcessOutputChunk ${String(row.id)} has an invalid stream kind.`);
      }
      if (!Number.isSafeInteger(stdoutBytes) || !Number.isSafeInteger(stderrBytes)) {
        throw new Error(`Process ${processId} stream length exceeds the pageable detail protocol integer range.`);
      }
    }
    if (allRows.length !== retainedChunkCount || allBytes !== retainedBytes) {
      throw new Error(`Process ${processId} output CAS materialization is not complete yet.`);
    }
    const built: ProcessOutputDetailIndex = {
      retainedBytes: retainedBytes.toString(),
      retainedChunks: retainedChunks.toString(),
      stdout,
      stderr,
      stdoutBytes,
      stderrBytes,
      lastAccessedAt: Date.now()
    };
    this.processOutputIndexes.delete(processId);
    this.processOutputIndexes.set(processId, built);
    if (this.processOutputIndexes.size > PROCESS_DETAIL_INDEX_CACHE_ENTRIES) {
      const oldest = [...this.processOutputIndexes.entries()]
        .filter(([candidateId]) => candidateId !== processId)
        .sort((left, right) => left[1].lastAccessedAt - right[1].lastAccessedAt || left[0].localeCompare(right[0]))[0];
      if (oldest) this.processOutputIndexes.delete(oldest[0]);
    }
    return built;
  }

  private async assertProcessVisible(processId: string, conversationId: string | null): Promise<void> {
    const scopedConversationId = conversationId === null
      ? null
      : requirePhaseFId(conversationId, 'detail.conversationId');
    if (!scopedConversationId) throw new Error(`Process ${processId} is not visible without an active Conversation.`);
    const origins = await this.listRows('ProcessOriginLink', { process_id: processId }, 2);
    if (origins.length !== 1) throw new Error(`Process ${processId} does not have one visible origin.`);
    const call = await this.requireExisting(
      'ToolCall',
      requirePhaseFId(origins[0]!.tool_call_id, 'ProcessOriginLink.tool_call_id')
    );
    const turn = await this.requireExisting('Turn', requirePhaseFId(call.turn_id, 'ToolCall.turn_id'));
    if (turn.conversation_id !== scopedConversationId) {
      throw new Error(`Process ${processId} is not visible in the active Conversation.`);
    }
  }

  private async materializeContextProjectionDetail(recordId: string): Promise<Buffer> {
    const projection = await this.requireExisting('ModelContextProjection', recordId);
    const rootId = requirePhaseFId(projection.root_id, 'ModelContextProjection.root_id');
    const barrier = await this.database.materializeContext(rootId);
    const structural = toWirePlain({
      projection,
      snapshotCommitSeq: barrier.snapshotCommitSeq,
      root: barrier.snapshot.root,
      records: barrier.snapshot.records.map((record) => ({
        node: record.node,
        segment: record.segment,
        contentObject: {
          id: record.contentObject.id,
          content_type: record.contentObject.content_type,
          sha256: record.contentObject.sha256,
          byte_length: record.contentObject.byte_length
        },
        messageRole: record.messageRole
      }))
    });
    return Buffer.from(JSON.stringify(structural), 'utf8');
  }

  /**
   * Exposes only the small, non-secret request purpose needed by the timeline. The immutable
   * recipe may contain prompts and tool definitions, so it must never be returned to the Webview.
   */
  private async materializeModelRequestPurpose(
    recordId: string,
    conversationId?: string | null
  ): Promise<Buffer> {
    const request = await this.requireExisting('ModelRequest', recordId);
    const recipeObjectId = requirePhaseFId(request.recipe_object_id, 'ModelRequest.recipe_object_id');
    const cached = this.modelRequestPurposeCache.get(recipeObjectId);
    if (conversationId !== undefined) {
      const scopedConversationId = conversationId === null
        ? null
        : requirePhaseFId(conversationId, 'detail.conversationId');
      const turnId = requirePhaseFId(request.turn_id, 'ModelRequest.turn_id');
      if (cached) {
        const turn = await this.requireExisting('Turn', turnId);
        if (!scopedConversationId || turn.conversation_id !== scopedConversationId) {
          throw new Error(`ModelRequest ${recordId} is not visible in the active Conversation.`);
        }
        this.modelRequestPurposeCache.delete(recipeObjectId);
        this.modelRequestPurposeCache.set(recipeObjectId, cached);
        return cached;
      }
      const barrier = await this.database.snapshot([
        DOMAIN_REPOSITORIES.domain('Turn').get(turnId),
        DOMAIN_REPOSITORIES.domain('ContentObject').get(recipeObjectId)
      ]);
      const turn = barrier.snapshot[0] as DomainRow | null;
      if (!turn) throw new Error(`Turn ${turnId} does not exist.`);
      if (!scopedConversationId || turn.conversation_id !== scopedConversationId) {
        throw new Error(`ModelRequest ${recordId} is not visible in the active Conversation.`);
      }
      const recipeObject = barrier.snapshot[1] as ContentObjectMetadata | null;
      if (!recipeObject) throw new Error(`ContentObject ${recipeObjectId} does not exist.`);
      return await this.decodeAndCacheModelRequestPurpose(recordId, recipeObjectId, recipeObject);
    }
    if (cached) {
      this.modelRequestPurposeCache.delete(recipeObjectId);
      this.modelRequestPurposeCache.set(recipeObjectId, cached);
      return cached;
    }
    const recipeObject = await this.requireExisting('ContentObject', recipeObjectId) as ContentObjectMetadata;
    return await this.decodeAndCacheModelRequestPurpose(recordId, recipeObjectId, recipeObject);
  }

  private async decodeAndCacheModelRequestPurpose(
    recordId: string,
    recipeObjectId: string,
    recipeObject: ContentObjectMetadata
  ): Promise<Buffer> {
    const recipeBytes = await this.contentStore.read(recipeObject);
    let parsed: unknown;
    try {
      parsed = JSON.parse(recipeBytes.toString('utf8')) as unknown;
    } catch {
      throw new Error(`ModelRequest ${recordId} recipe is not valid JSON.`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`ModelRequest ${recordId} recipe must be a JSON object.`);
    }
    const recipe = parsed as Record<string, unknown>;
    let encoded: Buffer;
    if (recipe.kind !== 'reliable-context-compression') {
      encoded = Buffer.from(JSON.stringify({ kind: 'model' }), 'utf8');
    } else {
      const trigger = recipe.trigger;
      const requestKind = recipe.requestKind;
      if (
        (trigger !== 'auto' && trigger !== 'manual')
        || (requestKind !== 'context_compression_pre' && requestKind !== 'context_compression_manual')
        || (trigger === 'auto') !== (requestKind === 'context_compression_pre')
      ) {
        throw new Error(`Compression ModelRequest ${recordId} has inconsistent trigger metadata.`);
      }
      const methodKind = requireCompressionMethodKind(recipe.compressionMethodKind);
      const sourceSegmentCount = runtimeNonNegativeSafeInteger(
        recipe.sourceSegmentCount as PlainData | undefined,
        'compression recipe.sourceSegmentCount'
      );
      if (sourceSegmentCount === 0) {
        throw new Error(`Compression ModelRequest ${recordId} has no source segments.`);
      }
      encoded = Buffer.from(JSON.stringify(toWirePlain({
        kind: 'context_compression',
        trigger,
        requestKind,
        blockId: requirePhaseFId(recipe.blockId, 'compression recipe.blockId'),
        methodKind,
        sourceSegmentCount,
        ...(optionalCompressionTriggerReason(recipe.triggerReason) ? {
          triggerReason: optionalCompressionTriggerReason(recipe.triggerReason)
        } : {}),
        ...(optionalCompressionTokenSource(recipe.triggerTokenSource) ? {
          triggerTokenSource: optionalCompressionTokenSource(recipe.triggerTokenSource)
        } : {}),
        ...compressionPresentationTokens(recipe)
      })), 'utf8');
    }
    this.modelRequestPurposeCache.delete(recipeObjectId);
    this.modelRequestPurposeCache.set(recipeObjectId, encoded);
    if (this.modelRequestPurposeCache.size > IMMUTABLE_DETAIL_JSON_CACHE_ENTRIES) {
      const oldest = this.modelRequestPurposeCache.keys().next().value;
      if (oldest !== undefined) this.modelRequestPurposeCache.delete(oldest);
    }
    return encoded;
  }

  /** Small collapsed-card metadata; summary contents remain in the pageable detail authority. */
  private async materializeCompressionPresentation(
    recordId: string,
    conversationId?: string | null
  ): Promise<Buffer> {
    const block = await this.requireExisting('CompressionBlock', recordId);
    if (conversationId !== undefined) {
      const scopedConversationId = conversationId === null
        ? null
        : requirePhaseFId(conversationId, 'detail.conversationId');
      if (!scopedConversationId || block.conversation_id !== scopedConversationId) {
        throw new Error(`CompressionBlock ${recordId} is not visible in the active Conversation.`);
      }
    }
    const titleObjectId = requirePhaseFId(block.title_object_id, 'CompressionBlock.title_object_id');
    const summaryObjectId = requirePhaseFId(block.summary_object_id, 'CompressionBlock.summary_object_id');
    const cacheKey = `${titleObjectId}\0${summaryObjectId}`;
    const cached = this.compressionPresentationCache.get(cacheKey);
    if (cached) {
      this.compressionPresentationCache.delete(cacheKey);
      this.compressionPresentationCache.set(cacheKey, cached);
      return cached;
    }
    const contentObjects = await this.loadContentObjectsBatch([titleObjectId, summaryObjectId]);
    const titleObject = contentObjects.get(titleObjectId)!;
    const summaryObject = contentObjects.get(summaryObjectId)!;
    const [titleBytes, summaryBytes] = await Promise.all([
      this.contentStore.read(titleObject),
      this.contentStore.read(summaryObject)
    ]);
    const title = decodeUtf8DiffContent(titleBytes, 'compression title').trim();
    if (!title) throw new Error(`CompressionBlock ${recordId} has an empty title.`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(summaryBytes.toString('utf8')) as unknown;
    } catch {
      throw new Error(`CompressionBlock ${recordId} summary is not valid JSON.`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`CompressionBlock ${recordId} summary must be a JSON object.`);
    }
    const summary = parsed as Record<string, unknown>;
    const trigger = summary.trigger;
    if (trigger !== 'auto' && trigger !== 'manual') {
      throw new TypeError(`CompressionBlock ${recordId} has an invalid trigger.`);
    }
    const triggerReason = optionalCompressionTriggerReason(summary.triggerReason);
    const triggerTokenSource = optionalCompressionTokenSource(summary.triggerTokenSource);
    const encoded = Buffer.from(JSON.stringify(toWirePlain({
      title,
      trigger,
      methodKind: requireCompressionMethodKind(summary.methodKind),
      ...(triggerReason ? { triggerReason } : {}),
      ...(triggerTokenSource ? { triggerTokenSource } : {}),
      ...compressionPresentationTokens(summary),
      ...(compressionResultSizeCounted(summary) ? {} : { resultSizeUncounted: true })
    })), 'utf8');
    this.compressionPresentationCache.delete(cacheKey);
    this.compressionPresentationCache.set(cacheKey, encoded);
    if (this.compressionPresentationCache.size > IMMUTABLE_DETAIL_JSON_CACHE_ENTRIES) {
      const oldest = this.compressionPresentationCache.keys().next().value;
      if (oldest !== undefined) this.compressionPresentationCache.delete(oldest);
    }
    return encoded;
  }

  private async materializeFileChangeDiff(recordId: string): Promise<Buffer> {
    const member = await this.requireExisting('FileChangeSetMember', recordId);
    const operation = requireFileChangeOperation(member.operation);
    const targetPath = requirePhaseFText(member.target_path, 'FileChangeSetMember.target_path');
    const identity = JSON.stringify([operation, targetPath, member.base_content_object_id, member.target_content_object_id]);
    const cached = this.fileDiffDetails.get(recordId);
    if (cached?.identity === identity) {
      this.fileDiffDetails.delete(recordId);
      this.fileDiffDetails.set(recordId, cached);
      return cached.bytes;
    }
    const pending = this.pendingFileDiffDetails.get(recordId);
    if (pending?.identity === identity) return pending.result;
    // Concurrent first pages share reads and diff work; limit outstanding CAS reads
    // as well as the downstream worker queue, which has its own byte admission.
    if (this.pendingFileDiffDetails.size >= FILE_DIFF_DETAIL_CACHE_ENTRIES) {
      throw new FileDiffPreviewBusyError();
    }
    const result = this.buildFileChangeDiff(recordId, member, operation, targetPath).then((bytes) => {
      const prior = this.fileDiffDetails.get(recordId);
      if (prior) {
        this.fileDiffDetailBytes -= prior.bytes.length;
        this.fileDiffDetails.delete(recordId);
      }
      if (bytes.length <= FILE_DIFF_DETAIL_CACHE_BYTES) {
        while (this.fileDiffDetails.size >= FILE_DIFF_DETAIL_CACHE_ENTRIES
          || this.fileDiffDetailBytes + bytes.length > FILE_DIFF_DETAIL_CACHE_BYTES) {
          const oldest = this.fileDiffDetails.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          this.fileDiffDetailBytes -= this.fileDiffDetails.get(oldest)!.bytes.length;
          this.fileDiffDetails.delete(oldest);
        }
        this.fileDiffDetails.set(recordId, { identity, bytes });
        this.fileDiffDetailBytes += bytes.length;
      }
      return bytes;
    }).finally(() => {
      if (this.pendingFileDiffDetails.get(recordId)?.result === result) this.pendingFileDiffDetails.delete(recordId);
    });
    this.pendingFileDiffDetails.set(recordId, { identity, result });
    return result;
  }

  private async buildFileChangeDiff(
    recordId: string, member: DomainRow, operation: ReturnType<typeof requireFileChangeOperation>, targetPath: string
  ): Promise<Buffer> {
    const base = await this.readOptionalContentMetadata(member.base_content_object_id, 'FileChangeSetMember.base_content_object_id');
    const target = await this.readOptionalContentMetadata(member.target_content_object_id, 'FileChangeSetMember.target_content_object_id');
    // Reserve before reading CAS: buffers + worst-case decoded UTF-16 strings.
    const reserved = 3n * ((base ? requireRuntimeNonNegativeBigInt(base.byte_length, 'base.byte_length') : 0n)
      + (target ? requireRuntimeNonNegativeBigInt(target.byte_length, 'target.byte_length') : 0n));
    if (reserved > BigInt(FILE_DIFF_INPUT_BYTES)) throw new FileDiffPreviewTooLargeError();
    if (reserved > BigInt(FILE_DIFF_INPUT_BYTES - this.fileDiffInputBytes)) throw new FileDiffPreviewBusyError();
    const reservedBytes = Number(reserved);
    this.fileDiffInputBytes += reservedBytes;
    try {
      const baseContent = base ? await this.contentStore.read(base) : Buffer.alloc(0);
      const targetContent = target ? await this.contentStore.read(target) : Buffer.alloc(0);
      const before = decodeUtf8DiffContent(baseContent, 'base');
      const after = decodeUtf8DiffContent(targetContent, 'target');
      const diff = operation === 'create_directory' || operation === 'delete_directory_tree'
        ? undefined
        : await buildFileDiffRecordAsync(targetPath, before, after, operation !== 'create_file');
      return Buffer.from(JSON.stringify(toWirePlain({
        memberId: recordId,
        operation,
        path: targetPath,
        action: operation === 'create_file'
          ? 'created'
          : operation === 'delete_file' || operation === 'delete_directory_tree'
            ? 'deleted'
            : operation === 'create_directory'
              ? 'created-directory'
              : 'modified',
        ...(diff ? { diff } : {})
      })), 'utf8');
    } finally {
      this.fileDiffInputBytes -= reservedBytes;
    }
  }

  private async materializeTurnIntentPreview(
    recordId: string,
    conversationId?: string | null
  ): Promise<Buffer> {
    const current = await this.turnIntentCurrentContent(recordId, conversationId);
    let metadata = await this.requireExisting(
      'ContentObject',
      current.contentObjectId
    ) as ContentObjectMetadata;
    let position = initialGuidancePosition(requirePhaseFText(current.intent.created_at, 'TurnIntent.created_at'));
    let hold: 'none' | 'paused' = 'none';
    if (metadata.content_type === TURN_INTENT_ENVELOPE_CONTENT_TYPE) {
      const envelopeSource = (await this.contentStore.read(metadata)).toString('utf8');
      const inputEnvelope = parseInputTurnIntentEnvelopeText(envelopeSource);
      if (!inputEnvelope) {
        const runtimeEnvelope = parseRuntimeContinuationTurnIntentEnvelopeText(envelopeSource);
        if (!runtimeEnvelope) throw new Error(`TurnIntent ${recordId} has an unsupported envelope kind.`);
        const preview = await this.materializeRuntimeContinuationTurnIntentPreview(
          recordId,
          current,
          runtimeEnvelope
        );
        return Buffer.from(JSON.stringify(toWirePlain(preview)), 'utf8');
      }
      metadata = await this.requireExisting(
        'ContentObject',
        inputEnvelope.messageContentObjectId
      ) as ContentObjectMetadata;
      position = inputEnvelope.guidance.position;
      hold = inputEnvelope.guidance.hold;
    }
    const source = (await this.messageContents.read(metadata)).toString('utf8');
    let text = '';
    let hasAttachments = false;
    if (logicalMessageContentType(metadata.content_type) === 'application/vnd.limcode.message+json') {
      try {
        const parsed = JSON.parse(source) as { parts?: unknown };
        if (Array.isArray(parsed.parts)) {
          text = parsed.parts.flatMap((part) => {
            if (!part || typeof part !== 'object' || Array.isArray(part)) return [];
            const value = part as { text?: unknown; thought?: unknown };
            return typeof value.text === 'string' && value.thought !== true ? [value.text] : [];
          }).join('');
          hasAttachments = parsed.parts.some((part) =>
            Boolean(
              part
              && typeof part === 'object'
              && !Array.isArray(part)
              && ('inlineData' in part || 'fileData' in part)
            )
          );
        }
      } catch {
        text = '';
      }
    } else {
      text = source;
    }
    const editorText = text.trim();
    const characters = Array.from(editorText);
    const truncated = characters.length > TURN_INTENT_PREVIEW_TEXT_CHARACTERS;
    const visibleText = characters.slice(0, TURN_INTENT_PREVIEW_TEXT_CHARACTERS).join('');
    const preview: ReliableKernelTurnIntentPreview = {
      version: 3,
      kind: 'guidance',
      text: visibleText,
      editorText,
      hasAttachments,
      truncated,
      revisionSeq: current.revisionSeq,
      position,
      hold
    };
    return Buffer.from(JSON.stringify(toWirePlain(preview)), 'utf8');
  }

  private async materializeRuntimeContinuationTurnIntentPreview(
    recordId: string,
    current: { contentObjectId: string; revisionSeq: string; intent: DomainRow },
    envelope: RuntimeContinuationTurnIntentEnvelope
  ): Promise<ReliableKernelRuntimeContinuationTurnIntentPreview> {
    const links = await this.listRows('RuntimeDeliveryIntentLink', { turn_intent_id: recordId }, 2);
    if (links.length !== 1) {
      throw new Error(`Runtime continuation TurnIntent ${recordId} must have one RuntimeDeliveryIntentLink.`);
    }
    const deliveryId = requirePhaseFId(
      links[0]!.delivery_id,
      'RuntimeDeliveryIntentLink.delivery_id'
    );
    const delivery = await this.requireExisting('RuntimeDelivery', deliveryId);
    if (delivery.target_conversation_id !== current.intent.conversation_id) {
      throw new Error(`RuntimeDelivery ${deliveryId} targets a different Conversation than TurnIntent ${recordId}.`);
    }
    if (delivery.phase !== 'next_turn') {
      throw new Error(`Runtime continuation TurnIntent ${recordId} requires a next_turn RuntimeDelivery.`);
    }
    const inboxItemId = requirePhaseFId(
      delivery.inbox_item_id,
      'RuntimeDelivery.inbox_item_id'
    );
    const inbox = await this.requireExisting('RuntimeInboxItem', inboxItemId);
    const source = await this.materializeRuntimeContinuationSource(inbox, inboxItemId);
    return {
      version: 3,
      kind: 'runtime_continuation',
      revisionSeq: current.revisionSeq,
      sourceTurnId: envelope.sourceTurnId,
      deliveryId,
      deliveryState: requirePhaseFText(delivery.state, 'RuntimeDelivery.state'),
      phase: requirePhaseFText(delivery.phase, 'RuntimeDelivery.phase'),
      source
    };
  }

  private async materializeRuntimeContinuationSource(
    inbox: DomainRow,
    inboxItemId: string
  ): Promise<ReliableKernelRuntimeContinuationSource> {
    const sourceId = requirePhaseFId(inbox.source_id, 'RuntimeInboxItem.source_id');
    if (inbox.source_kind === 'process_receipt') {
      const receipt = await this.requireExisting('ProcessReceipt', sourceId);
      const processId = requirePhaseFId(receipt.process_id, 'ProcessReceipt.process_id');
      const processBarrier = await this.database.snapshot([
        DOMAIN_REPOSITORIES.domain('Process').get(processId),
        DOMAIN_REPOSITORIES.domain('ProcessOriginLink').list({ where: { process_id: processId }, limit: 2 })
      ]);
      const process = processBarrier.snapshot[0] as DomainRow | null;
      if (!process) throw new Error(`Process ${processId} does not exist.`);
      const origins = processBarrier.snapshot[1] as DomainRow[];
      if (!Array.isArray(origins) || origins.length !== 1) throw new Error(`Process ${processId} must have one ProcessOriginLink.`);
      const toolCallId = requirePhaseFId(origins[0]!.tool_call_id, 'ProcessOriginLink.tool_call_id');
      const toolCall = await this.requireExisting('ToolCall', toolCallId);
      const commandPreview = await this.runtimeProcessCommandPreview(toolCall);
      const exitCode = optionalRuntimeIntegerText(receipt.exit_code, 'ProcessReceipt.exit_code');
      const exitSignal = receipt.exit_signal === null
        ? undefined
        : requirePhaseFText(receipt.exit_signal, 'ProcessReceipt.exit_signal');
      return {
        kind: 'background_process',
        inboxItemId,
        sourceId,
        processId,
        processReceiptId: sourceId,
        processStatus: requirePhaseFText(process.status, 'Process.status'),
        outcome: requirePhaseFText(receipt.outcome, 'ProcessReceipt.outcome'),
        ...(commandPreview ? { commandPreview } : {}),
        toolCallId,
        ...(exitCode ? { exitCode } : {}),
        ...(exitSignal ? { exitSignal } : {})
      };
    }
    if (inbox.source_kind === 'collaboration_message') {
      const collabBarrier = await this.database.snapshot([
        DOMAIN_REPOSITORIES.domain('CollaborationMessage').get(sourceId),
        DOMAIN_REPOSITORIES.domain('CollaborationMessageSourceLink').list({ where: { message_id: sourceId }, limit: 2 }),
        DOMAIN_REPOSITORIES.domain('CollaborationMessagePayloadLink').list({ where: { message_id: sourceId }, limit: 2 }),
        DOMAIN_REPOSITORIES.domain('CollaborationMessageTargetLink').list({
          where: { message_id: sourceId, inbox_item_id: inboxItemId },
          limit: 2
        })
      ]);
      const message = collabBarrier.snapshot[0] as DomainRow | null;
      if (!message) throw new Error(`CollaborationMessage ${sourceId} does not exist.`);
      if (message.mode !== 'message' && message.mode !== 'followup') throw new Error('Invalid CollaborationMessage mode.');
      const sources = collabBarrier.snapshot[1] as DomainRow[];
      const payloads = collabBarrier.snapshot[2] as DomainRow[];
      const targets = collabBarrier.snapshot[3] as DomainRow[];
      if (sources.length !== 1 || payloads.length !== 1 || targets.length !== 1) {
        throw new Error('Collaboration message preview requires exact source, payload and destination links.');
      }
      const metadata = await this.requireExisting('ContentObject', String(payloads[0]!.content_object_id)) as ContentObjectMetadata;
      if (metadata.content_type !== 'text/vnd.limcode.collaboration-message' || BigInt(metadata.byte_length) > BigInt(AGENT_MESSAGE_MAX_TEXT_BYTES)) {
        throw new Error('Collaboration message preview payload violates its content contract.');
      }
      const text = (await this.contentStore.read(metadata)).toString('utf8');
      return { kind: 'collaboration_message', inboxItemId, sourceId,
        sourceConversationId: requirePhaseFId(sources[0]!.conversation_id, 'CollaborationMessageSourceLink.conversation_id'),
        mode: message.mode, textPreview: boundedTurnIntentSourceText(text, 320) ?? '' };
    }
    if (inbox.source_kind !== 'answer_submission') {
      throw new Error(`RuntimeInboxItem ${inboxItemId} has unsupported source kind ${String(inbox.source_kind)}.`);
    }
    const submissionBarrier = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('AnswerSubmission').get(sourceId),
      DOMAIN_REPOSITORIES.domain('AnswerPayload').list({ where: { submission_id: sourceId }, limit: 2 })
    ]);
    const submission = submissionBarrier.snapshot[0] as DomainRow | null;
    if (!submission) throw new Error(`AnswerSubmission ${sourceId} does not exist.`);
    const payloads = submissionBarrier.snapshot[1] as DomainRow[];
    const bridge = await this.requireExisting(
      'AnswerBridge',
      requirePhaseFId(submission.answer_bridge_id, 'AnswerSubmission.answer_bridge_id')
    );
    const childExecutionId = requirePhaseFId(
      bridge.child_execution_id,
      'AnswerBridge.child_execution_id'
    );
    const child = await this.requireExisting('ChildExecution', childExecutionId);
    const childConversationId = requirePhaseFId(
      child.child_conversation_id,
      'ChildExecution.child_conversation_id'
    );
    const agentLinks = await this.listRows('AgentConversationLink', {
      conversation_id: childConversationId,
      role: 'default'
    }, 2);
    if (agentLinks.length !== 1) {
      throw new Error(`Child Conversation ${childConversationId} must have one default AgentConversationLink.`);
    }
    if (payloads.length !== 1) throw new Error(`AnswerSubmission ${sourceId} must have one AnswerPayload.`);
    const outcome = answerSubmissionClientOutcome(submission, childExecutionId);
    const title = payloads[0]!.title === null
      ? undefined
      : boundedTurnIntentSourceText(
          requirePhaseFText(payloads[0]!.title, 'AnswerPayload.title'),
          TURN_INTENT_SOURCE_LABEL_CHARACTERS
        );
    return {
      kind: 'subagent',
      inboxItemId,
      sourceId,
      submissionId: sourceId,
      childExecutionId,
      childConversationId,
      childStatus: requirePhaseFText(child.status, 'ChildExecution.status'),
      outcome,
      agentId: requirePhaseFId(agentLinks[0]!.agent_id, 'AgentConversationLink.agent_id'),
      ...(title ? { title } : {})
    };
  }

  private async runtimeProcessCommandPreview(toolCall: DomainRow): Promise<string | undefined> {
    const metadata = await this.requireExisting(
      'ContentObject',
      requirePhaseFId(toolCall.arguments_object_id, 'ToolCall.arguments_object_id')
    ) as ContentObjectMetadata;
    const byteLength = requireRuntimeNonNegativeBigInt(
      metadata.byte_length,
      'ToolCall arguments ContentObject.byte_length'
    );
    if (byteLength > BigInt(TURN_INTENT_SOURCE_ARGUMENTS_MAX_BYTES)) return undefined;
    try {
      const parsed = JSON.parse((await this.contentStore.read(metadata)).toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const command = (parsed as Record<string, unknown>).command;
      return typeof command === 'string'
        ? boundedTurnIntentSourceText(command, TURN_INTENT_SOURCE_LABEL_CHARACTERS)
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async readOptionalContentMetadata(value: unknown, label: string): Promise<ContentObjectMetadata | null> {
    if (value === null) return null;
    return await this.requireExisting('ContentObject', requirePhaseFId(value, label)) as ContentObjectMetadata;
  }

  private async resolveContentObjectId(
    kind: Exclude<
      ClientDetailKind,
      'message-content-item' | 'message-content-items' | 'context-projection-detail' | 'file-change-diff' | 'turn-intent-preview' | 'model-request-purpose' | 'compression-presentation' | 'process-stdout' | 'process-stderr'
    >,
    recordId: string,
    conversationId?: string | null
  ): Promise<string> {
    switch (kind) {
      case 'message-content':
        return this.objectIdFromRow('MessageRevision', recordId, 'content_object_id');
      case 'tool-arguments-content':
        return this.objectIdFromRow('ToolCall', recordId, 'arguments_object_id');
      case 'tool-result-content': {
        const outcome = await this.maybeGet('ToolOutcome', recordId)
          ?? (await this.listRows('ToolOutcome', { tool_call_id: recordId }, 2))[0];
        if (!outcome) throw new Error(`Tool result ${recordId} does not exist.`);
        return requirePhaseFId(outcome.content_object_id, 'ToolOutcome.content_object_id');
      }
      case 'tool-event-content':
        return this.objectIdFromRow('ToolCallEvent', recordId, 'content_object_id');
      case 'interaction-prompt':
        return this.objectIdFromRow('InteractionRequest', recordId, 'prompt_object_id');
      case 'file-change-base-content':
        return this.objectIdFromRow('FileChangeSetMember', recordId, 'base_content_object_id');
      case 'file-change-content':
        return this.objectIdFromRow('FileChangeSetMember', recordId, 'target_content_object_id');
      case 'process-output':
        return this.objectIdFromRow('ProcessOutputChunk', recordId, 'content_object_id');
      case 'accepted-answer-content': {
        const presentation = await this.requireExisting('RuntimeDeliveryAnswerPresentation', recordId);
        if (!conversationId || presentation.conversation_id !== conversationId) throw new Error('Accepted answer is outside the requesting Conversation.');
        return requirePhaseFId(presentation.body_content_object_id, 'RuntimeDeliveryAnswerPresentation.body_content_object_id');
      }
      case 'answer-content': {
        const payload = await this.maybeGet('AnswerPayload', recordId)
          ?? (await this.listRows('AnswerPayload', { submission_id: recordId }, 2))[0];
        if (!payload) throw new Error(`Answer detail ${recordId} does not exist.`);
        return requirePhaseFId(payload.content_object_id, 'AnswerPayload.content_object_id');
      }
      case 'compression-content':
        return this.compressionObjectId(recordId, 'summary_object_id', conversationId);
      case 'compression-title':
        return this.compressionObjectId(recordId, 'title_object_id', conversationId);
    }
  }

  private async turnIntentCurrentContent(
    recordId: string,
    conversationId?: string | null
  ): Promise<{ contentObjectId: string; revisionSeq: string; intent: DomainRow }> {
    const intent = await this.requireExisting('TurnIntent', recordId);
    const scopedConversationId = conversationId == null
      ? null
      : requirePhaseFId(conversationId, 'detail.conversationId');
    const childLinks = await this.listRows('ChildExecutionIntentLink', {
      turn_intent_id: recordId
    }, 1);
    if (
      !scopedConversationId
      || intent.conversation_id !== scopedConversationId
      || intent.state !== 'queued'
      || intent.turn_id !== null
      || childLinks.length > 0
    ) {
      throw new Error(`TurnIntent ${recordId} is not visible in the active Conversation queue.`);
    }
    const barrier = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('TurnIntentRevision').list({
        where: { intent_id: recordId },
        orderBy: { column: 'revision_seq', direction: 'desc' },
        limit: 1
      })
    ]);
    const revisions = barrier.snapshot[0];
    if (!Array.isArray(revisions) || revisions.length !== 1) {
      throw new Error(`TurnIntent ${recordId} does not have one current content revision.`);
    }
    return {
      contentObjectId: requirePhaseFId(
        revisions[0]!.content_object_id,
        'TurnIntentRevision.content_object_id'
      ),
      revisionSeq: requireRuntimeNonNegativeBigInt(
        revisions[0]!.revision_seq,
        'TurnIntentRevision.revision_seq'
      ).toString(),
      intent
    };
  }

  private async compressionObjectId(
    recordId: string,
    field: 'summary_object_id' | 'title_object_id',
    conversationId?: string | null
  ): Promise<string> {
    const block = await this.requireExisting('CompressionBlock', recordId);
    if (conversationId !== undefined) {
      const scopedConversationId = conversationId === null
        ? null
        : requirePhaseFId(conversationId, 'detail.conversationId');
      if (!scopedConversationId || block.conversation_id !== scopedConversationId) {
        throw new Error(`CompressionBlock ${recordId} is not visible in the active Conversation.`);
      }
    }
    return requirePhaseFId(block[field], `CompressionBlock.${field}`);
  }

  private async objectIdFromRow(domain: string, id: string, field: string): Promise<string> {
    const row = await this.requireExisting(domain, id);
    return requirePhaseFId(row[field], `${domain}.${field}`);
  }

  private async listRows(domain: string, where: DomainRow, limit: number): Promise<DomainRow[]> {
    const barrier = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain(domain).list({ where, limit })
    ]);
    const rows = barrier.snapshot[0];
    if (!Array.isArray(rows)) throw new TypeError(`${domain} detail lookup did not return rows.`);
    return rows;
  }

  private async maybeGet(domain: string, id: string): Promise<DomainRow | null> {
    const barrier = await this.database.snapshot([DOMAIN_REPOSITORIES.domain(domain).get(id)]);
    return barrier.snapshot[0] as DomainRow | null;
  }

  private async requireExisting(domain: string, id: string): Promise<DomainRow> {
    const row = await this.maybeGet(domain, id);
    if (!row) throw new Error(`${domain} ${id} does not exist.`);
    return row;
  }
}

function optionalRuntimeIntegerText(value: unknown, label: string): string | undefined {
  if (value === null) return undefined;
  if (typeof value !== 'bigint') throw new TypeError(`${label} must be a SQLite INTEGER or NULL.`);
  return value.toString();
}

function boundedTurnIntentSourceText(value: string, maxCharacters: number): string | undefined {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  const characters = Array.from(normalized);
  return characters.length <= maxCharacters
    ? normalized
    : `${characters.slice(0, Math.max(0, maxCharacters - 1)).join('')}…`;
}

function requireFileChangeOperation(value: unknown): 'create_file' | 'replace_file' | 'delete_file' | 'create_directory' | 'delete_directory_tree' {
  if (!['create_file', 'replace_file', 'delete_file', 'create_directory', 'delete_directory_tree'].includes(String(value))) {
    throw new TypeError(`Unsupported FileChangeSetMember operation: ${String(value)}.`);
  }
  return value as 'create_file' | 'replace_file' | 'delete_file' | 'create_directory' | 'delete_directory_tree';
}

function optionalCompressionTriggerReason(
  value: unknown
): 'manual' | 'configured_threshold' | 'provider_context_overflow' | undefined {
  if (value === undefined) return undefined;
  if (value === 'manual' || value === 'configured_threshold' || value === 'provider_context_overflow') return value;
  throw new TypeError(`Unsupported compression trigger reason: ${String(value)}.`);
}

function optionalCompressionTokenSource(
  value: unknown
): 'provider-observed-delta' | 'compression-output' | 'semantic' | undefined {
  if (value === undefined) return undefined;
  if (value === 'provider-observed-delta' || value === 'compression-output' || value === 'semantic') return value;
  throw new TypeError(`Unsupported compression token source: ${String(value)}.`);
}

function compressionPresentationTokens(summary: Record<string, unknown>): Record<string, number> {
  const fields = [
    'triggerTokens',
    'configuredThresholdTokens',
    'estimatedTokensBefore',
    'contextTokensBefore',
    'estimatedTokensAfter',
    'calibratedTokensBefore',
    'calibratedTokensAfter',
    'providerInputTokens',
    'providerOutputTokens'
  ] as const;
  return Object.fromEntries(fields.flatMap((field) => {
    const value = summary[field];
    if (value === undefined) return [];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`Compression presentation ${field} must be a non-negative safe integer.`);
    }
    return [[field, value] as const];
  }));
}

function requireCompressionMethodKind(value: unknown): string {
  const allowed = [
    'provider_native',
    'llm_summary',
    'segmented_summary',
    'deterministic_summary',
    'manual_summary'
  ];
  if (!allowed.includes(String(value))) {
    throw new TypeError(`Unsupported compression method: ${String(value)}.`);
  }
  return String(value);
}

function decodeUtf8DiffContent(bytes: Buffer, role: string): string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw new Error(`File change ${role} content is not exact UTF-8 text and cannot be rendered as an inline Diff.`);
  }
  return text;
}

const LIVE_SNAPSHOT_WINDOW_ROOT_DOMAINS = new Set([
  'Message',
  'Turn',
  'ConversationProjectLink',
  'ConversationReuseLink',
  'ConversationBranchLink',
  'ConversationOriginLink',
  'AgentConversationLink',
  'ConversationCommandReceipt',
  'TurnIntent',
  'CompressionBlock',
  // Process rows are closure-owned by visible ToolCalls (plus pinned running processes) and
  // evicted atomically with their Message by planMessageWindowEviction, like FileChangeSet and
  // InteractionRequest. Keeping Process here would force a commit_scope snapshot on every commit
  // whenever 200 visible messages span more than 200 bash/shell processes.
  'ChildExecution',
  'AnswerSubmission',
  'RuntimeDelivery',
  'CollaborationMessage',
  'RuntimeDeliveryTimelineLink',
  'RuntimeDeliveryAnswerPresentation',
  'CollaborationSendTimelineLink'
]);

function liveSnapshotRootLimit(domain: string): number {
  return CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE
    * (domain === 'RuntimeDeliveryTimelineLink' || domain === 'RuntimeDeliveryAnswerPresentation' ? 2 : 1);
}

/** Text links which are intentionally not SQLite foreign keys still need an explicit type. */
const EXPLICIT_REFERENCE_DOMAINS: Readonly<Record<string, string>> = Object.freeze({
  conversation_id: 'Conversation',
  target_conversation_id: 'Conversation',
  source_conversation_id: 'Conversation',
  child_conversation_id: 'Conversation',
  project_context_id: 'ProjectContext',
  turn_id: 'Turn',
  target_turn_id: 'Turn',
  parent_turn_id: 'Turn',
  source_turn_id: 'Turn',
  message_id: 'Message',
  revision_id: 'MessageRevision',
  message_revision_id: 'MessageRevision',
  source_message_revision_id: 'MessageRevision',
  tool_call_id: 'ToolCall',
  source_tool_call_id: 'ToolCall',
  model_request_id: 'ModelRequest',
  request_id: 'InteractionRequest',
  process_id: 'Process',
  change_set_id: 'FileChangeSet',
  child_execution_id: 'ChildExecution',
  parent_child_execution_id: 'ChildExecution',
  answer_bridge_id: 'AnswerBridge',
  current_submission_id: 'AnswerSubmission',
  submission_id: 'AnswerSubmission',
  inbox_item_id: 'RuntimeInboxItem',
  delivery_id: 'RuntimeDelivery',
  retry_of_delivery_id: 'RuntimeDelivery',
  root_id: 'ContextSequenceRoot'
});

const CLIENT_PROJECTION_ARRAY_DOMAINS: Readonly<Record<string, string>> = Object.freeze({
  messages: 'Message',
  projectContexts: 'ProjectContext',
  conversationProjectLinks: 'ConversationProjectLink',
  conversationReuseLinks: 'ConversationReuseLink',
  conversationBranchLinks: 'ConversationBranchLink',
  conversationOriginLinks: 'ConversationOriginLink',
  agentConversationLinks: 'AgentConversationLink',
  commandReceipts: 'ConversationCommandReceipt',
  queuedTurnIntents: 'TurnIntent',
  compressionBlocks: 'CompressionBlock',
  conversationContextStatuses: 'ConversationContextStatus',
  turns: 'Turn',
  executionLeases: 'ExecutionLease',
  turnTerminations: 'TurnTermination',
  turnExecutorLinks: 'TurnExecutorLink',
  modelRequests: 'ModelRequest',
  modelContextProjections: 'ModelContextProjection',
  modelRequestMessageLinks: 'ModelRequestMessageLink',
  messageTurnLinks: 'MessageTurnLink',
  toolCalls: 'ToolCall',
  toolCallSourceLinks: 'ToolCallSourceLink',
  toolCallPolicySnapshots: 'ToolCallPolicySnapshot',
  toolCallEvents: 'ToolCallEvent',
  toolExecutions: 'ToolExecution',
  toolOutcomes: 'ToolOutcome',
  toolModelResults: 'ToolModelResult',
  toolResultArtifacts: 'ToolResultArtifact',
  interactionRequests: 'InteractionRequest',
  interactionOwnerLinks: 'InteractionOwnerLink',
  interactionToolCallLinks: 'InteractionToolCallLink',
  interactionResponses: 'InteractionResponse',
  fileChangeSets: 'FileChangeSet',
  fileChangeSetMembers: 'FileChangeSetMember',
  fileChangeDecisions: 'FileChangeDecision',
  fileMutationReceipts: 'FileMutationReceipt',
  fileMutationReceiptMembers: 'FileMutationReceiptMember',
  processes: 'Process',
  processOriginLinks: 'ProcessOriginLink',
  processOutputChunks: 'ProcessOutputChunk',
  processReceipts: 'ProcessReceipt',
  childExecutions: 'ChildExecution',
  childExecutionParentLinks: 'ChildExecutionParentLink',
  childExecutionTurnLinks: 'ChildExecutionTurnLink',
  childExecutionActiveTurnLinks: 'ChildExecutionActiveTurnLink',
  childTurns: 'Turn',
  childExecutionLeases: 'ExecutionLease',
  childTurnTerminations: 'TurnTermination',
  childTurnExecutorLinks: 'TurnExecutorLink',
  childExecutionActivities: 'ChildExecutionActivity',
  answerBridges: 'AnswerBridge',
  answerSubmissions: 'AnswerSubmission',
  runtimeInboxItems: 'RuntimeInboxItem',
  runtimeDeliveries: 'RuntimeDelivery',
  runtimeDeliveryIntentLinks: 'RuntimeDeliveryIntentLink',
  runtimeDeliveryTimelineLinks: 'RuntimeDeliveryTimelineLink',
  runtimeDeliveryAnswerPresentations: 'RuntimeDeliveryAnswerPresentation',
  collaborationSendTimelineLinks: 'CollaborationSendTimelineLink',
    collaborationMessages: 'CollaborationMessage',
    collaborationMessageSourceLinks: 'CollaborationMessageSourceLink',
    collaborationMessageTargetLinks: 'CollaborationMessageTargetLink',
    collaborationMessageReplyLinks: 'CollaborationMessageReplyLink',
    collaborationRequests: 'CollaborationRequest',
    collaborationRequestTurnLinks: 'CollaborationRequestTurnLink'
});

function recordKey(domain: string, id: string): string {
  return `${domain}\0${id}`;
}

function referenceDomain(domain: string, field: string): string | undefined {
  const schema = RUNTIME_DOMAIN_SCHEMA_BY_KEY.get(domain);
  const column = schema?.columns.find((candidate) => candidate.name === field);
  if (column?.references) return RUNTIME_DOMAIN_SCHEMA_BY_TABLE.get(column.references.table)?.key;
  return EXPLICIT_REFERENCE_DOMAINS[field];
}

function typedRecordReferenceKeys(
  domain: string,
  record: Record<string, unknown>
): Set<string> {
  const references = new Set<string>();
  for (const [field, value] of Object.entries(record)) {
    if (typeof value !== 'string' || !value) continue;
    const targetDomain = referenceDomain(domain, field);
    if (targetDomain) references.add(recordKey(targetDomain, value));
  }
  return references;
}

const INDEXED_MATERIALIZED_FIELDS = [
  'turn_id',
  'message_id',
  'model_request_id',
  'owner_id',
  'tool_call_id',
  'source_tool_call_id',
  'process_id',
  'request_id',
  'change_set_id',
  'receipt_id'
] as const;

const INDEXED_MATERIALIZED_FIELDS_SET = new Set<string>(INDEXED_MATERIALIZED_FIELDS);

function domainFieldValueKey(domain: string, field: string, value: string): string {
  return `${domain}\0${field}\0${value}`;
}

function indexMaterializedRecordFields(
  indexMap: Map<string, Set<string>>,
  domain: string,
  ownKey: string,
  record: Record<string, unknown>
): void {
  for (let i = 0; i < INDEXED_MATERIALIZED_FIELDS.length; i += 1) {
    const field = INDEXED_MATERIALIZED_FIELDS[i]!;
    const value = record[field];
    if (typeof value !== 'string' || !value) continue;
    const key = domainFieldValueKey(domain, field, value);
    let bucket = indexMap.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      indexMap.set(key, bucket);
    }
    bucket.add(ownKey);
  }
}

function unindexMaterializedRecordFields(
  indexMap: Map<string, Set<string>>,
  domain: string,
  ownKey: string,
  record: Record<string, unknown> | undefined
): void {
  if (!record) return;
  for (let i = 0; i < INDEXED_MATERIALIZED_FIELDS.length; i += 1) {
    const field = INDEXED_MATERIALIZED_FIELDS[i]!;
    const value = record[field];
    if (typeof value !== 'string' || !value) continue;
    const key = domainFieldValueKey(domain, field, value);
    const bucket = indexMap.get(key);
    if (!bucket) continue;
    bucket.delete(ownKey);
    if (bucket.size === 0) indexMap.delete(key);
  }
}

function retainReverseReference(
  reverseMap: Map<string, Set<string>>,
  sourceKey: string,
  targetKey: string
): void {
  let referrers = reverseMap.get(targetKey);
  if (!referrers) {
    referrers = new Set<string>();
    reverseMap.set(targetKey, referrers);
  }
  referrers.add(sourceKey);
}

function releaseReverseReference(
  reverseMap: Map<string, Set<string>>,
  sourceKey: string,
  targetKey: string
): void {
  const referrers = reverseMap.get(targetKey);
  if (!referrers) return;
  referrers.delete(sourceKey);
  if (referrers.size === 0) reverseMap.delete(targetKey);
}

function retainMaterializedRecordReferences(
  session: ClientFeedSession,
  domain: string,
  id: string,
  record: Record<string, unknown>
): void {
  const ownKey = recordKey(domain, id);
  const references = typedRecordReferenceKeys(domain, record);
  references.add(ownKey);
  session.materializedRecordReferences.set(ownKey, references);
  for (const reference of references) {
    retainActiveRecordKey(session, reference);
    retainReverseReference(session.materializedReverseReferences, ownKey, reference);
  }
}

function releaseMaterializedRecordReferences(session: ClientFeedSession, ownKey: string): void {
  const references = session.materializedRecordReferences.get(ownKey);
  if (!references) return;
  session.materializedRecordReferences.delete(ownKey);
  for (const reference of references) {
    releaseActiveRecordKey(session, reference);
    releaseReverseReference(session.materializedReverseReferences, ownKey, reference);
  }
}

function removeMaterializedRecord(session: ClientFeedSession, ownKey: string): void {
  if (!session.materializedRecordKeys.has(ownKey)) return;
  const domain = recordDomainFromKey(ownKey);
  const id = recordIdFromKey(ownKey);
  const priorRecord = session.materializedRecords.get(ownKey);
  forgetScopedProjectionIdentity(session, domain, id, priorRecord);
  unindexMaterializedRecordFields(session.materializedByDomainFieldValue, domain, ownKey, priorRecord);
  releaseMaterializedRecordReferences(session, ownKey);
  forgetMessageDisplayFloor(session, ownKey);
  session.materializedRecordKeys.delete(ownKey);
  session.materializedRecords.delete(ownKey);
  session.materializedRecordTemporal.delete(ownKey);
  session.activeRuntimeWorkKeys.delete(ownKey);
  decrementRecordCount(session.activeRecordCounts, domain);
}

function isActiveRuntimeWorkRecord(domain: string, record: Record<string, unknown>): boolean {
  if (domain === 'Turn') return record.status === 'active';
  if (domain === 'Process') return record.status === 'running';
  if (domain === 'ChildExecution') {
    const status = record.status;
    return typeof status === 'string' && status !== 'idle' && status !== 'closed' && status !== 'needs_human';
  }
  return false;
}

function syncActiveRuntimeWorkKey(
  session: ClientFeedSession,
  domain: string,
  ownKey: string,
  record: Record<string, unknown>
): void {
  if (isActiveRuntimeWorkRecord(domain, record)) {
    session.activeRuntimeWorkKeys.add(ownKey);
  } else {
    session.activeRuntimeWorkKeys.delete(ownKey);
  }
}

function retainActiveRecordKey(session: ClientFeedSession, key: string): void {
  const next = (session.activeRecordKeyRefCounts.get(key) ?? 0) + 1;
  session.activeRecordKeyRefCounts.set(key, next);
  session.activeRecordKeys.add(key);
}

function releaseActiveRecordKey(session: ClientFeedSession, key: string): void {
  const next = Math.max(0, (session.activeRecordKeyRefCounts.get(key) ?? 0) - 1);
  if (next === 0) {
    session.activeRecordKeyRefCounts.delete(key);
    session.activeRecordKeys.delete(key);
  } else {
    session.activeRecordKeyRefCounts.set(key, next);
  }
}

function hasMaterializedReferenceFrom(
  session: ClientFeedSession,
  targetKey: string,
  sourceDomains: readonly string[]
): boolean {
  const referrers = session.materializedReverseReferences.get(targetKey);
  if (!referrers) return false;
  for (const sourceKey of referrers) {
    if (sourceDomains.some((domain) => sourceKey.startsWith(`${domain}\0`))) return true;
  }
  return false;
}

function rememberScopedProjectionIdentity(
  session: ClientFeedSession,
  domain: string,
  id: string,
  record: Record<string, unknown>
): void {
  if (domain === 'Turn' && record.conversation_id === session.activeConversationId) {
    session.primaryTurnIds.add(id);
    return;
  }
  if (
    domain === 'Message'
    && record.conversation_id === session.activeConversationId
    && record.deleted_at === null
    && (record.role === 'user' || record.role === 'model')
  ) {
    session.visibleMessageIds.add(id);
    return;
  }
  if (domain === 'ToolCall') {
    session.projectedToolCallIds.add(id);
    return;
  }
}

function forgetScopedProjectionIdentity(
  session: ClientFeedSession,
  domain: string,
  id: string,
  record?: Record<string, unknown>
): void {
  if (domain === 'Turn' && record?.conversation_id === session.activeConversationId) {
    session.primaryTurnIds.delete(id);
    return;
  }
  if (domain === 'Message') {
    session.visibleMessageIds.delete(id);
    return;
  }
  if (domain === 'ToolCall') session.projectedToolCallIds.delete(id);
}

function seedScopedProjectionIdentities(
  session: ClientFeedSession,
  projections: Record<string, PlainData>
): void {
  const activeTurns = projections.activeTurnSummary;
  if (isPlainRecord(activeTurns) && Array.isArray(activeTurns.turns)) {
    for (const turn of activeTurns.turns) {
      if (isPlainRecord(turn) && typeof turn.id === 'string') session.primaryTurnIds.add(turn.id);
    }
  }
  const tools = projections.activeToolAndInteractionSummary;
  if (isPlainRecord(tools) && Array.isArray(tools.toolCalls)) {
    for (const toolCall of tools.toolCalls) {
      if (isPlainRecord(toolCall) && typeof toolCall.id === 'string') session.projectedToolCallIds.add(toolCall.id);
    }
  }
}

function attachMessageDisplayFloor(
  session: ClientFeedSession,
  messageId: string,
  record: Record<string, unknown>
): Record<string, unknown> | undefined {
  const rawSequence = runtimeNonNegativeBigInt(record.message_seq);
  if (rawSequence === undefined || rawSequence === 0n) return undefined;
  const visible = record.deleted_at === null || record.deleted_at === undefined
    ? record.role === 'user' || record.role === 'model'
    : false;
  const existingFloor = session.messageDisplayFloors.get(messageId);
  if (existingFloor !== undefined) {
    if (!visible) return undefined;
    return { ...record, display_seq: existingFloor };
  }
  if (rawSequence <= session.latestMessageSeq) {
    // An update to an evicted/historical visible message can change every later display rank. A
    // bounded snapshot recomputes that rank atomically; hidden tool messages need no floor.
    return visible ? undefined : record;
  }
  session.latestMessageSeq = rawSequence;
  if (!visible) return record;
  session.latestVisibleMessageFloor += 1n;
  session.messageDisplayFloors.set(messageId, session.latestVisibleMessageFloor);
  return { ...record, display_seq: session.latestVisibleMessageFloor };
}

function forgetMessageDisplayFloor(session: ClientFeedSession, typedKey: string): void {
  if (!typedKey.startsWith('Message\0')) return;
  session.messageDisplayFloors.delete(recordIdFromKey(typedKey));
}

function runtimeNonNegativeBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) return BigInt(value);
  return undefined;
}

function plainNonNegativeBigInt(value: PlainData | undefined): bigint {
  const parsed = runtimeNonNegativeBigInt(value);
  return parsed ?? 0n;
}

function collectProjectionRecordKeys(
  value: PlainData,
  target: Set<string>,
  refCounts: Map<string, number>,
  records: Map<string, Record<string, unknown>>,
  referencesByRecord: Map<string, Set<string>>,
  reverseReferences: Map<string, Set<string>>,
  fieldIndex: Map<string, Set<string>>,
  counts: Map<string, number>,
  countedRecords: Set<string>,
  temporal: Map<string, string>
): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectProjectionRecordKeys(
        entry,
        target,
        refCounts,
        records,
        referencesByRecord,
        reverseReferences,
        fieldIndex,
        counts,
        countedRecords,
        temporal
      );
    }
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    const domain = CLIENT_PROJECTION_ARRAY_DOMAINS[key];
    if (domain && Array.isArray(nested)) {
      for (const entry of nested) {
        if (!isPlainRecord(entry)) continue;
        const id = entry.id;
        if (typeof id !== 'string' || !id) continue;
        const ownKey = recordKey(domain, id);
        if (!countedRecords.has(ownKey)) {
          countedRecords.add(ownKey);
          records.set(ownKey, entry);
          indexMaterializedRecordFields(fieldIndex, domain, ownKey, entry);
          incrementRecordCount(counts, domain);
          const references = typedRecordReferenceKeys(domain, entry);
          references.add(ownKey);
          referencesByRecord.set(ownKey, references);
          for (const reference of references) {
            const next = (refCounts.get(reference) ?? 0) + 1;
            refCounts.set(reference, next);
            target.add(reference);
            retainReverseReference(reverseReferences, ownKey, reference);
          }
        }
        temporal.set(ownKey, recordTemporalKey(domain, entry, id));
      }
    }
    collectProjectionRecordKeys(
      nested,
      target,
      refCounts,
      records,
      referencesByRecord,
      reverseReferences,
      fieldIndex,
      counts,
      countedRecords,
      temporal
    );
  }
}

function incrementRecordCount(counts: Map<string, number>, domain: string): number {
  const count = (counts.get(domain) ?? 0) + 1;
  counts.set(domain, count);
  return count;
}

function decrementRecordCount(counts: Map<string, number>, domain: string): void {
  const next = Math.max(0, (counts.get(domain) ?? 0) - 1);
  if (next === 0) counts.delete(domain);
  else counts.set(domain, next);
}

type MessageWindowEvictionPlan =
  | { kind: 'evict'; keys: string[] }
  | { kind: 'pinned' }
  | { kind: 'snapshot' };

const TERMINAL_TOOL_OWNED_DOMAINS = [
  'ToolCallPolicySnapshot',
  'ToolCallEvent',
  'ToolExecution',
  'ToolOutcome',
  'ToolModelResult',
  'ToolResultArtifact'
] as const;

function evictMessagesOutsideLiveWindow(
  session: ClientFeedSession
): { changes: ClientScopedRuntimeChange[]; requiresSnapshot: boolean } {
  const limit = BigInt(CLIENT_MESSAGE_WINDOW_LIMIT);
  if (session.latestVisibleMessageFloor <= limit) return { changes: [], requiresSnapshot: false };
  const cutoff = session.latestVisibleMessageFloor - limit;
  const candidates = [...session.messageDisplayFloors.entries()]
    .filter(([messageId, floor]) =>
      floor <= cutoff && session.materializedRecordKeys.has(recordKey('Message', messageId)))
    .sort((left, right) => left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : left[0].localeCompare(right[0]));
  const changes: ClientScopedRuntimeChange[] = [];
  for (const [messageId] of candidates) {
    const plan = planMessageWindowEviction(session, messageId);
    if (plan.kind === 'pinned') continue;
    if (plan.kind === 'snapshot') return { changes, requiresSnapshot: true };
    for (const key of plan.keys) {
      if (!session.materializedRecordKeys.has(key)) continue;
      const domain = recordDomainFromKey(key);
      const id = recordIdFromKey(key);
      removeMaterializedRecord(session, key);
      changes.push({ domain, kind: 'remove', id, removalCause: 'window-eviction' });
    }
  }
  return { changes, requiresSnapshot: false };
}

const TERMINAL_TURN_SATELLITE_DOMAINS = [
  'ExecutionLease',
  'TurnTermination',
  'TurnExecutorLink'
] as const;

function evictOverflowLeafAndTurnWindows(session: ClientFeedSession): ClientScopedRuntimeChange[] {
  const changes: ClientScopedRuntimeChange[] = [];

  if ((session.activeRecordCounts.get('ConversationCommandReceipt') ?? 0) > CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE) {
    const receipts: Array<{ key: string; id: string; temporal: string }> = [];
    for (const key of session.materializedRecordKeys) {
      if (!key.startsWith('ConversationCommandReceipt\0')) continue;
      if ((session.activeRecordKeyRefCounts.get(key) ?? 0) > 1) continue;
      const id = recordIdFromKey(key);
      receipts.push({ key, id, temporal: session.materializedRecordTemporal.get(key) ?? id });
    }
    receipts.sort((left, right) => left.temporal.localeCompare(right.temporal));
    for (const receipt of receipts) {
      if ((session.activeRecordCounts.get('ConversationCommandReceipt') ?? 0) <= CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE) {
        break;
      }
      removeMaterializedRecord(session, receipt.key);
      changes.push({
        domain: 'ConversationCommandReceipt',
        kind: 'remove',
        id: receipt.id,
        removalCause: 'window-eviction'
      });
    }
  }

  if ((session.activeRecordCounts.get('Turn') ?? 0) > CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE) {
    const turnCandidates: Array<{ turnKey: string; turnId: string; satelliteKeys: string[]; temporal: string }> = [];
    for (const turnId of session.primaryTurnIds) {
      const turnKey = recordKey('Turn', turnId);
      const turn = session.materializedRecords.get(turnKey);
      if (!turn || turn.status === 'active') continue;
      const satelliteKeys: string[] = [];
      let satelliteReferencedExternally = false;
      for (const satDomain of TERMINAL_TURN_SATELLITE_DOMAINS) {
        for (const [satKey] of materializedRecordsMatching(session, satDomain, 'turn_id', turnId)) {
          if ((session.activeRecordKeyRefCounts.get(satKey) ?? 0) > 1) {
            satelliteReferencedExternally = true;
            break;
          }
          satelliteKeys.push(satKey);
        }
        if (satelliteReferencedExternally) break;
      }
      if (satelliteReferencedExternally) continue;
      // Only `Turn` itself (+1) and its own satellites (+satelliteKeys.length) may reference turnKey.
      if ((session.activeRecordKeyRefCounts.get(turnKey) ?? 0) > 1 + satelliteKeys.length) continue;
      turnCandidates.push({
        turnKey,
        turnId,
        satelliteKeys,
        temporal: session.materializedRecordTemporal.get(turnKey) ?? turnId
      });
    }
    turnCandidates.sort((left, right) => left.temporal.localeCompare(right.temporal));
    for (const candidate of turnCandidates) {
      if ((session.activeRecordCounts.get('Turn') ?? 0) <= CLIENT_ACTIVE_RECORD_LIMIT_PER_TYPE) break;
      for (const satKey of candidate.satelliteKeys) {
        if (!session.materializedRecordKeys.has(satKey)) continue;
        const domain = recordDomainFromKey(satKey);
        const id = recordIdFromKey(satKey);
        removeMaterializedRecord(session, satKey);
        changes.push({ domain, kind: 'remove', id, removalCause: 'window-eviction' });
      }
      if (session.materializedRecordKeys.has(candidate.turnKey)) {
        removeMaterializedRecord(session, candidate.turnKey);
        changes.push({ domain: 'Turn', kind: 'remove', id: candidate.turnId, removalCause: 'window-eviction' });
      }
    }
  }

  return changes;
}

function planMessageWindowEviction(
  session: ClientFeedSession,
  messageId: string
): MessageWindowEvictionPlan {
  const messageKey = recordKey('Message', messageId);
  if (!session.materializedRecordKeys.has(messageKey)) return { kind: 'evict', keys: [] };

  const bundle = new Set<string>([messageKey]);
  const requestIds = new Set<string>();
  const toolCallIds = new Set<string>();
  for (const [key] of materializedRecordsMatching(session, 'MessageTurnLink', 'message_id', messageId)) {
    bundle.add(key);
  }
  for (const [key, link] of materializedRecordsMatching(
    session,
    'ModelRequestMessageLink',
    'message_id',
    messageId
  )) {
    const requestId = recordStringField(link, 'model_request_id');
    if (!requestId) return { kind: 'snapshot' };
    requestIds.add(requestId);
    bundle.add(key);
  }
  for (const [key, link] of materializedRecordsMatching(
    session,
    'ToolCallSourceLink',
    'message_id',
    messageId
  )) {
    const requestId = recordStringField(link, 'model_request_id');
    const toolCallId = recordStringField(link, 'tool_call_id');
    if (!requestId || !toolCallId) return { kind: 'snapshot' };
    requestIds.add(requestId);
    toolCallIds.add(toolCallId);
    bundle.add(key);
  }

  for (const requestId of requestIds) {
    const requestKey = recordKey('ModelRequest', requestId);
    const request = session.materializedRecords.get(requestKey);
    if (!request) return { kind: 'snapshot' };
    if (request.status !== 'terminal') return { kind: 'pinned' };
    bundle.add(requestKey);
    for (const [key, projection] of materializedRecordsMatching(
      session,
      'ModelContextProjection',
      'owner_id',
      requestId
    )) {
      if (recordStringField(projection, 'owner_kind') !== 'model_request') return { kind: 'snapshot' };
      bundle.add(key);
    }
    for (const [key, link] of materializedRecordsMatching(
      session,
      'ModelRequestMessageLink',
      'model_request_id',
      requestId
    )) {
      if (recordStringField(link, 'message_id') !== messageId) return { kind: 'snapshot' };
      bundle.add(key);
    }
    for (const [key, link] of materializedRecordsMatching(
      session,
      'ToolCallSourceLink',
      'model_request_id',
      requestId
    )) {
      const toolCallId = recordStringField(link, 'tool_call_id');
      if (recordStringField(link, 'message_id') !== messageId || !toolCallId) return { kind: 'snapshot' };
      toolCallIds.add(toolCallId);
      bundle.add(key);
    }
  }

  for (const toolCallId of toolCallIds) {
    const toolCallKey = recordKey('ToolCall', toolCallId);
    const toolCall = session.materializedRecords.get(toolCallKey);
    if (!toolCall) return { kind: 'snapshot' };
    if (toolCall.status !== 'terminal') return { kind: 'pinned' };
    bundle.add(toolCallKey);
    for (const [key, link] of materializedRecordsMatching(
      session,
      'ToolCallSourceLink',
      'tool_call_id',
      toolCallId
    )) {
      const requestId = recordStringField(link, 'model_request_id');
      if (
        recordStringField(link, 'message_id') !== messageId
        || !requestId
        || !requestIds.has(requestId)
      ) return { kind: 'snapshot' };
      bundle.add(key);
    }
    for (const domain of TERMINAL_TOOL_OWNED_DOMAINS) {
      for (const [key, record] of materializedRecordsMatching(session, domain, 'tool_call_id', toolCallId)) {
        if (domain === 'ToolExecution' && record.status !== 'completed') return { kind: 'pinned' };
        bundle.add(key);
      }
    }

    const childLinks = materializedRecordsMatching(
      session,
      'ChildExecutionParentLink',
      'source_tool_call_id',
      toolCallId
    );
    if (childLinks.length > 0) {
      for (const [, link] of childLinks) {
        const childId = recordStringField(link, 'child_execution_id');
        const child = childId
          ? session.materializedRecords.get(recordKey('ChildExecution', childId))
          : undefined;
        if (!child) return { kind: 'snapshot' };
        if (child.status !== 'closed' && child.status !== 'needs_human') return { kind: 'pinned' };
      }
      return { kind: 'snapshot' };
    }

    for (const [originKey, origin] of materializedRecordsMatching(
      session,
      'ProcessOriginLink',
      'tool_call_id',
      toolCallId
    )) {
      const processId = recordStringField(origin, 'process_id');
      const processKey = processId ? recordKey('Process', processId) : '';
      const process = processKey ? session.materializedRecords.get(processKey) : undefined;
      if (!processId || !process) return { kind: 'snapshot' };
      if (process.status === 'running') return { kind: 'pinned' };
      bundle.add(originKey);
      bundle.add(processKey);
      for (const domain of ['ProcessOutputChunk', 'ProcessReceipt'] as const) {
        for (const [key] of materializedRecordsMatching(session, domain, 'process_id', processId)) bundle.add(key);
      }
    }

    for (const [toolLinkKey, toolLink] of materializedRecordsMatching(
      session,
      'InteractionToolCallLink',
      'tool_call_id',
      toolCallId
    )) {
      const requestId = recordStringField(toolLink, 'request_id');
      const requestKey = requestId ? recordKey('InteractionRequest', requestId) : '';
      const request = requestKey ? session.materializedRecords.get(requestKey) : undefined;
      if (!requestId || !request) return { kind: 'snapshot' };
      if (request.status === 'pending') return { kind: 'pinned' };
      bundle.add(toolLinkKey);
      bundle.add(requestKey);
      for (const domain of ['InteractionOwnerLink', 'InteractionToolCallLink', 'InteractionResponse'] as const) {
        for (const [key, record] of materializedRecordsMatching(session, domain, 'request_id', requestId)) {
          if (
            domain === 'InteractionToolCallLink'
            && !toolCallIds.has(recordStringField(record, 'tool_call_id') ?? '')
          ) return { kind: 'snapshot' };
          bundle.add(key);
        }
      }
    }

    for (const [changeSetKey, changeSet] of materializedRecordsMatching(
      session,
      'FileChangeSet',
      'tool_call_id',
      toolCallId
    )) {
      if (changeSet.status === 'pending') return { kind: 'pinned' };
      const changeSetId = recordIdFromKey(changeSetKey);
      bundle.add(changeSetKey);
      for (const domain of ['FileChangeSetMember', 'FileChangeDecision'] as const) {
        for (const [key] of materializedRecordsMatching(session, domain, 'change_set_id', changeSetId)) bundle.add(key);
      }
      for (const [receiptKey] of materializedRecordsMatching(
        session,
        'FileMutationReceipt',
        'change_set_id',
        changeSetId
      )) {
        bundle.add(receiptKey);
        const receiptId = recordIdFromKey(receiptKey);
        for (const [key] of materializedRecordsMatching(
          session,
          'FileMutationReceiptMember',
          'receipt_id',
          receiptId
        )) bundle.add(key);
      }
    }
  }

  for (const targetKey of bundle) {
    const referrers = session.materializedReverseReferences.get(targetKey);
    if (!referrers) continue;
    for (const sourceKey of referrers) {
      if (!bundle.has(sourceKey)) return { kind: 'snapshot' };
    }
  }
  const keys = [...bundle].sort((left, right) => {
    if (left === messageKey) return 1;
    if (right === messageKey) return -1;
    return left.localeCompare(right);
  });
  return { kind: 'evict', keys };
}

function materializedRecordsMatching(
  session: ClientFeedSession,
  domain: string,
  field: string,
  value: string
): Array<[string, Record<string, unknown>]> {
  if (INDEXED_MATERIALIZED_FIELDS_SET.has(field)) {
    const keys = session.materializedByDomainFieldValue.get(domainFieldValueKey(domain, field, value));
    if (!keys || keys.size === 0) return [];
    const matches: Array<[string, Record<string, unknown>]> = [];
    for (const key of keys) {
      const record = session.materializedRecords.get(key);
      if (record && record[field] === value) matches.push([key, record]);
    }
    return matches;
  }
  const prefix = `${domain}\0`;
  return [...session.materializedRecords.entries()].filter(([key, record]) =>
    key.startsWith(prefix) && record[field] === value
  );
}

function recordStringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === 'string' && value ? value : undefined;
}

function recordTemporalKey(domain: string, record: Record<string, unknown>, id: string): string {
  const exchangeSequence = runtimeNonNegativeBigInt(record.exchange_seq);
  if (exchangeSequence !== undefined) return `${exchangeSequence.toString().padStart(32, '0')}\0${id}`;
  const messageSequence = runtimeNonNegativeBigInt(record.message_seq);
  if (messageSequence !== undefined) return `${messageSequence.toString().padStart(32, '0')}\0${id}`;
  if (domain === 'ModelRequest') {
    const requestSequence = runtimeNonNegativeBigInt(record.request_seq) ?? 0n;
    const createdAt = typeof record.created_at === 'string' ? Date.parse(record.created_at) : 0;
    const createdKey = Number.isFinite(createdAt) ? String(createdAt).padStart(16, '0') : '0000000000000000';
    return `${createdKey}\0${requestSequence.toString().padStart(32, '0')}\0${id}`;
  }
  for (const field of [
    'updated_at',
    'created_at',
    'received_at',
    'started_at',
    'completed_at',
    'decided_at',
    'handled_at'
  ]) {
    const value = record[field];
    if (typeof value !== 'string') continue;
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp)) return `${String(timestamp).padStart(16, '0')}\0${id}`;
  }
  return `0000000000000000\0${id}`;
}

function recordIdFromKey(key: string): string {
  const separator = key.indexOf('\0');
  if (separator < 0 || separator === key.length - 1) throw new Error(`Invalid typed client record key: ${key}`);
  return key.slice(separator + 1);
}

function recordDomainFromKey(key: string): string {
  const separator = key.indexOf('\0');
  if (separator <= 0) throw new Error(`Invalid typed client record key: ${key}`);
  return key.slice(0, separator);
}

function isPlainRecord(value: PlainData | undefined): value is { [key: string]: PlainData } {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function detailRawByteLimit(requestedMaxBytes: number): number {
  // Base64 expands 4/3; reserve envelope space and enforce the actual encoded response below.
  return Math.min(
    requestedMaxBytes,
    Math.floor((CLIENT_DETAIL_MAX_RESPONSE_BYTES - 2048) * 3 / 4)
  );
}

function runtimeNonNegativeSafeInteger(value: unknown, label: string): number {
  const integer = requireRuntimeNonNegativeBigInt(value, label);
  if (integer > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new TypeError(`${label} must be a non-negative safe integer.`);
  }
  return Number(integer);
}

function requireRuntimeNonNegativeBigInt(value: unknown, label: string): bigint {
  const integer = typeof value === 'bigint'
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value)
      ? BigInt(value)
      : typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)
        ? BigInt(value)
        : undefined;
  if (integer === undefined || integer < 0n) {
    throw new TypeError(`${label} must be a non-negative integer.`);
  }
  return integer;
}

function compareRuntimeIntegers(left: unknown, right: unknown): number {
  const leftValue = runtimeNonNegativeSafeInteger(left, 'left runtime integer');
  const rightValue = runtimeNonNegativeSafeInteger(right, 'right runtime integer');
  return leftValue - rightValue;
}

function firstChunkEndingAfter(chunks: readonly ProcessStreamChunkIndexEntry[], offset: number): number {
  let low = 0;
  let high = chunks.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const candidate = chunks[middle]!;
    if (candidate.offset + candidate.byteLength <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function incompleteUtf8TailLength(bytes: Buffer): number {
  let leadingIndex = bytes.byteLength - 1;
  while (leadingIndex >= 0 && (bytes[leadingIndex]! & 0xc0) === 0x80) leadingIndex -= 1;
  if (leadingIndex < 0) return 0;
  const leading = bytes[leadingIndex]!;
  const expectedLength = leading >= 0xc2 && leading <= 0xdf
    ? 2
    : leading >= 0xe0 && leading <= 0xef
      ? 3
      : leading >= 0xf0 && leading <= 0xf4
        ? 4
        : 1;
  const available = bytes.byteLength - leadingIndex;
  return expectedLength > available ? available : 0;
}

function buildDetailChunk(
  recordId: string,
  offset: number,
  chunk: Buffer,
  totalBytes: number
): ClientDetailChunk {
  const nextOffsetValue = offset + chunk.length;
  const hasMore = nextOffsetValue < totalBytes;
  const response: ClientDetailChunk = {
    recordId,
    offset,
    chunk: chunk.toString('base64'),
    encoding: 'base64',
    ...(hasMore ? { nextOffset: nextOffsetValue } : {}),
    totalBytes,
    hasMore,
    responseBytes: 0
  };
  settleClientWireResponseBytes(response);
  if (response.responseBytes > CLIENT_DETAIL_MAX_RESPONSE_BYTES) {
    throw new Error('Detail chunk exceeds maxResponseBytes after wire encoding.');
  }
  return response;
}

function boundProjectionRecords(projections: Record<string, PlainData>): Record<string, PlainData> {
  const visit = (value: PlainData, domain?: string): PlainData => {
    if (Array.isArray(value)) {
      return value.map((entry) => {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) return boundPlainClientRecordSummary(entry, domain);
        return visit(entry);
      });
    }
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([nestedKey, nested]) => [
      nestedKey, visit(nested, CLIENT_PROJECTION_ARRAY_DOMAINS[nestedKey])
    ]));
  };
  return visit(projections) as Record<string, PlainData>;
}

type SnapshotArrayPrunedObserver = (
  key: string,
  beforeLength: number,
  afterLength: number,
  removed: readonly PlainData[]
) => void;

function enforceSnapshotBounds(message: ReliableKernelSnapshotMessage): number {
  let exactBytes = wireBytes(message);
  if (exactBytes <= CLIENT_SNAPSHOT_MAX_BYTES) return exactBytes;
  const activeWindow = requireSnapshotSection(message.projections, 'activeConversationWindow');
  const activeConversationId = typeof activeWindow.conversationId === 'string'
    ? activeWindow.conversationId
    : undefined;
  const objectBytes = new WeakMap<object, number>();
  const recordBytes = (entry: PlainData): number => {
    if (entry !== null && typeof entry === 'object') {
      const cached = objectBytes.get(entry);
      if (cached !== undefined) return cached;
      const measured = wireBytes(entry);
      objectBytes.set(entry, measured);
      return measured;
    }
    return wireBytes(entry);
  };
  const arrayWireBytes = (values: readonly PlainData[]): number => {
    if (values.length === 0) return 2;
    let total = 2 + (values.length - 1);
    for (let index = 0; index < values.length; index += 1) {
      total += recordBytes(values[index]!);
    }
    return total;
  };
  const candidateWeights = new Map<string, number>();
  let estimatedBytes = exactBytes;
  const onArrayPruned: SnapshotArrayPrunedObserver = (key, beforeLength, afterLength, removed) => {
    if (removed.length === 0) return;
    let delta = (beforeLength > 0 ? beforeLength - 1 : 0) - (afterLength > 0 ? afterLength - 1 : 0);
    for (let index = 0; index < removed.length; index += 1) {
      delta += recordBytes(removed[index]!);
    }
    estimatedBytes -= delta;
    const previousWeight = candidateWeights.get(key);
    if (previousWeight !== undefined) {
      candidateWeights.set(key, Math.max(2, previousWeight - delta));
    }
  };

  while (exactBytes > CLIENT_SNAPSHOT_MAX_BYTES) {
    estimatedBytes = exactBytes;
    while (estimatedBytes > CLIENT_SNAPSHOT_MAX_BYTES) {
      const candidates = snapshotRetentionCandidates(
        message.projections,
        activeConversationId,
        candidateWeights,
        arrayWireBytes
      );
      const target = candidates.sort((left, right) =>
        right.weight - left.weight || right.eligibleCount - left.eligibleCount || left.key.localeCompare(right.key)
      )[0];
      if (!target) throw new Error('Client snapshot fixed envelope exceeds maxBytes.');
      const averageRecordBytes = Math.max(1, Math.ceil(target.weight / target.values.length));
      const desired = Math.max(1, Math.ceil((estimatedBytes - CLIENT_SNAPSHOT_MAX_BYTES) / averageRecordBytes));
      const dropCount = Math.min(
        target.eligibleCount,
        Math.max(1, Math.min(Math.ceil(target.eligibleCount / 4), desired))
      );
      const beforeLength = target.values.length;
      const removed = dropOldestSnapshotRecords(target, dropCount);
      onArrayPruned(target.key, beforeLength, target.values.length, removed);
      reconcileSnapshotCausalBundles(message.projections, onArrayPruned);
    }
    exactBytes = wireBytes(message);
  }
  return exactBytes;
}

interface SnapshotRetentionCandidate {
  key: string;
  values: PlainData[];
  direction: 'oldest-first' | 'newest-first';
  protectedIds?: ReadonlySet<string>;
  eligibleCount: number;
  weight: number;
}

/**
 * Only independently meaningful temporal anchors are eligible for byte-pressure trimming. Link and
 * child arrays are deliberately absent: `reconcileSnapshotCausalBundles` prunes them with their
 * anchor, so request↔message, tool↔source, message↔turn and process↔origin cannot be split by
 * an arbitrary longest-array pop.
 */
function snapshotRetentionCandidates(
  projections: Record<string, PlainData>,
  activeConversationId?: string,
  candidateWeights?: Map<string, number>,
  measureArrayBytes: (values: readonly PlainData[]) => number = wireBytes
): SnapshotRetentionCandidate[] {
  const navigation = requireSnapshotSection(projections, 'navigationSummary');
  const window = requireSnapshotSection(projections, 'activeConversationWindow');
  const turns = requireSnapshotSection(projections, 'activeTurnSummary');
  const tools = requireSnapshotSection(projections, 'activeToolAndInteractionSummary');
  const subagents = requireSnapshotSection(projections, 'subagentDeliverySummary');
  const protectedMessageIds = snapshotProtectedMessageIds(window, turns, tools, subagents);
  const candidates: SnapshotRetentionCandidate[] = [];
  const add = (
    section: Record<string, PlainData>,
    key: string,
    direction: SnapshotRetentionCandidate['direction'],
    protectedIds?: ReadonlySet<string>
  ): void => {
    const values = snapshotArray(section, key);
    const eligibleCount = protectedIds
      ? values.filter((value) => !protectedIds.has(snapshotRecordId(value) ?? '')).length
      : values.length;
    if (eligibleCount === 0) return;
    let weight = candidateWeights?.get(key);
    if (weight === undefined) {
      weight = measureArrayBytes(values);
      candidateWeights?.set(key, weight);
    }
    candidates.push({
      key,
      values,
      direction,
      ...(protectedIds ? { protectedIds } : {}),
      eligibleCount,
      weight
    });
  };

  add(
    navigation,
    'conversations',
    'newest-first',
    activeConversationId ? new Set([activeConversationId]) : undefined
  );
  add(window, 'messages', 'oldest-first', protectedMessageIds);
  add(window, 'conversationReuseLinks', 'newest-first');
  add(window, 'conversationBranchLinks', 'newest-first');
  add(window, 'conversationOriginLinks', 'newest-first');
  add(window, 'commandReceipts', 'newest-first');
  add(window, 'compressionBlocks', 'oldest-first');
  add(subagents, 'collaborationMessages', 'newest-first');
  return candidates;
}

function dropOldestSnapshotRecords(target: SnapshotRetentionCandidate, count: number): PlainData[] {
  if (count <= 0 || target.values.length === 0) return [];
  if (!target.protectedIds) {
    const removeCount = Math.min(count, target.values.length);
    return target.direction === 'oldest-first'
      ? target.values.splice(0, removeCount)
      : target.values.splice(target.values.length - removeCount, removeCount);
  }
  const removeIndices = new Set<number>();
  if (target.direction === 'oldest-first') {
    for (let index = 0; index < target.values.length && removeIndices.size < count; index += 1) {
      if (!target.protectedIds.has(snapshotRecordId(target.values[index]) ?? '')) {
        removeIndices.add(index);
      }
    }
  } else {
    for (let index = target.values.length - 1; index >= 0 && removeIndices.size < count; index -= 1) {
      if (!target.protectedIds.has(snapshotRecordId(target.values[index]) ?? '')) {
        removeIndices.add(index);
      }
    }
  }
  if (removeIndices.size === 0) return [];
  const removed: PlainData[] = [];
  let writeIndex = 0;
  for (let index = 0; index < target.values.length; index += 1) {
    const entry = target.values[index]!;
    if (removeIndices.has(index)) removed.push(entry);
    else target.values[writeIndex++] = entry;
  }
  target.values.length = writeIndex;
  return removed;
}

function snapshotProtectedMessageIds(
  window: Record<string, PlainData>,
  turns: Record<string, PlainData>,
  tools: Record<string, PlainData>,
  subagents: Record<string, PlainData>
): Set<string> {
  const protectedToolIds = new Set(snapshotArray(tools, 'toolCalls').flatMap((toolCall) => {
    const status = snapshotField(toolCall, 'status');
    return status && status !== 'terminal' ? [snapshotRecordId(toolCall) ?? ''] : [];
  }).filter(Boolean));
  const processOriginById = new Map(snapshotArray(tools, 'processOriginLinks').flatMap((link) => {
    const processId = snapshotField(link, 'process_id');
    const toolCallId = snapshotField(link, 'tool_call_id');
    return processId && toolCallId ? [[processId, toolCallId] as const] : [];
  }));
  for (const process of snapshotArray(tools, 'processes')) {
    if (snapshotField(process, 'status') !== 'running') continue;
    const toolCallId = processOriginById.get(snapshotRecordId(process) ?? '');
    if (toolCallId) protectedToolIds.add(toolCallId);
  }
  const interactionToolByRequest = new Map(snapshotArray(tools, 'interactionToolCallLinks').flatMap((link) => {
    const requestId = snapshotField(link, 'request_id');
    const toolCallId = snapshotField(link, 'tool_call_id');
    return requestId && toolCallId ? [[requestId, toolCallId] as const] : [];
  }));
  for (const request of snapshotArray(tools, 'interactionRequests')) {
    if (snapshotField(request, 'status') !== 'pending') continue;
    const toolCallId = interactionToolByRequest.get(snapshotRecordId(request) ?? '');
    if (toolCallId) protectedToolIds.add(toolCallId);
  }
  const activeChildIds = new Set(snapshotArray(subagents, 'childExecutions').flatMap((child) => {
    const status = snapshotField(child, 'status');
    return status && status !== 'closed' && status !== 'needs_human'
      ? [snapshotRecordId(child) ?? '']
      : [];
  }).filter(Boolean));
  for (const link of snapshotArray(subagents, 'childExecutionParentLinks')) {
    if (!activeChildIds.has(snapshotField(link, 'child_execution_id') ?? '')) continue;
    const toolCallId = snapshotField(link, 'source_tool_call_id');
    if (toolCallId) protectedToolIds.add(toolCallId);
  }
  const protectedRequestIds = new Set(snapshotArray(turns, 'modelRequests').flatMap((request) => {
    const status = snapshotField(request, 'status');
    return status && status !== 'terminal' ? [snapshotRecordId(request) ?? ''] : [];
  }).filter(Boolean));
  const protectedMessageIds = new Set<string>();
  for (const link of snapshotArray(tools, 'toolCallSourceLinks')) {
    if (!protectedToolIds.has(snapshotField(link, 'tool_call_id') ?? '')) continue;
    const messageId = snapshotField(link, 'message_id');
    if (messageId) protectedMessageIds.add(messageId);
  }
  for (const link of snapshotArray(turns, 'modelRequestMessageLinks')) {
    if (!protectedRequestIds.has(snapshotField(link, 'model_request_id') ?? '')) continue;
    const messageId = snapshotField(link, 'message_id');
    if (messageId) protectedMessageIds.add(messageId);
  }
  return protectedMessageIds;
}

function reconcileSnapshotCausalBundles(
  projections: Record<string, PlainData>,
  onArrayPruned?: SnapshotArrayPrunedObserver
): void {
  const window = requireSnapshotSection(projections, 'activeConversationWindow');
  const turns = requireSnapshotSection(projections, 'activeTurnSummary');
  const tools = requireSnapshotSection(projections, 'activeToolAndInteractionSummary');
  const subagents = requireSnapshotSection(projections, 'subagentDeliverySummary');
  const filterArray = (
    section: Record<string, PlainData>,
    key: string,
    retain: (value: PlainData) => boolean
  ): void => filterSnapshotArray(section, key, retain, onArrayPruned);
  const filterReference = (
    section: Record<string, PlainData>,
    key: string,
    field: string,
    retainedIds: Set<string>
  ): void => filterSnapshotReference(section, key, field, retainedIds, onArrayPruned);

  let messageIds = snapshotIds(window, 'messages');
  const requestMessageLinks = snapshotArray(turns, 'modelRequestMessageLinks');
  const linkedRequestIds = new Set<string>();
  const retainedLinkedRequestIds = new Set<string>();
  for (const link of requestMessageLinks) {
    const id = snapshotField(link, 'model_request_id');
    if (!id) continue;
    linkedRequestIds.add(id);
    if (messageIds.has(snapshotField(link, 'message_id') ?? '')) retainedLinkedRequestIds.add(id);
  }
  filterArray(turns, 'modelRequests', (request) => {
    const id = snapshotRecordId(request);
    if (!id) return false;
    if (snapshotField(request, 'status') !== 'terminal') return true;
    if (!linkedRequestIds.has(id)) return true;
    return retainedLinkedRequestIds.has(id);
  });
  let requestIds = snapshotIds(turns, 'modelRequests');

  const sourceLinks = snapshotArray(tools, 'toolCallSourceLinks');
  const retainedSourceToolCallIds = new Set<string>();
  for (const link of sourceLinks) {
    const id = snapshotField(link, 'tool_call_id');
    if (
      id
      && messageIds.has(snapshotField(link, 'message_id') ?? '')
      && requestIds.has(snapshotField(link, 'model_request_id') ?? '')
    ) {
      retainedSourceToolCallIds.add(id);
    }
  }
  filterArray(tools, 'toolCalls', (toolCall) => {
    const id = snapshotRecordId(toolCall);
    return Boolean(id && retainedSourceToolCallIds.has(id));
  });
  let toolCallIds = snapshotIds(tools, 'toolCalls');

  const interactionToolLinks = snapshotArray(tools, 'interactionToolCallLinks');
  const interactionOwnerLinks = snapshotArray(tools, 'interactionOwnerLinks');
  const ownerLinkedInteractionIds = new Set<string>();
  for (const link of interactionOwnerLinks) {
    const requestId = snapshotField(link, 'request_id');
    if (requestId) ownerLinkedInteractionIds.add(requestId);
  }
  const toolLinkedInteractionIds = new Set<string>();
  for (const link of interactionToolLinks) {
    const requestId = snapshotField(link, 'request_id');
    if (requestId && toolCallIds.has(snapshotField(link, 'tool_call_id') ?? '')) {
      toolLinkedInteractionIds.add(requestId);
    }
  }
  filterArray(tools, 'interactionRequests', (request) => {
    const requestId = snapshotRecordId(request);
    return Boolean(
      requestId
      && ownerLinkedInteractionIds.has(requestId)
      && toolLinkedInteractionIds.has(requestId)
    );
  });
  const interactionIdsBeforeTurnPrune = snapshotIds(tools, 'interactionRequests');

  const processOriginLinks = snapshotArray(tools, 'processOriginLinks');
  const linkedProcessIds = new Set<string>();
  for (const link of processOriginLinks) {
    const processId = snapshotField(link, 'process_id');
    if (processId && toolCallIds.has(snapshotField(link, 'tool_call_id') ?? '')) {
      linkedProcessIds.add(processId);
    }
  }
  filterArray(tools, 'processes', (process) => {
    const processId = snapshotRecordId(process);
    return Boolean(processId && linkedProcessIds.has(processId));
  });
  let processIds = snapshotIds(tools, 'processes');

  const childParentLinks = snapshotArray(subagents, 'childExecutionParentLinks');
  const toolLinkedChildIds = new Set<string>();
  for (const link of childParentLinks) {
    const childId = snapshotField(link, 'child_execution_id');
    if (childId && toolCallIds.has(snapshotField(link, 'source_tool_call_id') ?? '')) {
      toolLinkedChildIds.add(childId);
    }
  }
  const activeConversationId = snapshotField(window, 'conversationId')
    ?? (typeof window.conversationId === 'string' ? window.conversationId : undefined);
  // A child whose answer was delivered here stays with that delivery's card, even when the tool
  // call that started it is outside the window.
  const deliveredSubmissionIds = new Set(snapshotArray(subagents, 'runtimeInboxItems').flatMap((inbox) =>
    snapshotField(inbox, 'source_kind') === 'answer_submission' ? [snapshotField(inbox, 'source_id') ?? ''] : []));
  const deliveredBridgeIds = new Set(snapshotArray(subagents, 'answerSubmissions').flatMap((submission) =>
    deliveredSubmissionIds.has(snapshotRecordId(submission) ?? '') ? [snapshotField(submission, 'answer_bridge_id') ?? ''] : []));
  const answeringChildIds = new Set(snapshotArray(subagents, 'answerBridges').flatMap((bridge) =>
    deliveredBridgeIds.has(snapshotRecordId(bridge) ?? '') ? [snapshotField(bridge, 'child_execution_id') ?? ''] : []));
  filterArray(subagents, 'childExecutions', (child) => {
    const childId = snapshotRecordId(child);
    if (!childId) return false;
    if (activeConversationId && snapshotField(child, 'child_conversation_id') === activeConversationId) return true;
    if (answeringChildIds.has(childId)) return true;
    return toolLinkedChildIds.has(childId);
  });

  const retainedTurnIds = new Set(snapshotArray(turns, 'turns').flatMap((turn) =>
    snapshotField(turn, 'status') === 'active' ? [snapshotRecordId(turn) ?? ''] : []
  ).filter(Boolean));
  const messageTurnLinks = snapshotArray(tools, 'messageTurnLinks');
  for (const link of messageTurnLinks) {
    const messageId = snapshotField(link, 'message_id');
    const turnId = snapshotField(link, 'turn_id');
    if (messageId && turnId && messageIds.has(messageId)) retainedTurnIds.add(turnId);
  }
  for (const request of snapshotArray(turns, 'modelRequests')) {
    const turnId = snapshotField(request, 'turn_id');
    if (turnId) retainedTurnIds.add(turnId);
  }
  for (const toolCall of snapshotArray(tools, 'toolCalls')) {
    const turnId = snapshotField(toolCall, 'turn_id');
    if (turnId) retainedTurnIds.add(turnId);
  }
  for (const link of interactionOwnerLinks) {
    if (!interactionIdsBeforeTurnPrune.has(snapshotField(link, 'request_id') ?? '')) continue;
    const turnId = snapshotField(link, 'turn_id');
    if (turnId) retainedTurnIds.add(turnId);
  }
  filterArray(turns, 'turns', (turn) => retainedTurnIds.has(snapshotRecordId(turn) ?? ''));

  // Re-read anchor sets after cascades, then retain every dependent fact only with its owner.
  let turnIds = snapshotIds(turns, 'turns');
  messageIds = snapshotIds(window, 'messages');
  requestIds = snapshotIds(turns, 'modelRequests');
  filterArray(turns, 'modelContextProjections', (projection) =>
    snapshotField(projection, 'owner_kind') === 'model_request'
    && requestIds.has(snapshotField(projection, 'owner_id') ?? '')
  );
  toolCallIds = snapshotIds(tools, 'toolCalls');
  processIds = snapshotIds(tools, 'processes');
  filterReference(turns, 'executionLeases', 'turn_id', turnIds);
  filterReference(turns, 'turnTerminations', 'turn_id', turnIds);
  filterReference(turns, 'turnExecutorLinks', 'turn_id', turnIds);
  filterArray(turns, 'modelRequestMessageLinks', (link) =>
    requestIds.has(snapshotField(link, 'model_request_id') ?? '')
    && messageIds.has(snapshotField(link, 'message_id') ?? '')
  );
  filterArray(tools, 'messageTurnLinks', (link) =>
    messageIds.has(snapshotField(link, 'message_id') ?? '')
    && turnIds.has(snapshotField(link, 'turn_id') ?? '')
  );
  filterArray(tools, 'toolCallSourceLinks', (link) => {
    const requestId = snapshotField(link, 'model_request_id');
    const messageId = snapshotField(link, 'message_id');
    return toolCallIds.has(snapshotField(link, 'tool_call_id') ?? '')
      && (!requestId || requestIds.has(requestId))
      && (!messageId || messageIds.has(messageId));
  });
  for (const key of [
    'toolCallPolicySnapshots',
    'toolCallEvents',
    'toolExecutions',
    'toolOutcomes',
    'toolModelResults',
    'toolResultArtifacts'
  ]) filterReference(tools, key, 'tool_call_id', toolCallIds);
  const retainedInteractionRequestIds = snapshotIds(tools, 'interactionRequests');
  filterArray(tools, 'interactionOwnerLinks', (link) =>
    turnIds.has(snapshotField(link, 'turn_id') ?? '')
    && retainedInteractionRequestIds.has(snapshotField(link, 'request_id') ?? '')
  );
  const interactionIds = new Set(snapshotArray(tools, 'interactionOwnerLinks').flatMap((link) => {
    const id = snapshotField(link, 'request_id');
    return id ? [id] : [];
  }));
  filterArray(tools, 'interactionRequests', (request) => interactionIds.has(snapshotRecordId(request) ?? ''));
  filterArray(tools, 'interactionToolCallLinks', (link) =>
    interactionIds.has(snapshotField(link, 'request_id') ?? '')
    && toolCallIds.has(snapshotField(link, 'tool_call_id') ?? '')
  );
  filterReference(tools, 'interactionResponses', 'request_id', interactionIds);

  filterReference(tools, 'fileChangeSets', 'tool_call_id', toolCallIds);
  const changeSetIds = snapshotIds(tools, 'fileChangeSets');
  filterReference(tools, 'fileChangeSetMembers', 'change_set_id', changeSetIds);
  filterReference(tools, 'fileChangeDecisions', 'change_set_id', changeSetIds);
  filterReference(tools, 'fileMutationReceipts', 'change_set_id', changeSetIds);
  const mutationReceiptIds = snapshotIds(tools, 'fileMutationReceipts');
  filterReference(tools, 'fileMutationReceiptMembers', 'receipt_id', mutationReceiptIds);

  filterArray(tools, 'processOriginLinks', (link) =>
    processIds.has(snapshotField(link, 'process_id') ?? '')
    && toolCallIds.has(snapshotField(link, 'tool_call_id') ?? '')
  );
  filterReference(tools, 'processOutputChunks', 'process_id', processIds);
  filterReference(tools, 'processReceipts', 'process_id', processIds);

  const projectLinkIds = snapshotArray(window, 'conversationProjectLinks');
  const projectContextIds = new Set(projectLinkIds.flatMap((link) => {
    const id = snapshotField(link, 'project_context_id');
    return id ? [id] : [];
  }));
  filterArray(window, 'projectContexts', (context) => projectContextIds.has(snapshotRecordId(context) ?? ''));

  const childIds = snapshotIds(subagents, 'childExecutions');
  const retainedChildConversationIds = new Set(snapshotArray(subagents, 'childExecutions').flatMap((child) => {
    const id = snapshotField(child, 'child_conversation_id');
    return id ? [id] : [];
  }));
  filterArray(window, 'agentConversationLinks', (link) => {
    const conversationId = snapshotField(link, 'conversation_id');
    return Boolean(conversationId && (
      conversationId === activeConversationId
      || retainedChildConversationIds.has(conversationId)
    ));
  });
  for (const key of [
    'childExecutionParentLinks',
    'childExecutionTurnLinks',
    'childExecutionActiveTurnLinks'
  ]) filterReference(subagents, key, 'child_execution_id', childIds);
  const childTurnIds = new Set([
    ...snapshotArray(subagents, 'childExecutionTurnLinks'),
    ...snapshotArray(subagents, 'childExecutionActiveTurnLinks')
  ].flatMap((link) => {
    const id = snapshotField(link, 'turn_id');
    return id ? [id] : [];
  }));
  filterArray(subagents, 'childTurns', (turn) => childTurnIds.has(snapshotRecordId(turn) ?? ''));
  filterReference(subagents, 'childExecutionLeases', 'turn_id', childTurnIds);
  filterReference(subagents, 'childTurnTerminations', 'turn_id', childTurnIds);
  filterReference(subagents, 'childTurnExecutorLinks', 'turn_id', childTurnIds);
  filterReference(subagents, 'childExecutionActivities', 'child_execution_id', childIds);
  filterReference(subagents, 'answerBridges', 'child_execution_id', childIds);
  const answerBridgeIds = snapshotIds(subagents, 'answerBridges');
  filterReference(subagents, 'answerSubmissions', 'answer_bridge_id', answerBridgeIds);

  const collaborationMessageIds = snapshotIds(subagents, 'collaborationMessages');
  for (const key of ['collaborationMessageSourceLinks', 'collaborationMessageTargetLinks',
    'collaborationMessageReplyLinks', 'collaborationRequests']) {
    filterReference(subagents, key, 'message_id', collaborationMessageIds);
  }
  filterReference(subagents, 'collaborationRequestTurnLinks', 'request_id',
    snapshotIds(subagents, 'collaborationRequests'));
  // A delivery to another Conversation is here only for a loaded outgoing message, and a peer row
  // only for a loaded link; both go with the message. The selected Conversation's own deliveries stay.
  const collaborationTargets = new Set(snapshotArray(subagents, 'collaborationMessageTargetLinks').map((link) =>
    collaborationDeliveryKey(snapshotField(link, 'inbox_item_id'), snapshotField(link, 'conversation_id'))));
  filterArray(subagents, 'runtimeDeliveries', (delivery) => {
    const targetConversationId = snapshotField(delivery, 'target_conversation_id');
    return targetConversationId === activeConversationId
      || collaborationTargets.has(collaborationDeliveryKey(snapshotField(delivery, 'inbox_item_id'), targetConversationId));
  });
  const collaborationPeerIds = new Set([
    ...snapshotArray(subagents, 'collaborationMessageSourceLinks'),
    ...snapshotArray(subagents, 'collaborationMessageTargetLinks')
  ].flatMap((link) => {
    const id = snapshotField(link, 'conversation_id');
    return id ? [id] : [];
  }));
  filterArray(subagents, 'collaborationPeerConversations', (peer) =>
    collaborationPeerIds.has(snapshotRecordId(peer) ?? ''));

  const deliveryIds = snapshotIds(subagents, 'runtimeDeliveries');
  const queuedTurnIntentIds = snapshotIds(window, 'queuedTurnIntents');
  filterArray(subagents, 'runtimeDeliveryIntentLinks', (link) =>
    deliveryIds.has(snapshotField(link, 'delivery_id') ?? '')
    && queuedTurnIntentIds.has(snapshotField(link, 'turn_intent_id') ?? '')
  );
  const inboxIds = new Set(snapshotArray(subagents, 'runtimeDeliveries').flatMap((delivery) => {
    const id = snapshotField(delivery, 'inbox_item_id');
    return id ? [id] : [];
  }));
  filterArray(subagents, 'runtimeInboxItems', (item) => inboxIds.has(snapshotRecordId(item) ?? ''));
  if (deliveryIds.size === 0) filterArray(subagents, 'runtimeInboxItems', () => false);
}

function collaborationDeliveryKey(inboxItemId: string | undefined, conversationId: string | undefined): string {
  return `${inboxItemId ?? ''}\0${conversationId ?? ''}`;
}

function requireSnapshotSection(
  projections: Record<string, PlainData>,
  key: string
): Record<string, PlainData> {
  const section = projections[key];
  if (!isPlainRecord(section)) throw new Error(`Client snapshot is missing ${key}.`);
  return section;
}

function snapshotArray(section: Record<string, PlainData>, key: string): PlainData[] {
  const value = section[key];
  if (!Array.isArray(value)) throw new Error(`Client snapshot projection ${key} must be an array.`);
  return value;
}

function snapshotRecordId(value: PlainData | undefined): string | undefined {
  return isPlainRecord(value) && typeof value.id === 'string' ? value.id : undefined;
}

function snapshotField(value: PlainData | undefined, field: string): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  const fieldValue = value[field];
  return typeof fieldValue === 'string' && fieldValue ? fieldValue : undefined;
}

function snapshotIds(section: Record<string, PlainData>, key: string): Set<string> {
  return new Set(snapshotArray(section, key).flatMap((value) => {
    const id = snapshotRecordId(value);
    return id ? [id] : [];
  }));
}

function removeSnapshotIds(section: Record<string, PlainData>, key: string, ids: Set<string>): void {
  if (ids.size === 0) return;
  filterSnapshotArray(section, key, (value) => !ids.has(snapshotRecordId(value) ?? ''));
}

function filterSnapshotReference(
  section: Record<string, PlainData>,
  key: string,
  field: string,
  retainedIds: Set<string>,
  onArrayPruned?: SnapshotArrayPrunedObserver
): void {
  filterSnapshotArray(section, key, (value) => retainedIds.has(snapshotField(value, field) ?? ''), onArrayPruned);
}

function filterSnapshotArray(
  section: Record<string, PlainData>,
  key: string,
  retain: (value: PlainData) => boolean,
  onArrayPruned?: SnapshotArrayPrunedObserver
): void {
  const current = snapshotArray(section, key);
  if (!onArrayPruned) {
    section[key] = current.filter(retain);
    return;
  }
  const kept: PlainData[] = [];
  let removed: PlainData[] | undefined;
  for (let index = 0; index < current.length; index += 1) {
    const entry = current[index]!;
    if (retain(entry)) kept.push(entry);
    else (removed ??= []).push(entry);
  }
  if (!removed) return;
  section[key] = kept;
  onArrayPruned(key, current.length, kept.length, removed);
}

function requireDecimal(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new TypeError(`${label} must be a decimal integer string.`);
  }
  return value;
}
