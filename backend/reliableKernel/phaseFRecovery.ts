import { AnswerControlPlane, RuntimeDeliveryControlPlane } from './answerDelivery';
import {
  CHILD_INTERRUPTION_RECOVERY_REASON,
  childContinuationTurnId,
  childInterruptionRecoverySourceKey,
  ChildExecutionControlPlane,
  CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
  CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
  LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
} from './childExecution';
import { ConversationOwnershipGate } from './conversationOwnershipGate';
import { isTransactionAssertionFailure, requireIsoTimestamp } from './phaseFIdentity';
import { DOMAIN_REPOSITORIES, type DomainRow } from './repositories';
import { listAllDomainRows } from './repositoryPagination';
import { orderRuntimeDeliveriesForInjection } from './runtimeDeliveryOrder';
import { RuntimeDatabase } from './runtimeDatabase';

export const PHASE_F_RECOVERY_ANSWER_INBOX_INVARIANT = 'recovery.answer-inbox-invariant';
export const PHASE_F_RECOVERY_DELIVERY_PENDING = 'recovery.delivery-pending';
export const PHASE_F_RECOVERY_FOREGROUND_WAIT_EXPIRED = 'recovery.foreground-answer-wait-expired';
export const PHASE_F_RECOVERY_INTERRUPTED_SUBTREE_INCOMPLETE = 'recovery.interrupted-subtree-incomplete';

export type PhaseFRecoveryId =
  | typeof PHASE_F_RECOVERY_ANSWER_INBOX_INVARIANT
  | typeof PHASE_F_RECOVERY_DELIVERY_PENDING
  | typeof PHASE_F_RECOVERY_FOREGROUND_WAIT_EXPIRED
  | typeof PHASE_F_RECOVERY_INTERRUPTED_SUBTREE_INCOMPLETE;

export interface PhaseFRecoveryResult {
  id: PhaseFRecoveryId;
  scanned: number;
  reconciled: number;
  unchanged: number;
  affectedIds: string[];
}

interface ContinuationWaitOwner {
  childExecutionId: string;
  answerBridge: DomainRow;
  turnIntentId?: string;
}

const SNAPSHOT_BATCH_PAGE_SIZE = 1000;

interface PhaseFRunAllPrefetch {
  activeTurnLinks: DomainRow[];
  waitingOperations: DomainRow[];
  availableInbox: DomainRow[];
  pendingDeliveries: DomainRow[];
  waitingToolExecutions: DomainRow[];
  interruptingChildren: DomainRow[];
  interruptedEmptyBridges: DomainRow[];
}

interface PhaseFScanContext {
  conversationId?: string;
  gate: ConversationOwnershipGate;
}

/** Registers exactly the four Phase F-owned startup scans on top of the Phase D scanner pattern. */
export class PhaseFRecoveryScanner {
  private readonly handlers: ReadonlyMap<PhaseFRecoveryId, (signal: AbortSignal | undefined, context: PhaseFScanContext) => Promise<PhaseFRecoveryResult>>;
  private readonly now: () => string;

  public constructor(
    private readonly database: RuntimeDatabase,
    private readonly answers: AnswerControlPlane,
    private readonly deliveries: RuntimeDeliveryControlPlane,
    private readonly children: ChildExecutionControlPlane,
    options: { now?: () => string } = {}
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.handlers = new Map<PhaseFRecoveryId, (signal: AbortSignal | undefined, context: PhaseFScanContext) => Promise<PhaseFRecoveryResult>>([
      [PHASE_F_RECOVERY_ANSWER_INBOX_INVARIANT, (signal, context) => this.scanAnswerInboxInvariant(signal, true, context)],
      [PHASE_F_RECOVERY_DELIVERY_PENDING, (signal, context) => this.scanPendingDeliveries(signal, context)],
      [PHASE_F_RECOVERY_FOREGROUND_WAIT_EXPIRED, (signal, context) => this.scanExpiredForegroundWaits(signal, context)],
      [PHASE_F_RECOVERY_INTERRUPTED_SUBTREE_INCOMPLETE, (signal, context) => this.scanIncompleteInterruptedSubtrees(signal, context)]
    ]);
  }

  public ids(): PhaseFRecoveryId[] {
    return [...this.handlers.keys()];
  }

  public async run(id: PhaseFRecoveryId, signal?: AbortSignal, conversationId?: string): Promise<PhaseFRecoveryResult> {
    signal?.throwIfAborted();
    const gate = new ConversationOwnershipGate(this.database, 'claim');
    try {
      return await this.runWithGate(id, signal, { ...(conversationId === undefined ? {} : { conversationId }), gate });
    } finally {
      await gate.releaseClaimed();
    }
  }

  /**
   * Runs every Phase F scan. With `conversationId` the scans only touch work whose mutable
   * execution belongs to that Conversation; unscoped passes claim eligible unowned work and
   * skip conversations another live or unknown owner holds, leaving their rows retryable.
   */
  public async runAll(signal?: AbortSignal, conversationId?: string): Promise<PhaseFRecoveryResult[]> {
    signal?.throwIfAborted();
    const gate = new ConversationOwnershipGate(this.database, 'claim');
    const context: PhaseFScanContext = { ...(conversationId === undefined ? {} : { conversationId }), gate };
    try {
      await this.reconcileChildConversationOrigins(signal, context);
      // Batch all independent candidate queries at one consistent SQLite read snapshot. If a step
      // finds any work to inspect or mutate, later steps drop the prefetch and read fresh rows.
      let prefetched: PhaseFRunAllPrefetch | undefined = await this.readRunAllPrefetch();
      let ranAnyWork = false;
      // A Host may die after the child Turn commits terminal but before the process-local
      // coordinator clears ChildExecutionActiveTurnLink. Reconcile that durable half-transition
      // before the registered scans so history/runtime state cannot remain falsely active forever.
      if (await this.reconcileTerminalChildActiveTurns(signal, context, prefetched?.activeTurnLinks)) {
        prefetched = undefined;
        ranAnyWork = true;
      }
      if (await this.settleInterruptedTaskWaits(signal, context, prefetched?.waitingOperations)) {
        prefetched = undefined;
        ranAnyWork = true;
      }
      const inboxResult = await this.scanAnswerInboxInvariant(signal, false, context, prefetched?.availableInbox);
      if (inboxResult.scanned > 0 || (prefetched?.availableInbox.some((row) => row.source_kind === 'answer_submission') ?? false)) {
        prefetched = undefined;
        ranAnyWork = true;
      }
      const deliveryResult = await this.scanPendingDeliveries(signal, context, prefetched?.pendingDeliveries);
      if (deliveryResult.scanned > 0 || (prefetched?.pendingDeliveries.length ?? 0) > 0) {
        prefetched = undefined;
        ranAnyWork = true;
      }
      const foregroundResult = await this.scanExpiredForegroundWaits(
        signal,
        context,
        prefetched
          ? { executions: prefetched.waitingToolExecutions, waitingOperations: prefetched.waitingOperations }
          : undefined
      );
      if (foregroundResult.scanned > 0 || (prefetched?.waitingToolExecutions.length ?? 0) > 0) {
        prefetched = undefined;
        ranAnyWork = true;
      }
      const interruptedResult = await this.scanIncompleteInterruptedSubtrees(
        signal,
        context,
        prefetched
          ? {
              roots: prefetched.interruptingChildren,
              waitingOperations: prefetched.waitingOperations,
              interruptedBridges: prefetched.interruptedEmptyBridges
            }
          : undefined
      );
      if (interruptedResult.scanned > 0 || interruptedResult.reconciled > 0) {
        ranAnyWork = true;
      }
      const results = [inboxResult, deliveryResult, foregroundResult, interruptedResult];
      if (ranAnyWork) {
        await this.reconcileTerminalChildActiveTurns(signal, context);
      }
      return results;
    } finally {
      await gate.releaseClaimed();
    }
  }

  private async readRunAllPrefetch(): Promise<PhaseFRunAllPrefetch> {
    const [
      activeTurnLinks,
      waitingOperations,
      availableInbox,
      pendingDeliveries,
      waitingToolExecutions,
      interruptingChildren,
      interruptedEmptyBridges
    ] = await batchListAll(this.database, [
      { domain: 'ChildExecutionActiveTurnLink' },
      { domain: 'Operation', where: { status: 'waiting_answer' } },
      { domain: 'RuntimeInboxItem', where: { state: 'available' } },
      { domain: 'RuntimeDelivery', where: { state: 'pending' } },
      { domain: 'ToolExecution', where: { status: 'waiting_answer' } },
      { domain: 'ChildExecution', where: { status: 'interrupting' } },
      { domain: 'AnswerBridge', where: { status: 'interrupted', current_submission_id: null } }
    ]);
    return {
      activeTurnLinks,
      waitingOperations,
      availableInbox,
      pendingDeliveries,
      waitingToolExecutions,
      interruptingChildren,
      interruptedEmptyBridges
    };
  }

  /** Local/peer commits converge only live child waits whose parent this Host already serves. */
  public async reconcileInterruptedTaskWaits(signal?: AbortSignal): Promise<void> {
    const gate = new ConversationOwnershipGate(this.database, 'owned');
    await this.settleInterruptedTaskWaits(signal, { gate });
  }

  private async settleInterruptedTaskWaits(
    signal: AbortSignal | undefined,
    context: PhaseFScanContext,
    prefetchedWaitingOperations?: DomainRow[]
  ): Promise<boolean> {
    const taskWaitOwnerKinds = new Set([
      'child_execution',
      CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
      CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
      LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
    ]);
    const waitingOperations = prefetchedWaitingOperations
      ?? (await batchListAll(this.database, [{ domain: 'Operation', where: { status: 'waiting_answer' } }]))[0];
    const operations = waitingOperations.filter((operation) =>
      operation.tool_call_id !== null && taskWaitOwnerKinds.has(String(operation.owner_kind))
    );
    if (operations.length === 0) return false;
    const toolCallIds = [...new Set(operations.map(operation => String(operation.tool_call_id)))];
    const conversations = await this.conversationByToolCallId(toolCallIds);
    for (const toolCallId of toolCallIds) {
      signal?.throwIfAborted();
      const conversationId = conversations.get(toolCallId);
      if (!conversationId || (context.conversationId !== undefined && context.conversationId !== conversationId)) continue;
      await context.gate.run(conversationId, () => this.children.settleInterruptedForegroundWait(toolCallId, signal));
    }
    return true;
  }

  private async runWithGate(
    id: PhaseFRecoveryId,
    signal: AbortSignal | undefined,
    context: PhaseFScanContext
  ): Promise<PhaseFRecoveryResult> {
    signal?.throwIfAborted();
    const handler = this.handlers.get(id);
    if (!handler) throw new Error(`Phase F does not own recovery scan ${String(id)}.`);
    return handler(signal, context);
  }

  /** Deterministic lineage migration for pre-atomic child records; it adds no fifth scan ID. */
  private async reconcileChildConversationOrigins(signal: AbortSignal | undefined, context: PhaseFScanContext): Promise<void> {
    signal?.throwIfAborted();
    const candidates = await this.database.childConversationOriginCandidates();
    if (candidates.length === 0) return;
    let scopedCandidates = candidates;
    if (context.conversationId !== undefined) {
      const childSnapshot = (await this.database.snapshot(candidates.map((candidate) =>
        DOMAIN_REPOSITORIES.domain('ChildExecution').get(candidate.childExecutionId)
      ))).snapshot;
      scopedCandidates = candidates.filter((_, index) => {
        const child = childSnapshot[index];
        return Boolean(child && !Array.isArray(child) && String(child.child_conversation_id) === context.conversationId);
      });
    }
    for (const candidate of scopedCandidates) {
      signal?.throwIfAborted();
      // The origin fact is immutable and idempotent; any Host may materialize the missing fact.
      await this.children.ensureConversationOrigin(candidate.childExecutionId);
    }
  }

  /** Deterministic DB-only closure; it adds no fifth registered recovery policy. */
  private async reconcileTerminalChildActiveTurns(
    signal: AbortSignal | undefined,
    context: PhaseFScanContext,
    prefetchedLinks?: DomainRow[]
  ): Promise<boolean> {
    const links = prefetchedLinks
      ?? (await batchListAll(this.database, [{ domain: 'ChildExecutionActiveTurnLink' }]))[0];
    if (links.length === 0) return false;
    const turns = (await this.database.snapshot(links.map((link) =>
      DOMAIN_REPOSITORIES.domain('Turn').get(String(link.turn_id))
    ))).snapshot;
    for (const [index, link] of links.entries()) {
      signal?.throwIfAborted();
      const turnId = String(link.turn_id);
      const turn = requireRow(turns[index], `Turn ${turnId}`);
      if (turn.status !== 'terminated') continue;
      const turnConversationId = String(turn.conversation_id);
      if (context.conversationId !== undefined && turnConversationId !== context.conversationId) continue;
      const ran = await context.gate.run(turnConversationId, async () => {
        const [terminations] = await batchListAll(this.database, [
          { domain: 'TurnTermination', where: { turn_id: turnId } }
        ]);
        if (terminations.length !== 1) {
          throw new Error(`Terminal child Turn ${turnId} must have exactly one TurnTermination.`);
        }
        if (terminations[0].terminal_status === 'failed') {
          const reason = typeof terminations[0].reason === 'string' && terminations[0].reason.trim()
            ? terminations[0].reason.trim()
            : `Child Turn ${turnId} failed.`;
          const failed = await this.answers.reconcileFailedTurn({
            childExecutionId: String(link.child_execution_id),
            turnId,
            reason
          });
          if (failed?.disposition.kind === 'delivery_required') {
            await this.deliveries.createAutomatic({
              inboxItemId: failed.disposition.command.inboxItemId,
              targetConversationId: failed.disposition.command.targetConversationId,
              sourceTurnId: failed.disposition.automaticSourceTurnId
            });
          }
        }
        await this.children.observeTurnTerminal(String(link.child_execution_id), turnId);
      });
      // A foreign live owner reconciles its own terminal child Turns.
      if (!ran.ran) continue;
    }
    return true;
  }

  private async scanAnswerInboxInvariant(
    signal: AbortSignal | undefined,
    includeMissingInboxAudit: boolean,
    context: PhaseFScanContext,
    prefetchedAvailableInbox?: DomainRow[]
  ): Promise<PhaseFRecoveryResult> {
    let availableInboxRows: DomainRow[];
    let auditSubmissionIds: string[];
    if (includeMissingInboxAudit) {
      const [inboxRows, submittedBridges, interruptedBridges] = await batchListAll(this.database, [
        { domain: 'RuntimeInboxItem', where: { state: 'available' } },
        { domain: 'AnswerBridge', where: { status: 'submitted' } },
        { domain: 'AnswerBridge', where: { status: 'interrupted' } }
      ]);
      availableInboxRows = inboxRows;
      auditSubmissionIds = [...submittedBridges, ...interruptedBridges].flatMap((bridge) =>
        bridge.current_submission_id === null ? [] : [String(bridge.current_submission_id)]
      );
    } else {
      availableInboxRows = prefetchedAvailableInbox
        ?? (await batchListAll(this.database, [{ domain: 'RuntimeInboxItem', where: { state: 'available' } }]))[0];
      auditSubmissionIds = [];
    }
    const availableInbox = availableInboxRows.filter((row) => row.source_kind === 'answer_submission');
    const submissionIds = [...new Set([
      ...availableInbox.map((row) => String(row.source_id)),
      ...auditSubmissionIds
    ])];
    if (submissionIds.length === 0) {
      return {
        id: PHASE_F_RECOVERY_ANSWER_INBOX_INVARIANT,
        scanned: 0,
        reconciled: 0,
        unchanged: 0,
        affectedIds: []
      };
    }
    const submissionSnapshot = (await this.database.snapshot(submissionIds.map((submissionId) =>
      DOMAIN_REPOSITORIES.domain('AnswerSubmission').get(submissionId)
    ))).snapshot;
    const submissions = submissionIds
      .map((submissionId, index) => requireRow(
        submissionSnapshot[index],
        `AnswerSubmission ${submissionId}`
      ))
      .sort((left, right) => String(left.answer_bridge_id).localeCompare(String(right.answer_bridge_id))
        || compareCounter(left.submission_seq, right.submission_seq));
    const bridgeIds = [...new Set(submissions.map((submission) => String(submission.answer_bridge_id)))];
    const bridgeSnapshot = bridgeIds.length === 0
      ? []
      : (await this.database.snapshot(bridgeIds.map((bridgeId) =>
          DOMAIN_REPOSITORIES.domain('AnswerBridge').get(bridgeId)
        ))).snapshot;
    const bridgeById = new Map(bridgeIds.map((bridgeId, index) => [
      bridgeId,
      requireRow(bridgeSnapshot[index], `AnswerBridge ${bridgeId}`)
    ]));
    const parentConversationCache = new Map<string, string>();
    await this.resolveParentConversationsForChildren(
      [...new Set([...bridgeById.values()].map((bridge) => String(bridge.child_execution_id)))],
      parentConversationCache
    );
    const scoped: Array<{ submission: DomainRow; parentConversationId: string }> = [];
    for (const submission of submissions) {
      signal?.throwIfAborted();
      const bridge = bridgeById.get(String(submission.answer_bridge_id))!;
      const parentConversationId = await this.parentConversationIdForChild(
        String(bridge.child_execution_id),
        parentConversationCache
      );
      if (context.conversationId !== undefined && parentConversationId !== context.conversationId) continue;
      scoped.push({ submission, parentConversationId });
    }
    const affectedIds: string[] = [];
    let unchanged = 0;
    for (const { submission, parentConversationId } of scoped) {
      signal?.throwIfAborted();
      const submissionId = String(submission.id);
      const bridge = bridgeById.get(String(submission.answer_bridge_id))!;
      const ran = await context.gate.run(parentConversationId, async () => {
        let changed = false;
        if (bridge.current_submission_id !== submissionId) {
          return { changed: await this.markInboxStateForSubmission(submissionId, 'settled') };
        }
        const inbox = await this.answers.ensureInboxForSubmission(submissionId);
        if (inbox.deferredLiveOwner) return { changed: false };
        if (inbox.created) changed = true;
        let disposition = await this.answers.classifyDeliveryRecovery(submissionId);
        if (disposition.kind === 'settled_by_answer') {
          // The answer may have atomically settled the Operation but crashed before ordered
          // ToolOutcome materialization. Every ToolCall is checked independently during replay.
          const waits = await this.answers.reconcileCommittedWaits(submissionId);
          if (waits.newlySettledToolCallIds.length > 0) changed = true;
          if (await this.markInboxState(inbox.inboxItemId, 'settled')) changed = true;
        } else if (disposition.kind === 'delivery_required') {
          // The immutable answer may have committed immediately before the coordinator/tool callback
          // failed. Recreate the parent wait edge before choosing a RuntimeDelivery; otherwise a
          // waiting run_agent and a newly injected runtime_delivery can deadlock each other.
          const waits = await this.answers.reconcileCommittedWaits(submissionId);
          if (waits.newlySettledToolCallIds.length > 0) changed = true;
          disposition = await this.answers.classifyDeliveryRecovery(submissionId);
        }
        if (disposition.kind === 'delivery_required') {
          const delivery = await this.deliveries.createAutomatic({
            inboxItemId: disposition.command.inboxItemId,
            targetConversationId: disposition.command.targetConversationId,
            sourceTurnId: disposition.automaticSourceTurnId
          });
          if (!delivery.deduplicated) changed = true;
        } else if (disposition.kind === 'existing') {
          if (await this.markInboxState(inbox.inboxItemId, 'routed')) changed = true;
        }
        return { changed };
      });
      if (!ran.ran) {
        // Another live owner converges its own answer routing; the durable submission remains.
        unchanged += 1;
        continue;
      }
      if (ran.value.changed) affectedIds.push(submissionId);
      else unchanged += 1;
    }
    return {
      id: PHASE_F_RECOVERY_ANSWER_INBOX_INVARIANT,
      scanned: scoped.length,
      reconciled: affectedIds.length,
      unchanged,
      affectedIds
    };
  }

  private async markInboxStateForSubmission(
    submissionId: string,
    state: 'routed' | 'settled'
  ): Promise<boolean> {
    const rows = await listAllDomainRows(this.database, 'RuntimeInboxItem', {
      source_kind: 'answer_submission',
      source_id: submissionId
    });
    if (rows.length === 0) return false;
    if (rows.length !== 1) throw new Error(`AnswerSubmission ${submissionId} has multiple RuntimeInboxItems.`);
    return this.markInboxState(String(rows[0].id), state);
  }

  private async markInboxState(
    inboxItemId: string,
    state: 'routed' | 'settled'
  ): Promise<boolean> {
    const snapshot = await this.database.snapshot([
      DOMAIN_REPOSITORIES.domain('RuntimeInboxItem').get(inboxItemId)
    ]);
    const inbox = requireRow(snapshot.snapshot[0], `RuntimeInboxItem ${inboxItemId}`);
    if (inbox.state === state || inbox.state === 'settled') return false;
    if (inbox.state !== 'available' && inbox.state !== 'routed') {
      throw new Error(`RuntimeInboxItem ${inboxItemId} has unsupported state ${String(inbox.state)}.`);
    }
    const now = this.timestamp();
    try {
      await this.database.transaction([
        DOMAIN_REPOSITORIES.domain('RuntimeInboxItem').assert(inboxItemId, { state: inbox.state }),
        DOMAIN_REPOSITORIES.domain('RuntimeInboxItem').update(inboxItemId, {
          state,
          updated_at: now
        })
      ]);
      return true;
    } catch (error) {
      if (!isTransactionAssertionFailure(error)) throw error;
      const raced = await this.database.snapshot([
        DOMAIN_REPOSITORIES.domain('RuntimeInboxItem').get(inboxItemId)
      ]);
      const current = requireRow(raced.snapshot[0], `RuntimeInboxItem ${inboxItemId}`);
      if (current.state === state || current.state === 'settled') return false;
      throw error;
    }
  }

  private async scanPendingDeliveries(
    signal: AbortSignal | undefined,
    context: PhaseFScanContext,
    prefetchedPendingDeliveries?: DomainRow[]
  ): Promise<PhaseFRecoveryResult> {
    const rawPending = (prefetchedPendingDeliveries
      ?? (await batchListAll(this.database, [{ domain: 'RuntimeDelivery', where: { state: 'pending' } }]))[0])
      .filter((delivery) =>
        context.conversationId === undefined
        || String(delivery.target_conversation_id) === context.conversationId
      );
    if (rawPending.length === 0) {
      return {
        id: PHASE_F_RECOVERY_DELIVERY_PENDING,
        scanned: 0,
        reconciled: 0,
        unchanged: 0,
        affectedIds: []
      };
    }
    const pending = await orderRuntimeDeliveriesForInjection(this.database, rawPending);
    const affectedIds: string[] = [];
    let unchanged = 0;
    for (const delivery of pending) {
      signal?.throwIfAborted();
      const deliveryId = String(delivery.id);
      const ran = await context.gate.run(
        String(delivery.target_conversation_id),
        () => this.deliveries.advance(deliveryId)
      );
      if (!ran.ran) {
        // The target Conversation's live owner advances its own pending deliveries.
        unchanged += 1;
        continue;
      }
      if (ran.value.changed) affectedIds.push(deliveryId);
      else unchanged += 1;
    }
    return {
      id: PHASE_F_RECOVERY_DELIVERY_PENDING,
      scanned: pending.length,
      reconciled: affectedIds.length,
      unchanged,
      affectedIds
    };
  }

  private async scanExpiredForegroundWaits(
    signal: AbortSignal | undefined,
    context: PhaseFScanContext,
    prefetched?: { executions: DomainRow[]; waitingOperations: DomainRow[] }
  ): Promise<PhaseFRecoveryResult> {
    const now = this.timestamp();
    const executions = prefetched?.executions
      ?? (await batchListAll(this.database, [{ domain: 'ToolExecution', where: { status: 'waiting_answer' } }]))[0];
    if (executions.length === 0) {
      return {
        id: PHASE_F_RECOVERY_FOREGROUND_WAIT_EXPIRED,
        scanned: 0,
        reconciled: 0,
        unchanged: 0,
        affectedIds: []
      };
    }
    const uniqueToolCallIds = [...new Set(executions.map((execution) => String(execution.tool_call_id)))];
    const continuationOwnerKinds = new Set([
      CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
      CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
      LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
    ]);
    const batchSpecs: Array<{ domain: string; where?: DomainRow }> = executions.map((execution) => ({
      domain: 'ChildExecutionParentLink',
      where: { source_tool_call_id: execution.tool_call_id }
    }));
    if (!prefetched) {
      batchSpecs.push({ domain: 'Operation', where: { status: 'waiting_answer' } });
    }
    const [conversationByToolCall, batchResults] = await Promise.all([
      this.conversationByToolCallId(uniqueToolCallIds),
      batchListAll(this.database, batchSpecs)
    ]);
    const links = batchResults.slice(0, executions.length).flat();
    const childByToolCall = new Map(links.map((link) => [
      String(link.source_tool_call_id),
      String(link.child_execution_id)
    ]));
    const waitingOperations = prefetched
      ? prefetched.waitingOperations
      : batchResults[executions.length]!;
    const continuationOperations = waitingOperations.filter((operation) =>
      continuationOwnerKinds.has(String(operation.owner_kind))
    );
    const continuationByToolCall = new Map<string, DomainRow[]>();
    for (const operation of continuationOperations) {
      signal?.throwIfAborted();
      const toolCallId = String(operation.tool_call_id);
      const grouped = continuationByToolCall.get(toolCallId) ?? [];
      grouped.push(operation);
      continuationByToolCall.set(toolCallId, grouped);
    }
    const continuationOwners = await this.resolveContinuationWaitOwners(continuationOperations);
    const affectedIds: string[] = [];
    let scanned = 0;
    let unchanged = 0;
    for (const execution of executions) {
      signal?.throwIfAborted();
      const toolCallId = String(execution.tool_call_id);
      const waitConversationId = conversationByToolCall.get(toolCallId);
      if (!waitConversationId) throw new Error(`Waiting ToolCall ${toolCallId} has no Conversation.`);
      if (context.conversationId !== undefined && waitConversationId !== context.conversationId) continue;
      scanned += 1;
      const deadline = execution.wait_deadline_at;
      if (typeof deadline !== 'string' || Date.parse(deadline) > Date.parse(now)) {
        unchanged += 1;
        continue;
      }
      const ran = await context.gate.run(waitConversationId, async () => {
        const childExecutionId = childByToolCall.get(toolCallId);
        if (childExecutionId) {
          return { settled: await this.children.settleForegroundTimeout(childExecutionId, now) };
        }
        const continuationRows = continuationByToolCall.get(toolCallId) ?? [];
        if (continuationRows.length > 0) {
          if (continuationRows.length !== 1) {
            throw new Error(`Continuation ToolCall ${toolCallId} has multiple waiting Operations.`);
          }
          const continuation = continuationRows[0];
          const owner = continuationOwners.get(String(continuation.id));
          if (!owner) throw new Error(`Continuation wait ${String(continuation.id)} has no exact owner.`);
          const settled = await this.children.settleContinuationWaits({
            answerBridgeId: String(owner.answerBridge.id),
            ...(owner.turnIntentId ? { turnIntentId: owner.turnIntentId } : {}),
            toolCallId,
            detail: { timeout: true, recovered: true },
            sourceIdentity: `recovery-foreground-timeout:${toolCallId}:${String(deadline)}`,
            observedAt: now
          });
          return { settled: settled.length > 0 };
        }
        // ask_user and other independent waiting operations are owned by their own recovery scanners.
        return { settled: false };
      });
      if (!ran.ran) {
        // The waiting Conversation's live owner settles its own expired foreground waits.
        unchanged += 1;
        continue;
      }
      if (ran.value.settled) affectedIds.push(String(execution.id));
      else unchanged += 1;
    }
    return {
      id: PHASE_F_RECOVERY_FOREGROUND_WAIT_EXPIRED,
      scanned,
      reconciled: affectedIds.length,
      unchanged,
      affectedIds
    };
  }

  private async scanIncompleteInterruptedSubtrees(
    signal: AbortSignal | undefined,
    context: PhaseFScanContext,
    prefetched?: {
      roots: DomainRow[];
      waitingOperations: DomainRow[];
      interruptedBridges: DomainRow[];
    }
  ): Promise<PhaseFRecoveryResult> {
    const parentConversationCache = new Map<string, string>();
    const roots = prefetched?.roots
      ?? (await batchListAll(this.database, [{ domain: 'ChildExecution', where: { status: 'interrupting' } }]))[0];
    if (roots.length > 0) {
      await this.resolveParentConversationsForChildren(
        roots.map((root) => String(root.id)),
        parentConversationCache
      );
    }
    const affectedIds: string[] = [];
    let unchanged = 0;
    let scannedRoots = 0;
    for (const root of roots) {
      signal?.throwIfAborted();
      const rootConversationId = await this.parentConversationIdForChild(String(root.id), parentConversationCache);
      if (context.conversationId !== undefined && rootConversationId !== context.conversationId) continue;
      scannedRoots += 1;
      const ran = await context.gate.run(rootConversationId, () => this.children.interruptSubtree({
        sourceKey: childInterruptionRecoverySourceKey(String(root.id)),
        childExecutionId: String(root.id),
        reason: CHILD_INTERRUPTION_RECOVERY_REASON
      }));
      if (!ran.ran) {
        unchanged += 1;
        continue;
      }
      const result = ran.value;
      if (
        result.terminationRequestsWritten > 0
        || result.intentsCancelled > 0
        || result.waitsSettled > 0
        || result.terminalizedLineageIds.length > 0
      ) {
        affectedIds.push(String(root.id));
      } else {
        unchanged += 1;
      }
    }
    // interruptSubtree's lineage transaction and parent wait settlements cannot share one SQLite
    // transaction. A Host may therefore leave either a waiting Operation, or a terminal
    // Operation/Artifact whose ordered ToolModelResult has not yet been materialized.
    const [waitingOperations, interruptedBridges] = roots.length === 0 && prefetched
      ? [prefetched.waitingOperations, prefetched.interruptedBridges]
      : await batchListAll(this.database, [
          { domain: 'Operation', where: { status: 'waiting_answer' } },
          { domain: 'AnswerBridge', where: { status: 'interrupted', current_submission_id: null } }
        ]);
    const foregroundOperations = waitingOperations.filter((operation) => operation.owner_kind === 'child_execution');
    const generationOperations = waitingOperations.filter((operation) =>
      operation.owner_kind === CHILD_INTENT_ANSWER_WAIT_OWNER_KIND
      || operation.owner_kind === CHILD_TURN_ANSWER_WAIT_OWNER_KIND
    );
    const legacyOperations = waitingOperations.filter((operation) =>
      operation.owner_kind === LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
    );
    const continuationOwners = await this.resolveContinuationWaitOwners([
      ...generationOperations,
      ...legacyOperations
    ]);
    const candidateIds = new Set<string>([
      ...roots.map((root) => String(root.id)),
      ...interruptedBridges.map((bridge) => String(bridge.child_execution_id))
    ]);
    for (const operation of foregroundOperations) candidateIds.add(String(operation.owner_id));
    for (const operation of [...generationOperations, ...legacyOperations]) {
      const owner = continuationOwners.get(String(operation.id));
      if (owner) candidateIds.add(owner.childExecutionId);
    }
    if (candidateIds.size === 0) {
      return {
        id: PHASE_F_RECOVERY_INTERRUPTED_SUBTREE_INCOMPLETE,
        scanned: scannedRoots,
        reconciled: new Set(affectedIds).size,
        unchanged,
        affectedIds: [...new Set(affectedIds)]
      };
    }
    const childById = new Map(roots.map((child) => [String(child.id), child]));
    const missingChildIds = [...candidateIds].filter((childExecutionId) => !childById.has(childExecutionId));
    const childSnapshot = missingChildIds.length === 0
      ? []
      : (await this.database.snapshot(missingChildIds.map((childExecutionId) =>
          DOMAIN_REPOSITORIES.domain('ChildExecution').get(childExecutionId)
        ))).snapshot;
    for (const [index, childExecutionId] of missingChildIds.entries()) {
      childById.set(childExecutionId, requireRow(
        childSnapshot[index],
        `ChildExecution ${childExecutionId}`
      ));
    }
    const children = [...childById.values()].filter((child) =>
      child.status === 'interrupting' || child.status === 'interrupted'
    );
    const bridgeByChild = new Map(interruptedBridges.map((bridge) => [
      String(bridge.child_execution_id),
      bridge
    ]));
    const childrenMissingBridge = children.filter((child) => !bridgeByChild.has(String(child.id)));
    const bridgeSnapshot = childrenMissingBridge.length === 0
      ? []
      : (await this.database.snapshot(childrenMissingBridge.map((child) =>
          DOMAIN_REPOSITORIES.domain('AnswerBridge').list({
            where: { child_execution_id: String(child.id) },
            limit: 2
          })
        ))).snapshot;
    for (const [index, child] of childrenMissingBridge.entries()) {
      const childExecutionId = String(child.id);
      const rows = requireRows(bridgeSnapshot[index], `AnswerBridge ${childExecutionId} lookup`);
      if (rows.length !== 1) {
        throw new Error(`ChildExecution ${childExecutionId} must retain exactly one AnswerBridge.`);
      }
      bridgeByChild.set(childExecutionId, rows[0]);
    }
    await this.resolveParentConversationsForChildren([...candidateIds], parentConversationCache);
    for (const child of childById.values()) {
      const childExecutionId = String(child.id);
      const bridge = bridgeByChild.get(childExecutionId);
      if (
        child.status === 'closed'
        && bridge?.status === 'interrupted'
        && bridge.current_submission_id === null
      ) {
        const childConversationId = await this.parentConversationIdForChild(childExecutionId, parentConversationCache);
        if (context.conversationId !== undefined && childConversationId !== context.conversationId) continue;
        const ran = await context.gate.run(childConversationId, () => this.closeEmptyInterruptedBridge(bridge));
        if (!ran.ran) continue;
        if (ran.value) affectedIds.push(childExecutionId);
      }
    }
    let terminalWaitCandidates = 0;
    for (const childExecutionId of candidateIds) {
      const child = childById.get(childExecutionId);
      const bridge = bridgeByChild.get(childExecutionId);
      if (!child || !bridge) continue;
      const cancellationCommitted = child.status === 'interrupting' || child.status === 'interrupted';
      if (!cancellationCommitted) continue;
      const childConversationId = await this.parentConversationIdForChild(childExecutionId, parentConversationCache);
      if (context.conversationId !== undefined && childConversationId !== context.conversationId) continue;
      terminalWaitCandidates += 1;
      const ran = await context.gate.run(childConversationId, () => this.children.settleCancelledExecutionWaits({
        childExecutionId,
        reason: 'Extension Host restart closed a cancelled child wait after lineage commit.',
        sourceIdentity: `recovery:cancelled-child-waits:${childExecutionId}`
      }));
      if (!ran.ran) {
        unchanged += 1;
        continue;
      }
      if (ran.value.foregroundSettled || ran.value.continuationSettlements > 0) {
        affectedIds.push(childExecutionId);
      } else {
        unchanged += 1;
      }
    }
    // The final cancellation transaction also moves every empty AnswerBridge to interrupted. A
    // crash before the coordinator materializes its deterministic partial answer would otherwise
    // leave no active pointer for the child scheduler to revisit.
    const partialChildren = children.filter((child) => {
      const bridge = bridgeByChild.get(String(child.id));
      return bridge?.status === 'interrupted' && bridge.current_submission_id === null;
    });
    const turnMembershipGroups = partialChildren.length === 0
      ? []
      : await batchListAll(this.database, partialChildren.map((child) => ({
          domain: 'ChildExecutionTurnLink',
          where: { child_execution_id: String(child.id) }
        })));
    const turnMemberships = turnMembershipGroups.flat();
    const turnIds = [...new Set(turnMemberships.map((membership) => String(membership.turn_id)))];
    const turnFacts = turnIds.length === 0
      ? []
      : (await this.database.snapshot(turnIds.flatMap((turnId) => [
          DOMAIN_REPOSITORIES.domain('Turn').get(turnId),
          DOMAIN_REPOSITORIES.domain('TurnTermination').list({
            where: { turn_id: turnId },
            limit: 2
          }),
          DOMAIN_REPOSITORIES.domain('PendingTurnInput').list({
            where: { turn_id: turnId, input_kind: 'termination_request' },
            limit: 1
          })
        ]))).snapshot;
    const terminalTurnIds = new Set<string>();
    const terminationByTurn = new Map<string, DomainRow>();
    const cancellationTurnIds = new Set<string>();
    for (const [index, turnId] of turnIds.entries()) {
      const turn = requireRow(turnFacts[index * 3], `Turn ${turnId}`);
      if (turn.status === 'terminated') terminalTurnIds.add(turnId);
      const terminations = requireRows(
        turnFacts[index * 3 + 1],
        `TurnTermination ${turnId} lookup`
      );
      if (terminations.length > 1) throw new Error(`Turn ${turnId} has multiple terminations.`);
      if (terminations[0]) terminationByTurn.set(turnId, terminations[0]);
      const terminationRequests = requireRows(
        turnFacts[index * 3 + 2],
        `PendingTurnInput termination request ${turnId} lookup`
      );
      if (terminationRequests.length > 0) {
        cancellationTurnIds.add(turnId);
      }
    }
    let partialCandidates = 0;
    for (const child of partialChildren) {
      const childExecutionId = String(child.id);
      const bridge = bridgeByChild.get(childExecutionId);
      if (!bridge) continue;
      const childConversationId = await this.parentConversationIdForChild(childExecutionId, parentConversationCache);
      if (context.conversationId !== undefined && childConversationId !== context.conversationId) continue;
      const cancellationTurn = turnMemberships
        .filter((link) => link.child_execution_id === childExecutionId)
        .filter((link) => terminalTurnIds.has(String(link.turn_id)))
        .filter((link) => cancellationTurnIds.has(String(link.turn_id)))
        .filter((link) => {
          const termination = terminationByTurn.get(String(link.turn_id));
          return termination && ['interrupted', 'cancelled'].includes(String(termination.terminal_status));
        })
        .sort((left, right) => compareCounter(right.turn_seq, left.turn_seq))[0];
      if (!cancellationTurn) {
        if (child.status === 'interrupted') {
          const ran = await context.gate.run(childConversationId, () => this.closeEmptyInterruptedBridge(bridge));
          if (ran.ran && ran.value) affectedIds.push(childExecutionId);
        }
        continue;
      }
      partialCandidates += 1;
      const ran = await context.gate.run(childConversationId, async () => {
        const turnId = String(cancellationTurn.turn_id);
        const termination = terminationByTurn.get(turnId)!;
        const reason = typeof termination.reason === 'string' && termination.reason.trim()
          ? termination.reason.trim()
          : 'Extension Host restart recovered an interrupted child partial answer.';
        const partial = await this.answers.ensureInterruptedPartial({ childExecutionId, turnId, reason });
        if (!partial) return { recovered: false };
        await this.answers.reconcileCommittedWaits(partial.submissionId);
        const disposition = await this.answers.classifyDeliveryRecovery(partial.submissionId);
        if (disposition.kind === 'delivery_required') await this.deliveries.createAutomatic({
          inboxItemId: disposition.command.inboxItemId,
          targetConversationId: disposition.command.targetConversationId,
          sourceTurnId: disposition.automaticSourceTurnId
        });
        return { recovered: true };
      });
      if (!ran.ran) {
        unchanged += 1;
        continue;
      }
      if (ran.value.recovered) affectedIds.push(childExecutionId);
      else unchanged += 1;
    }
    return {
      id: PHASE_F_RECOVERY_INTERRUPTED_SUBTREE_INCOMPLETE,
      scanned: scannedRoots + terminalWaitCandidates + partialCandidates,
      reconciled: new Set(affectedIds).size,
      unchanged,
      affectedIds: [...new Set(affectedIds)]
    };
  }

  private async closeEmptyInterruptedBridge(bridge: DomainRow): Promise<boolean> {
    const bridgeId = String(bridge.id);
    const now = this.timestamp();
    try {
      await this.database.transaction([
        DOMAIN_REPOSITORIES.domain('AnswerBridge').assert(bridgeId, {
          status: 'interrupted',
          current_submission_id: null
        }),
        DOMAIN_REPOSITORIES.domain('AnswerBridge').update(bridgeId, {
          status: 'closed',
          updated_at: now
        })
      ]);
      return true;
    } catch (error) {
      if (!isTransactionAssertionFailure(error)) throw error;
      const snapshot = await this.database.snapshot([
        DOMAIN_REPOSITORIES.domain('AnswerBridge').get(bridgeId)
      ]);
      const current = requireRow(snapshot.snapshot[0], `AnswerBridge ${bridgeId}`);
      if (current.status === 'closed' || current.current_submission_id !== null) return false;
      throw error;
    }
  }

  /** Current waits resolve their Intent relation; only published owners need reverse lookup. */
  private async resolveContinuationWaitOwners(
    operations: DomainRow[]
  ): Promise<Map<string, ContinuationWaitOwner>> {
    const result = new Map<string, ContinuationWaitOwner>();
    if (operations.length === 0) return result;
    const intentOperations = operations.filter((operation) =>
      operation.owner_kind === CHILD_INTENT_ANSWER_WAIT_OWNER_KIND
    );
    const generationOperations = operations.filter((operation) =>
      operation.owner_kind === CHILD_TURN_ANSWER_WAIT_OWNER_KIND
    );
    const legacyOperations = operations.filter((operation) =>
      operation.owner_kind === LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
    );
    if (intentOperations.length + generationOperations.length + legacyOperations.length !== operations.length) {
      throw new Error('Continuation owner resolution received an unsupported Operation owner_kind.');
    }

    const generationOwnerIds = new Set(generationOperations.map((operation) =>
      String(operation.owner_id)
    ));
    const childByGeneration = new Map<string, string>();
    if (generationOwnerIds.size > 0) {
      const intentLinks = await listAllDomainRows(this.database, 'ChildExecutionIntentLink');
      for (const link of intentLinks) {
        const childExecutionId = String(link.child_execution_id);
        const targetTurnId = childContinuationTurnId(
          childExecutionId,
          String(link.turn_intent_id)
        );
        if (!generationOwnerIds.has(targetTurnId)) continue;
        const existing = childByGeneration.get(targetTurnId);
        if (existing && existing !== childExecutionId) {
          throw new Error(`Continuation generation ${targetTurnId} maps to multiple ChildExecutions.`);
        }
        childByGeneration.set(targetTurnId, childExecutionId);
      }
      for (const ownerId of generationOwnerIds) {
        if (!childByGeneration.has(ownerId)) {
          throw new Error(`Continuation generation ${ownerId} has no exact ChildExecutionIntentLink.`);
        }
      }
    }

    const childByIntent = new Map<string, string>();
    const intentOwnerIds = [...new Set(intentOperations.map(operation => String(operation.owner_id)))];
    const intentOwners = intentOwnerIds.length === 0 ? [] : (await this.database.snapshot(intentOwnerIds.map(turnIntentId =>
      DOMAIN_REPOSITORIES.domain('ChildExecutionIntentLink').list({ where: { turn_intent_id: turnIntentId }, limit: 2 })
    ))).snapshot;
    for (const [index, turnIntentId] of intentOwnerIds.entries()) {
      const links = requireRows(intentOwners[index], `ChildExecutionIntentLink ${turnIntentId} lookup`);
      if (links.length !== 1) throw new Error(`Continuation Intent ${turnIntentId} must have one ChildExecutionIntentLink.`);
      childByIntent.set(turnIntentId, String(links[0].child_execution_id));
    }
    const generationChildIds = [...new Set([...childByGeneration.values(), ...childByIntent.values()])];
    const legacyBridgeIds = [...new Set(legacyOperations.map((operation) =>
      String(operation.owner_id)
    ))];
    const ownerSnapshot = await this.database.snapshot([
      ...legacyBridgeIds.map((bridgeId) => DOMAIN_REPOSITORIES.domain('AnswerBridge').get(bridgeId)),
      ...generationChildIds.map((childExecutionId) =>
        DOMAIN_REPOSITORIES.domain('AnswerBridge').list({
          where: { child_execution_id: childExecutionId },
          limit: 2
        })
      )
    ]);
    const legacyBridgeById = new Map(legacyBridgeIds.map((bridgeId, index) => [
      bridgeId,
      requireRow(ownerSnapshot.snapshot[index], `AnswerBridge ${bridgeId}`)
    ]));
    const bridgeByChild = new Map<string, DomainRow>();
    for (const [index, childExecutionId] of generationChildIds.entries()) {
      const rows = requireRows(
        ownerSnapshot.snapshot[legacyBridgeIds.length + index],
        `AnswerBridge ${childExecutionId} lookup`
      );
      if (rows.length !== 1) {
        throw new Error(`ChildExecution ${childExecutionId} must retain exactly one AnswerBridge.`);
      }
      bridgeByChild.set(childExecutionId, rows[0]);
    }

    for (const operation of intentOperations) {
      const childExecutionId = childByIntent.get(String(operation.owner_id))!;
      result.set(String(operation.id), { childExecutionId, answerBridge: bridgeByChild.get(childExecutionId)!,
        turnIntentId: String(operation.owner_id) });
    }
    for (const operation of generationOperations) {
      const childExecutionId = childByGeneration.get(String(operation.owner_id))!;
      result.set(String(operation.id), {
        childExecutionId,
        answerBridge: bridgeByChild.get(childExecutionId)!
      });
    }
    for (const operation of legacyOperations) {
      const bridge = legacyBridgeById.get(String(operation.owner_id))!;
      result.set(String(operation.id), {
        childExecutionId: String(bridge.child_execution_id),
        answerBridge: bridge
      });
    }
    return result;
  }

  /** Batches parent Conversation resolution for multiple ChildExecutions into at most 2 snapshots. */
  private async resolveParentConversationsForChildren(
    childExecutionIds: readonly string[],
    cache: Map<string, string>
  ): Promise<void> {
    const missing = [...new Set(childExecutionIds)].filter((id) => !cache.has(id));
    if (missing.length === 0) return;
    const linkSnapshot = (await this.database.snapshot(missing.map((childExecutionId) =>
      DOMAIN_REPOSITORIES.domain('ChildExecutionParentLink').list({
        where: { child_execution_id: childExecutionId },
        limit: 2
      })
    ))).snapshot;
    const parentTurnByChild = new Map<string, string>();
    const parentTurnIds = new Set<string>();
    for (const [index, childExecutionId] of missing.entries()) {
      const links = requireRows(linkSnapshot[index], `ChildExecutionParentLink ${childExecutionId} lookup`);
      if (links.length !== 1) {
        throw new Error(`ChildExecution ${childExecutionId} must retain exactly one ChildExecutionParentLink.`);
      }
      const parentTurnId = String(links[0].parent_turn_id);
      parentTurnByChild.set(childExecutionId, parentTurnId);
      parentTurnIds.add(parentTurnId);
    }
    const uniqueParentTurnIds = [...parentTurnIds];
    const turnSnapshot = (await this.database.snapshot(uniqueParentTurnIds.map((parentTurnId) =>
      DOMAIN_REPOSITORIES.domain('Turn').get(parentTurnId)
    ))).snapshot;
    const conversationByTurn = new Map<string, string>();
    for (const [index, parentTurnId] of uniqueParentTurnIds.entries()) {
      const parentTurn = requireRow(turnSnapshot[index], `Parent Turn ${parentTurnId}`);
      conversationByTurn.set(parentTurnId, String(parentTurn.conversation_id));
    }
    for (const [childExecutionId, parentTurnId] of parentTurnByChild.entries()) {
      cache.set(childExecutionId, conversationByTurn.get(parentTurnId)!);
    }
  }

  /** Resolves the Conversation whose waits a ChildExecution's subtree authority belongs to. */
  private async parentConversationIdForChild(
    childExecutionId: string,
    cache: Map<string, string>
  ): Promise<string> {
    const cached = cache.get(childExecutionId);
    if (cached !== undefined) return cached;
    await this.resolveParentConversationsForChildren([childExecutionId], cache);
    return cache.get(childExecutionId)!;
  }

  private async conversationByToolCallId(toolCallIds: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (toolCallIds.length === 0) return result;
    const snapshot = await this.database.snapshot(toolCallIds.flatMap((toolCallId) => [
      DOMAIN_REPOSITORIES.domain('ToolCall').get(toolCallId)
    ]));
    const turnIds = [...new Set(toolCallIds.map((toolCallId, index) => {
      const toolCall = requireRow(snapshot.snapshot[index], `ToolCall ${toolCallId}`);
      return String(toolCall.turn_id);
    }))];
    const turnSnapshot = await this.database.snapshot(turnIds.map((turnId) =>
      DOMAIN_REPOSITORIES.domain('Turn').get(turnId)
    ));
    const conversationByTurn = new Map(turnIds.map((turnId, index) => [
      turnId,
      String(requireRow(turnSnapshot.snapshot[index], `Turn ${turnId}`).conversation_id)
    ]));
    for (const [index, toolCallId] of toolCallIds.entries()) {
      const toolCall = requireRow(snapshot.snapshot[index], `ToolCall ${toolCallId}`);
      result.set(toolCallId, conversationByTurn.get(String(toolCall.turn_id))!);
    }
    return result;
  }

  private async maybeGetRow(domain: string, id: string): Promise<DomainRow | null> {
    const snapshot = await this.database.snapshot([DOMAIN_REPOSITORIES.domain(domain).get(id)]);
    const value = snapshot.snapshot[0];
    if (Array.isArray(value)) throw new TypeError(`${domain} get returned rows.`);
    return value;
  }

  private timestamp(): string {
    return requireIsoTimestamp(this.now(), 'Phase F recovery clock');
  }
}

function compareCounter(left: unknown, right: unknown): number {
  const leftValue = typeof left === 'bigint' ? left : BigInt(String(left));
  const rightValue = typeof right === 'bigint' ? right : BigInt(String(right));
  return leftValue > rightValue ? 1 : leftValue < rightValue ? -1 : 0;
}

function requireRow(value: unknown, label: string): DomainRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is missing.`);
  }
  return value as DomainRow;
}

function requireRows(value: unknown, label: string): DomainRow[] {
  if (!Array.isArray(value)) throw new Error(`${label} did not return rows.`);
  return value as DomainRow[];
}

async function batchListAll(
  database: RuntimeDatabase,
  specs: ReadonlyArray<{ domain: string; where?: DomainRow }>
): Promise<DomainRow[][]> {
  if (specs.length === 0) return [];
  const reads = specs.map(({ domain, where }) =>
    DOMAIN_REPOSITORIES.domain(domain).list({
      ...(where && Object.keys(where).length > 0 ? { where } : {}),
      orderBy: { column: domain === 'ModelRequest' ? 'request_seq' : 'id', direction: 'asc' },
      limit: SNAPSHOT_BATCH_PAGE_SIZE
    })
  );
  const { snapshot } = await database.snapshot(reads);
  const results: DomainRow[][] = [];
  for (let index = 0; index < specs.length; index += 1) {
    const page = snapshot[index];
    if (!Array.isArray(page)) throw new TypeError(`${specs[index]!.domain} list did not return rows.`);
    if (page.length < SNAPSHOT_BATCH_PAGE_SIZE) {
      results.push(page);
    } else {
      results.push(await listAllDomainRows(database, specs[index]!.domain, specs[index]!.where ?? {}));
    }
  }
  return results;
}
