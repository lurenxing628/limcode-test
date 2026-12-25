import { DOMAIN_REPOSITORIES, type DomainRow, type RepositoryTransactionStep } from './repositories';
import { listAllDomainRows } from './repositoryPagination';
import { RuntimeDatabase } from './runtimeDatabase';
import { collaborationConversationDeletionSteps } from './collaborationDeletion';
import {
  CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE,
  CHILD_CONVERSATION_DELETED_NOTICE,
  deadLetterDeliveryWakeSteps,
  deadLetterProcessCompletionDispatchSteps,
  failPendingDeliverySteps,
  settleAvailableInboxItemSteps
} from './deliverySettlementSteps';
import { runtimeDeliveryInjectionSteps } from './answerDelivery';
import type { ContentAddressedStore } from './contentAddressedStore';
import { preparedContentObjectSteps } from './contentObjectTransaction';
import {
  CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
  CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
  LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
} from './childExecution';
import { ConversationDeletionBlockedError } from './conversationDeletionErrors';
export { ConversationDeletionBlockedError } from './conversationDeletionErrors';

export interface ConversationDeleteResult {
  deletedConversationIds: string[];
}

/**
 * RuntimeDelivery.failure_reason of a child answer that its receiving parent had not taken in when
 * the user deleted the child Conversation (the parent stays and never receives it). The mirror of
 * `target-gone`, which settles what was addressed to a deleted Conversation.
 */
export const ANSWER_SOURCE_GONE_FAILURE_REASON = 'source-gone';
const TARGET_GONE_FAILURE_REASON = 'target-gone';
const RUNNING_CHILD_STATUSES = new Set(['starting', 'active', 'interrupting']);
const CHILD_FOREGROUND_WAIT_OWNER_KIND = 'child_execution';
const SNAPSHOT_BATCH_PAGE_SIZE = 1000;

/** Work in a deletion scope that must be stopped before the scope is deleted. */
export type ConversationDeletionWorkKind =
  /** An active top-level Turn (or an ExecutionLease still held in the scope). */
  | 'turn'
  /** An active child Agent Turn, or its active-Turn link that has not converged yet. */
  | 'child_turn'
  /** A child Agent that is still starting, running or interrupting. */
  | 'child_execution'
  /** A queued follow-up task of a child Agent. */
  | 'child_continuation'
  /** A parent's wait for a child Agent of the scope (its parent may be outside the scope). */
  | 'parent_wait'
  /** A queued user message (not a child continuation). */
  | 'queued_message'
  /** A background process that still runs. */
  | 'process';

export interface ConversationDeletionWorkItem {
  kind: ConversationDeletionWorkKind;
  conversationId: string;
  /** Turn, ChildExecution, TurnIntent, Operation or Process id. */
  id: string;
  /** The child Agent whose subtree interruption stops this work. */
  childExecutionId?: string;
  /** The Host holding the Turn's ExecutionLease. */
  hostBootId?: string;
  /** Latest TurnIntentRevision of a queued message, for its cancellation. */
  revisionSeq?: string;
  /** Tools of the Turn that are still executing. */
  executingTools?: string[];
}

export interface ConversationDeletionInventory {
  conversationId: string;
  /** The deletion scope: the Conversation and its Subagent-origin descendants, descendants first. */
  conversationIds: string[];
  conversationTitles: Record<string, string>;
  /** The requested Conversation's own ChildExecution when it is a child Agent (its parent stays). */
  rootChildExecutionId: string | null;
  /**
   * That child Agent runs in the background of a parent Turn that completed. Its active Turns are
   * stopped like from its own panel (no interrupted answer), so its deletion continues no parent.
   */
  rootChildDetached: boolean;
  /** Every ChildExecution of the scope; `parentChildExecutionId` only when that parent is in the scope. */
  childExecutions: Array<{ id: string; conversationId: string; status: string; parentChildExecutionId: string | null }>;
  work: ConversationDeletionWorkItem[];
}

export function isConversationDeletionBlockedError(error: unknown): error is ConversationDeletionBlockedError {
  return error instanceof ConversationDeletionBlockedError
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'conversation-deletion-blocked');
}

interface ConversationDeletionSnapshot {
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
  /** RuntimeDelivery rows addressed to the scope, every state. */
  deliveries: DomainRow[];
  answerBridges: DomainRow[];
  answerSubmissions: DomainRow[];
  answerInboxItems: DomainRow[];
  /** RuntimeDelivery rows of the scope's child answers, every target and state. */
  answerDeliveries: DomainRow[];
  /**
   * Answers of the scope a running parent Turn outside it has not taken in: a pending current_turn
   * delivery to it, or one it consumed whose runtime input it has not absorbed yet (`pendingInput`).
   */
  parentNotices: Array<{
    delivery: DomainRow;
    submission: DomainRow;
    bridge: DomainRow;
    title: string | null;
    childConversationId: string | null;
    pendingInput?: { link: DomainRow; input: DomainRow };
  }>;
  /** A runtime continuation still queued for a pending answer delivery of the scope, by delivery. */
  continuationsByDelivery: Map<string, { intent: DomainRow; childLinks: DomainRow[] }>;
  rootChildDetached: boolean;
  wakesByDelivery: Map<string, DomainRow[]>;
  processSources: DomainRow[];
  processes: DomainRow[];
  processReceipts: DomainRow[];
  processDispatches: DomainRow[];
}

/**
 * Deletes one Conversation together with only its Subagent-origin descendants.
 *
 * ConversationOriginLink source fields are deliberately soft references, so SQLite cannot infer
 * this graph. The control plane freezes the exact descendant set, rejects live work in that set
 * (the deletion command stops it first: conversationDeleteCommand), settles what is still addressed
 * to or produced by the set, and deletes descendants before the requested root in one writer
 * transaction.
 */
export class ConversationDeletionControlPlane {
  /**
   * `contentStore` lets the transaction hand a waiting parent Turn the deletion notice; without it
   * such an answer is settled as `source-gone` like one whose parent is idle.
   */
  public constructor(
    private readonly database: RuntimeDatabase,
    private readonly contentStore?: ContentAddressedStore
  ) {}

  /** Conversations a deletion command of this window is stopping, reference counted (in memory). */
  private readonly stopping = new Map<string, number>();

  /**
   * Marks Conversations as being stopped for deletion by this window until the returned release
   * runs. Meanwhile this window's runtime-delivery scheduler opens no continuation Turn in them
   * (createRuntimeDeliveryWakeHandler): a background process or child the deletion stopped would
   * otherwise report its end to a new Turn that calls the model. The wake stays pending; the
   * deletion transaction dead-letters it, and a deletion that does not complete releases the mark,
   * so the wake is delivered as usual. Only the window that owns a Conversation runs its wakes, so
   * the mark takes effect where this window owns it.
   */
  public markStopping(conversationIds: Iterable<string>): () => void {
    const marked = [...new Set(conversationIds)];
    for (const id of marked) this.stopping.set(id, (this.stopping.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of marked) {
        const count = (this.stopping.get(id) ?? 0) - 1;
        if (count > 0) this.stopping.set(id, count);
        else this.stopping.delete(id);
      }
    };
  }

  /** Whether a deletion command of this window is stopping this Conversation (see markStopping). */
  public isStopping(conversationId: string): boolean {
    return this.stopping.has(conversationId);
  }

  /**
   * `beforeCommit` runs with exactly the conversations the transaction deletes, after every owner is
   * pinned and right before it commits (the deletion command records them there, see
   * runtimeMergeTombstones); when it throws, nothing is deleted.
   */
  public async delete(
    conversationIdInput: string,
    options: { beforeCommit?(conversationIds: readonly string[]): Promise<void> } = {}
  ): Promise<ConversationDeleteResult | null> {
    const conversationId = requireId(conversationIdInput, 'conversationId');
    const snapshot = await this.readSnapshot(conversationId);
    if (!snapshot) return null;
    this.assertSafeToDelete(snapshot);
    const deletionOrder = descendantFirstConversationIds(conversationId, snapshot.childOrigins);
    const collaboration = await collaborationConversationDeletionSteps(this.database, deletionOrder);
    const conversationById = new Map(snapshot.conversations.map((row) => [String(row.id), row]));
    const expectedOriginIdsBySource = groupIds(snapshot.sourceOrigins, 'source_conversation_id');
    const expectedChildExecutionIdsByConversation = groupIds(snapshot.childExecutions, 'child_conversation_id');
    const now = new Date().toISOString();
    const steps: RepositoryTransactionStep[] = [
      ...collaboration.steps,
      ...await this.parentNoticeSteps(snapshot, now),
      ...settlementSteps(snapshot, collaboration.pendingDeliveryIds, now)
    ];

    for (const targetId of deletionOrder) {
      const conversation = conversationById.get(targetId);
      if (!conversation) throw new Error(`Conversation ${targetId} disappeared from its deletion snapshot.`);
      steps.push(
        DOMAIN_REPOSITORIES.domain('Conversation').assert(targetId, {
          status: conversation.status,
          updated_at: conversation.updated_at
        }),
        DOMAIN_REPOSITORIES.domain('ConversationOriginLink').assertExactIds(
          { source_conversation_id: targetId },
          expectedOriginIdsBySource.get(targetId) ?? []
        ),
        DOMAIN_REPOSITORIES.domain('ChildExecution').assertExactIds(
          { child_conversation_id: targetId },
          expectedChildExecutionIdsByConversation.get(targetId) ?? []
        ),
        DOMAIN_REPOSITORIES.domain('ExecutionLease').assertNone({ conversation_id: targetId }),
        DOMAIN_REPOSITORIES.domain('Turn').assertNone({
          conversation_id: targetId,
          status: 'active'
        }),
        DOMAIN_REPOSITORIES.domain('RuntimeDelivery').assertNone({
          target_conversation_id: targetId,
          state: 'pending'
        })
      );
    }
    for (const child of snapshot.childExecutions) {
      const childExecutionId = requireId(child.id, 'ChildExecution.id');
      steps.push(
        DOMAIN_REPOSITORIES.domain('ChildExecution').assert(childExecutionId, {
          child_conversation_id: child.child_conversation_id,
          status: child.status,
          updated_at: child.updated_at
        }),
        DOMAIN_REPOSITORIES.domain('ChildExecutionActiveTurnLink').assertNone({
          child_execution_id: childExecutionId
        }),
        DOMAIN_REPOSITORIES.domain('ChildExecutionIntentLink').assertNone({
          child_execution_id: childExecutionId,
          state: 'pending'
        }),
        DOMAIN_REPOSITORIES.domain('Operation').assertNone({
          owner_kind: CHILD_FOREGROUND_WAIT_OWNER_KIND,
          owner_id: childExecutionId,
          status: 'waiting_answer'
        })
      );
    }
    for (const link of snapshot.childTurnLinks) {
      steps.push(DOMAIN_REPOSITORIES.domain('Operation').assertNone({
        owner_kind: CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
        owner_id: String(link.turn_id),
        status: 'waiting_answer'
      }));
    }
    for (const bridge of snapshot.answerBridges) {
      steps.push(DOMAIN_REPOSITORIES.domain('Operation').assertNone({
        owner_kind: LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND,
        owner_id: String(bridge.id),
        status: 'waiting_answer'
      }));
    }
    for (const process of snapshot.processes) {
      const processId = requireId(process.id, 'Process.id');
      steps.push(
        DOMAIN_REPOSITORIES.domain('Process').assert(processId, { status: process.status }),
        DOMAIN_REPOSITORIES.domain('ProcessReceipt').assertExactIds(
          { process_id: processId },
          snapshot.processReceipts.filter((row) => row.process_id === processId).map((row) => String(row.id))
        )
      );
    }
    steps.push(...deletionOrder.map((targetId) =>
      DOMAIN_REPOSITORIES.domain('Conversation').delete(targetId)
    ));

    const ownershipOrder = [...deletionOrder].sort();
    const deleteOwned = async (index: number): Promise<ConversationDeleteResult> => {
      if (index < ownershipOrder.length) {
        return this.database.conversationOwners.run(ownershipOrder[index], () => deleteOwned(index + 1));
      }
      await options.beforeCommit?.(deletionOrder);
      await this.database.transaction(steps);
      return { deletedConversationIds: deletionOrder };
    };
    return deleteOwned(0);
  }

  /**
   * The deletion scope and the live work in it, read-only. The deletion command stops this work
   * first (conversationDeleteCommand) and deletes once nothing is left; null when the Conversation
   * does not exist.
   */
  public async inspect(conversationIdInput: string): Promise<ConversationDeletionInventory | null> {
    const conversationId = requireId(conversationIdInput, 'conversationId');
    const snapshot = await this.readSnapshot(conversationId);
    if (!snapshot) return null;
    const scopeChildIds = new Set(snapshot.childExecutions.map((row) => String(row.id)));
    const childByConversation = new Map(snapshot.childExecutions.map((row) => [String(row.child_conversation_id), String(row.id)]));
    const childByTurn = new Map(snapshot.childTurnLinks.map((row) => [String(row.turn_id), String(row.child_execution_id)]));
    const childByContinuationWait = new Map(snapshot.continuationWaits.map(({ operation, childExecutionId }) =>
      [String(operation.id), childExecutionId]));
    const conversationOfChild = new Map(snapshot.childExecutions.map((row) => [String(row.id), String(row.child_conversation_id)]));
    const leaseByTurn = new Map(snapshot.leases.map((row) => [String(row.turn_id), row]));
    const toolsByTurn = new Map<string, string[]>();
    for (const call of snapshot.executingToolCalls) {
      const tools = toolsByTurn.get(String(call.turn_id)) ?? [];
      tools.push(String(call.tool_name));
      toolsByTurn.set(String(call.turn_id), tools);
    }
    const work: ConversationDeletionWorkItem[] = [];
    const turnWork = (turnId: string, conversationIdOfTurn: string): void => {
      const childExecutionId = childByTurn.get(turnId);
      const lease = leaseByTurn.get(turnId);
      const tools = toolsByTurn.get(turnId);
      work.push({
        kind: childExecutionId ? 'child_turn' : 'turn',
        conversationId: conversationIdOfTurn,
        id: turnId,
        ...(childExecutionId ? { childExecutionId } : {}),
        ...(lease ? { hostBootId: String(lease.host_boot_id) } : {}),
        ...(tools ? { executingTools: tools.sort() } : {})
      });
    };
    const activeTurnIds = new Set<string>();
    for (const turn of snapshot.turns) {
      if (turn.status !== 'active') continue;
      activeTurnIds.add(String(turn.id));
      turnWork(String(turn.id), String(turn.conversation_id));
    }
    for (const lease of snapshot.leases) {
      if (!activeTurnIds.has(String(lease.turn_id))) turnWork(String(lease.turn_id), String(lease.conversation_id));
    }
    for (const link of snapshot.activeChildTurnLinks) {
      if (activeTurnIds.has(String(link.turn_id))) continue;
      const childExecutionId = String(link.child_execution_id);
      work.push({ kind: 'child_turn', conversationId: conversationOfChild.get(childExecutionId)!, id: String(link.turn_id), childExecutionId });
    }
    for (const child of snapshot.childExecutions) {
      if (!RUNNING_CHILD_STATUSES.has(String(child.status))) continue;
      work.push({ kind: 'child_execution', conversationId: String(child.child_conversation_id), id: String(child.id), childExecutionId: String(child.id) });
    }
    for (const link of snapshot.pendingIntentLinks) {
      const childExecutionId = String(link.child_execution_id);
      work.push({ kind: 'child_continuation', conversationId: conversationOfChild.get(childExecutionId)!, id: String(link.turn_intent_id), childExecutionId });
    }
    for (const wait of snapshot.parentWaits) {
      const childExecutionId = childByContinuationWait.get(String(wait.id)) ?? (wait.owner_kind === CHILD_FOREGROUND_WAIT_OWNER_KIND
        ? String(wait.owner_id)
        : wait.owner_kind === CHILD_TURN_ANSWER_WAIT_OWNER_KIND
          ? childByTurn.get(String(wait.owner_id))
          : snapshot.answerBridges.find((bridge) => bridge.id === wait.owner_id)?.child_execution_id as string | undefined);
      if (!childExecutionId || !scopeChildIds.has(childExecutionId)) continue;
      work.push({ kind: 'parent_wait', conversationId: conversationOfChild.get(childExecutionId)!, id: String(wait.id), childExecutionId });
    }
    for (const queued of snapshot.queuedIntents) {
      work.push({ kind: 'queued_message', conversationId: String(queued.intent.conversation_id), id: String(queued.intent.id), revisionSeq: queued.revisionSeq });
    }
    for (const process of snapshot.processes) {
      if (process.status !== 'running') continue;
      const source = snapshot.processSources.find((row) => row.process_id === process.id);
      work.push({ kind: 'process', conversationId: String(source?.conversation_id), id: String(process.id) });
    }
    const parentOf = new Map(snapshot.parentLinks.map((row) => [String(row.child_execution_id), row.parent_child_execution_id === null ? null : String(row.parent_child_execution_id)]));
    return {
      conversationId,
      conversationIds: descendantFirstConversationIds(conversationId, snapshot.childOrigins),
      conversationTitles: Object.fromEntries(snapshot.conversations.map((row) => [String(row.id), typeof row.title === 'string' ? row.title : ''])),
      rootChildExecutionId: childByConversation.get(conversationId) ?? null,
      rootChildDetached: snapshot.rootChildDetached,
      childExecutions: snapshot.childExecutions.map((row) => {
        const parent = parentOf.get(String(row.id)) ?? null;
        return {
          id: String(row.id),
          conversationId: String(row.child_conversation_id),
          status: String(row.status),
          parentChildExecutionId: parent !== null && scopeChildIds.has(parent) ? parent : null
        };
      }),
      work
    };
  }

  /**
   * A running parent Turn outside the scope takes the answer of the child it has not taken in as
   * runtime input whose content is the deletion notice, never the deleted child's answer (see
   * RuntimeDeliveryControlPlane.projectInputForModel): a pending delivery is injected with it, and
   * the runtime input of a consumed one that the Turn has not absorbed yet gets it as its content.
   * Without a content store a pending answer is settled as `source-gone` and an unabsorbed input is
   * handled without being shown.
   */
  private async parentNoticeSteps(snapshot: ConversationDeletionSnapshot, now: string): Promise<RepositoryTransactionStep[]> {
    const steps: RepositoryTransactionStep[] = [];
    if (!this.contentStore) {
      for (const { pendingInput } of snapshot.parentNotices) {
        if (pendingInput) steps.push(...unabsorbedInputSteps(pendingInput, { state: 'consumed' }, now));
      }
      snapshot.parentNotices.splice(0);
      return steps;
    }
    for (const { delivery, submission, bridge, title, childConversationId, pendingInput } of snapshot.parentNotices) {
      const notice = await this.contentStore.prepare(this.database, JSON.stringify({
        kind: 'child_answer_source_deleted',
        childConversationId,
        submissionId: String(submission.id),
        answerBridgeId: String(bridge.id),
        childExecutionId: String(bridge.child_execution_id),
        sourceTurnId: String(submission.turn_id),
        title,
        reason: CHILD_CONVERSATION_DELETED_NOTICE
      }), CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE);
      steps.push(
        ...preparedContentObjectSteps([notice], 'child_answer_source_deleted'),
        ...pendingInput
          ? [
              DOMAIN_REPOSITORIES.domain('RuntimeDelivery').assert(String(delivery.id), { state: 'consumed', target_turn_id: delivery.target_turn_id }),
              ...unabsorbedInputSteps(pendingInput, { content_object_id: notice.metadata.id }, now)
            ]
          : runtimeDeliveryInjectionSteps(delivery, String(delivery.target_turn_id), notice.metadata.id, now)
      );
    }
    return steps;
  }

  /** Reads only the deletion scope: the root and its Subagent-origin descendants, level by level. */
  private async readSnapshot(rootConversationId: string): Promise<ConversationDeletionSnapshot | null> {
    const rootLevel = await this.readFrontierLevel([rootConversationId]);
    const rootEntry = rootLevel.get(rootConversationId);
    if (!rootEntry?.conversation) return null;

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
      const candidateIds: string[] = [];
      const seenCandidate = new Set<string>();
      for (const { sourceId, origins } of currentOrigins) {
        for (const origin of origins) {
          const childConversationId = String(origin.conversation_id);
          if (childConversationId === sourceId) continue;
          if (!hasChildExecutionByConversation.has(childConversationId) && !seenCandidate.has(childConversationId)) {
            seenCandidate.add(childConversationId);
            candidateIds.push(childConversationId);
          }
        }
      }
      const fetched = candidateIds.length === 0 ? new Map() : await this.readFrontierLevel(candidateIds);
      for (const [cid, entry] of fetched.entries()) {
        hasChildExecutionByConversation.set(cid, entry.childExecutions.length > 0);
      }
      const nextOrigins: Array<{ sourceId: string; origins: DomainRow[] }> = [];
      for (const { sourceId, origins } of currentOrigins) {
        for (const origin of origins) {
          const childConversationId = String(origin.conversation_id);
          if (childConversationId === sourceId) continue;
          // Only a Subagent origin joins the scope: its Conversation belongs to a ChildExecution.
          if (!hasChildExecutionByConversation.get(childConversationId)) continue;
          agentOrigins.push(origin);
          if (targetConversationIds.has(childConversationId)) continue;
          const childEntry = fetched.get(childConversationId);
          // A descendant deleted meanwhile is simply not in the scope; the exact-id asserts of the
          // transaction catch any change of the graph.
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

    // Batch all scope-level domain reads into one SQLite read snapshot.
    const scopeSpecs: Array<{ domain: string; where?: DomainRow }> = [
      ...scopeConversationIds.map((id) => ({ domain: 'Turn', where: { conversation_id: id, status: 'active' } })),
      ...scopeConversationIds.map((id) => ({ domain: 'ExecutionLease', where: { conversation_id: id } })),
      ...scopeChildExecutionIds.map((id) => ({ domain: 'ChildExecutionActiveTurnLink', where: { child_execution_id: id } })),
      ...scopeChildExecutionIds.map((id) => ({ domain: 'ChildExecutionIntentLink', where: { child_execution_id: id, state: 'pending' } })),
      ...scopeChildExecutionIds.map((id) => ({ domain: 'ChildExecutionTurnLink', where: { child_execution_id: id } })),
      ...scopeChildExecutionIds.map((id) => ({ domain: 'ChildExecutionParentLink', where: { child_execution_id: id } })),
      ...scopeChildExecutionIds.map((id) => ({ domain: 'AnswerBridge', where: { child_execution_id: id } })),
      ...scopeConversationIds.map((id) => ({ domain: 'RuntimeDelivery', where: { target_conversation_id: id } })),
      ...scopeConversationIds.map((id) => ({ domain: 'ProcessCompletionSourceLink', where: { conversation_id: id } })),
      // Indexed by ix_turn_intent_01 (turn_id) so queued user messages never full-scan turn_intent.
      { domain: 'TurnIntent', where: { turn_id: null, state: 'queued' } },
      // Indexed by ix_operation_03 (status); short-circuits direct & continuation wait lookups when empty.
      { domain: 'Operation', where: { status: 'waiting_answer' } }
    ];
    const scopeResults = await batchListAll(this.database, scopeSpecs);
    let cursor = 0;
    const takeFlat = (count: number): DomainRow[] => {
      const slice = scopeResults.slice(cursor, cursor + count).flat();
      cursor += count;
      return slice;
    };
    const convCount = scopeConversationIds.length;
    const childCount = scopeChildExecutionIds.length;
    const targetTurns = takeFlat(convCount);
    const targetLeases = takeFlat(convCount);
    const activeChildTurnLinks = takeFlat(childCount);
    const targetPendingIntentLinks = takeFlat(childCount);
    const childTurnLinks = takeFlat(childCount);
    const parentLinks = takeFlat(childCount);
    const answerBridges = takeFlat(childCount);
    const targetDeliveries = takeFlat(convCount);
    const targetProcessSources = takeFlat(convCount);
    const allQueuedUnassignedIntents = scopeResults[cursor++]!;
    const allWaitingAnswerOperations = scopeResults[cursor++]!;

    const queued = allQueuedUnassignedIntents.filter((intent) =>
      targetConversationIds.has(String(intent.conversation_id))
    );
    const bridgeIds = new Set(answerBridges.map((bridge) => String(bridge.id)));
    const directParentWaits = allWaitingAnswerOperations.filter((operation) =>
      (operation.owner_kind === CHILD_FOREGROUND_WAIT_OWNER_KIND && targetChildExecutionIds.has(String(operation.owner_id)))
      || (operation.owner_kind === LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND && bridgeIds.has(String(operation.owner_id)))
    );
    const hasAnyContinuationWaitingOp = scopeChildExecutionIds.length > 0 && allWaitingAnswerOperations.some((operation) =>
      operation.owner_kind === CHILD_INTENT_ANSWER_WAIT_OWNER_KIND
      || operation.owner_kind === CHILD_TURN_ANSWER_WAIT_OWNER_KIND
    );

    const activeTurnIds = targetTurns.filter((row) => row.status === 'active').map((row) => String(row.id));
    const rootChild = targetChildExecutions.find((row) => row.child_conversation_id === rootConversationId);
    const rootParentLink = rootChild ? parentLinks.find((row) => row.child_execution_id === rootChild.id) : undefined;
    const processIds = [...new Set(targetProcessSources.map((row) => String(row.process_id)))];
    const pendingTargetDeliveryIds = [...new Set(
      targetDeliveries.filter((row) => row.state === 'pending').map((row) => String(row.id))
    )];

    // Follow-up batch 1: tool calls, answer submissions, queued intent metadata, root parent turn,
    // processes/receipts, and target delivery wakes in one snapshot IPC.
    const followUpReads: Array<ReturnType<ReturnType<typeof DOMAIN_REPOSITORIES.domain>['get']> | ReturnType<ReturnType<typeof DOMAIN_REPOSITORIES.domain>['list']>> = [];
    const listRead = (domain: string, where: DomainRow) =>
      DOMAIN_REPOSITORIES.domain(domain).list({
        where,
        orderBy: { column: domain === 'ModelRequest' ? 'request_seq' : 'id', direction: 'asc' },
        limit: SNAPSHOT_BATCH_PAGE_SIZE
      });
    const toolCallStart = followUpReads.length;
    for (const turnId of activeTurnIds) followUpReads.push(listRead('ToolCall', { turn_id: turnId, status: 'executing' }));
    const submissionStart = followUpReads.length;
    for (const bridge of answerBridges) followUpReads.push(listRead('AnswerSubmission', { answer_bridge_id: String(bridge.id) }));
    const queuedChildLinkStart = followUpReads.length;
    for (const intent of queued) followUpReads.push(listRead('ChildExecutionIntentLink', { turn_intent_id: String(intent.id) }));
    const queuedRevisionStart = followUpReads.length;
    for (const intent of queued) followUpReads.push(listRead('TurnIntentRevision', { intent_id: String(intent.id) }));
    const rootParentTurnIndex = rootParentLink ? followUpReads.length : -1;
    if (rootParentLink) followUpReads.push(DOMAIN_REPOSITORIES.domain('Turn').get(String(rootParentLink.parent_turn_id)));
    const processGetStart = followUpReads.length;
    for (const processId of processIds) followUpReads.push(DOMAIN_REPOSITORIES.domain('Process').get(processId));
    const processReceiptStart = followUpReads.length;
    for (const processId of processIds) followUpReads.push(listRead('ProcessReceipt', { process_id: processId }));
    const targetWakeStart = followUpReads.length;
    for (const deliveryId of pendingTargetDeliveryIds) followUpReads.push(listRead('RuntimeDeliveryWake', { delivery_id: deliveryId }));

    const [followUpSnapshot, continuationWaitGroups] = await Promise.all([
      followUpReads.length === 0 ? Promise.resolve([] as Array<DomainRow | DomainRow[] | null>) : this.database.snapshot(followUpReads).then((res) => res.snapshot),
      hasAnyContinuationWaitingOp
        ? Promise.all(scopeChildExecutionIds.map(async (childExecutionId) => {
            const facts = (await this.database.childContinuationWaitFacts({ childExecutionId, status: 'waiting_answer' })).snapshot;
            return facts.operations.map((operation) => ({ operation, childExecutionId }));
          }))
        : Promise.resolve([] as Array<Array<{ operation: DomainRow; childExecutionId: string }>>)
    ]);

    const resolveListSlice = async (
      start: number,
      items: readonly { domain: string; where: DomainRow }[]
    ): Promise<DomainRow[][]> => {
      const groups: DomainRow[][] = [];
      for (let i = 0; i < items.length; i += 1) {
        const page = followUpSnapshot[start + i];
        if (!Array.isArray(page)) throw new TypeError(`${items[i]!.domain} list did not return rows.`);
        groups.push(page.length < SNAPSHOT_BATCH_PAGE_SIZE
          ? page
          : await listAllDomainRows(this.database, items[i]!.domain, items[i]!.where));
      }
      return groups;
    };

    const executingToolCalls = (await resolveListSlice(
      toolCallStart,
      activeTurnIds.map((turnId) => ({ domain: 'ToolCall', where: { turn_id: turnId, status: 'executing' } }))
    )).flat();
    const answerSubmissions = (await resolveListSlice(
      submissionStart,
      answerBridges.map((bridge) => ({ domain: 'AnswerSubmission', where: { answer_bridge_id: String(bridge.id) } }))
    )).flat();
    const queuedChildLinks = await resolveListSlice(
      queuedChildLinkStart,
      queued.map((intent) => ({ domain: 'ChildExecutionIntentLink', where: { turn_intent_id: String(intent.id) } }))
    );
    const queuedRevisions = await resolveListSlice(
      queuedRevisionStart,
      queued.map((intent) => ({ domain: 'TurnIntentRevision', where: { intent_id: String(intent.id) } }))
    );
    const queuedIntents: Array<{ intent: DomainRow; revisionSeq: string }> = [];
    for (let i = 0; i < queued.length; i += 1) {
      if (queuedChildLinks[i]!.length > 0) continue;
      const revisionSeq = queuedRevisions[i]!.reduce((maximum, revision) => {
        const seq = BigInt(revision.revision_seq as bigint);
        return seq > maximum ? seq : maximum;
      }, 0n);
      queuedIntents.push({ intent: queued[i]!, revisionSeq: revisionSeq.toString() });
    }
    const rootParentTurnRaw = rootParentTurnIndex >= 0 ? followUpSnapshot[rootParentTurnIndex] : null;
    const rootParentTurn = rootParentTurnRaw && !Array.isArray(rootParentTurnRaw) ? rootParentTurnRaw : null;
    const processes: DomainRow[] = [];
    for (let i = 0; i < processIds.length; i += 1) {
      const row = followUpSnapshot[processGetStart + i];
      if (row && !Array.isArray(row)) processes.push(row);
    }
    const processReceipts = (await resolveListSlice(
      processReceiptStart,
      processIds.map((processId) => ({ domain: 'ProcessReceipt', where: { process_id: processId } }))
    )).flat();
    const targetWakeGroups = await resolveListSlice(
      targetWakeStart,
      pendingTargetDeliveryIds.map((deliveryId) => ({ domain: 'RuntimeDeliveryWake', where: { delivery_id: deliveryId } }))
    );
    const wakesByDelivery = new Map<string, DomainRow[]>(
      pendingTargetDeliveryIds.map((deliveryId, i) => [deliveryId, targetWakeGroups[i]!])
    );

    const continuationWaits = continuationWaitGroups.flat();
    const parentWaits = [...directParentWaits, ...continuationWaits.map(({ operation }) => operation)];

    // Follow-up batch 2: answer inbox items, root parent turn termination, and process completion dispatches.
    const batch2Specs: Array<{ domain: string; where: DomainRow }> = [
      ...answerSubmissions.map((submission) => ({
        domain: 'RuntimeInboxItem',
        where: { source_kind: 'answer_submission', source_id: String(submission.id) }
      })),
      ...(rootParentTurn?.status === 'terminated'
        ? [{ domain: 'TurnTermination', where: { turn_id: String(rootParentTurn.id) } }]
        : []),
      ...processReceipts.map((receipt) => ({
        domain: 'ProcessCompletionDispatch',
        where: { process_receipt_id: String(receipt.id) }
      }))
    ];
    const batch2Results = await batchListAll(this.database, batch2Specs);
    let b2Cursor = 0;
    const answerInboxItems = batch2Results.slice(b2Cursor, b2Cursor + answerSubmissions.length).flat();
    b2Cursor += answerSubmissions.length;
    const rootParentTerminations = rootParentTurn?.status === 'terminated' ? batch2Results[b2Cursor++]! : [];
    const processDispatches = batch2Results.slice(b2Cursor).flat();
    const rootChildDetached = rootParentTurn?.status === 'terminated'
      && rootParentTerminations[0]?.terminal_status === 'completed';

    const answerDeliveries = answerInboxItems.length === 0
      ? []
      : (await batchListAll(this.database, answerInboxItems.map((inbox) => ({
          domain: 'RuntimeDelivery',
          where: { inbox_item_id: String(inbox.id) }
        })))).flat();
    const missingPendingAnswerDeliveryIds = [...new Set(
      answerDeliveries
        .filter((row) => row.state === 'pending' && !wakesByDelivery.has(String(row.id)))
        .map((row) => String(row.id))
    )];
    if (missingPendingAnswerDeliveryIds.length > 0) {
      const answerWakeGroups = await batchListAll(this.database, missingPendingAnswerDeliveryIds.map((deliveryId) => ({
        domain: 'RuntimeDeliveryWake',
        where: { delivery_id: deliveryId }
      })));
      missingPendingAnswerDeliveryIds.forEach((deliveryId, i) => {
        wakesByDelivery.set(deliveryId, answerWakeGroups[i]!);
      });
    }

    // An answer of the scope a running parent Turn outside it has not taken in: a pending
    // current_turn delivery to it, or a consumed one whose runtime input it has not absorbed yet
    // (the parent reads the answer from the AnswerSubmission, which goes with the child).
    const parentNotices: ConversationDeletionSnapshot['parentNotices'] = [];
    const continuationsByDelivery: ConversationDeletionSnapshot['continuationsByDelivery'] = new Map();
    for (const delivery of answerDeliveries) {
      if (targetConversationIds.has(String(delivery.target_conversation_id))) continue;
      let pendingInput: { link: DomainRow; input: DomainRow } | undefined;
      if (delivery.state === 'consumed') {
        const [link] = await listAllDomainRows(this.database, 'RuntimeDeliveryInputLink', { delivery_id: String(delivery.id) });
        if (!link || link.handled_at !== null) continue;
        const input = await this.maybeGet('PendingTurnInput', String(link.pending_turn_input_id));
        if (input?.state !== 'pending' || input.turn_id !== delivery.target_turn_id) continue;
        // Published runtimes could commit the exact input Context occurrence and crash before
        // ACK. This indexed immutable occurrence proves acceptance even at a transcript tail
        // where migration cannot prove a UI position; never replace its accepted bytes.
        const occurrence = await listAllDomainRows(this.database, 'ContextSegmentSource', {
          source_kind: 'runtime_context', source_id: String(input.id), source_revision: 0n
        });
        if (occurrence.length > 0) continue;
        pendingInput = { link, input };
      } else if (delivery.state === 'pending' && delivery.target_turn_id === null) {
        // A next_turn answer fails as `source-gone`; the continuation queued to open a Turn for it goes too.
        const [intentLink] = await listAllDomainRows(this.database, 'RuntimeDeliveryIntentLink', { delivery_id: String(delivery.id) });
        const intent = intentLink ? await this.maybeGet('TurnIntent', String(intentLink.turn_intent_id)) : null;
        if (intent?.state === 'queued' && intent.turn_id === null) {
          const childLinks = (await listAllDomainRows(this.database, 'ChildExecutionIntentLink', { turn_intent_id: String(intent.id) }))
            .filter((link) => link.state === 'pending');
          continuationsByDelivery.set(String(delivery.id), { intent, childLinks });
        }
        continue;
      } else if (delivery.state !== 'pending' || delivery.phase !== 'current_turn' || typeof delivery.target_turn_id !== 'string') {
        continue;
      }
      const targetTurn = await this.maybeGet('Turn', String(delivery.target_turn_id));
      if (targetTurn?.status !== 'active') continue;
      // A Turn past its final-output fence takes no new input: its pending answer fails as `source-gone`.
      if (!pendingInput && (await listAllDomainRows(this.database, 'TurnFinalOutputFence', { turn_id: String(targetTurn.id) })).length > 0) continue;
      const inbox = answerInboxItems.find((row) => row.id === delivery.inbox_item_id);
      const submission = answerSubmissions.find((row) => row.id === inbox?.source_id);
      const bridge = answerBridges.find((row) => row.id === submission?.answer_bridge_id);
      if (!submission || !bridge) continue;
      // The notice names the child task by its Conversation's title, never by the answer's own title.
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
      continuationsByDelivery,
      rootChildDetached,
      wakesByDelivery,
      processSources: targetProcessSources,
      processes,
      processReceipts,
      processDispatches
    };
  }

  private async readFrontierLevel(
    conversationIds: readonly string[]
  ): Promise<Map<string, { conversation: DomainRow | null; childExecutions: DomainRow[]; origins: DomainRow[] }>> {
    const reads = conversationIds.flatMap((id) => [
      DOMAIN_REPOSITORIES.domain('Conversation').get(id),
      DOMAIN_REPOSITORIES.domain('ChildExecution').list({
        where: { child_conversation_id: id },
        orderBy: { column: 'id', direction: 'asc' },
        limit: SNAPSHOT_BATCH_PAGE_SIZE
      }),
      DOMAIN_REPOSITORIES.domain('ConversationOriginLink').list({
        where: { source_conversation_id: id },
        orderBy: { column: 'id', direction: 'asc' },
        limit: SNAPSHOT_BATCH_PAGE_SIZE
      })
    ]);
    const { snapshot } = await this.database.snapshot(reads);
    const result = new Map<string, { conversation: DomainRow | null; childExecutions: DomainRow[]; origins: DomainRow[] }>();
    for (let i = 0; i < conversationIds.length; i += 1) {
      const id = conversationIds[i]!;
      const convRaw = snapshot[i * 3];
      const childPage = snapshot[i * 3 + 1];
      const originPage = snapshot[i * 3 + 2];
      if (!Array.isArray(childPage)) throw new TypeError('ChildExecution list did not return rows.');
      if (!Array.isArray(originPage)) throw new TypeError('ConversationOriginLink list did not return rows.');
      const childExecutions = childPage.length < SNAPSHOT_BATCH_PAGE_SIZE
        ? childPage
        : await listAllDomainRows(this.database, 'ChildExecution', { child_conversation_id: id });
      const origins = originPage.length < SNAPSHOT_BATCH_PAGE_SIZE
        ? originPage
        : await listAllDomainRows(this.database, 'ConversationOriginLink', { source_conversation_id: id });
      result.set(id, {
        conversation: convRaw && !Array.isArray(convRaw) ? convRaw : null,
        childExecutions,
        origins
      });
    }
    return result;
  }

  /**
   * The final guard of the deletion transaction's snapshot. Pending results are not live work: they
   * are settled in the transaction (settlementSteps). Everything here is stopped by the deletion
   * command before it deletes.
   */
  private assertSafeToDelete(snapshot: ConversationDeletionSnapshot): void {
    if (snapshot.leases.length > 0 || snapshot.turns.some((row) => row.status === 'active')) {
      throw new ConversationDeletionBlockedError('对话树仍有活动 Turn，需要先停止。');
    }
    if (snapshot.activeChildTurnLinks.length > 0) {
      throw new ConversationDeletionBlockedError('对话树仍有尚未收敛的 Subagent Turn，需要等停止完成。');
    }
    if (snapshot.pendingIntentLinks.length > 0) {
      throw new ConversationDeletionBlockedError('对话树仍有排队中的 Subagent 后续任务，需要先停止。');
    }
    if (snapshot.childExecutions.some((row) => RUNNING_CHILD_STATUSES.has(String(row.status)))) {
      throw new ConversationDeletionBlockedError('对话树仍有活动 Subagent，需要先停止。');
    }
    if (snapshot.parentWaits.length > 0) {
      throw new ConversationDeletionBlockedError('父对话仍在等待这个对话树里的 Subagent，需要先取消等待。');
    }
    if (snapshot.processes.some((row) => row.status === 'running')) {
      throw new ConversationDeletionBlockedError('对话树仍有后台进程运行，需要先终止进程。');
    }
  }

  private async maybeGet(domain: string, id: string): Promise<DomainRow | null> {
    const snapshot = await this.database.snapshot([DOMAIN_REPOSITORIES.domain(domain).get(id)]);
    const row = snapshot.snapshot[0];
    return row && !Array.isArray(row) ? row : null;
  }
}

/**
 * Settles, in the deletion transaction, what is still addressed to the scope or produced by it, the
 * way the collaboration exception does (collaborationDeletion):
 * - a pending RuntimeDelivery addressed to a deleted Conversation fails with `target-gone`;
 * - a pending child answer of the scope addressed to a parent outside it (only the child is deleted)
 *   fails with `source-gone`, and its Inbox item, if it was never routed, is settled;
 * - their unfinished wakes, and the unfinished completion dispatches of the scope's processes, are
 *   dead-lettered, so no Host delivers them afterwards.
 * Exact-id asserts make a result that appears concurrently fail the transaction instead of
 * surviving the deletion.
 */
function settlementSteps(
  snapshot: ConversationDeletionSnapshot,
  settledCollaborationDeliveries: ReadonlySet<string>,
  now: string
): RepositoryTransactionStep[] {
  const steps: RepositoryTransactionStep[] = [];
  const settled = new Set(settledCollaborationDeliveries);
  const scope = new Set(snapshot.conversations.map((row) => String(row.id)));
  const notices = new Set(snapshot.parentNotices.map((notice) => String(notice.delivery.id)));
  const failDelivery = (delivery: DomainRow, reason: string): void => {
    const deliveryId = requireId(delivery.id, 'RuntimeDelivery.id');
    if (delivery.state !== 'pending' || settled.has(deliveryId) || notices.has(deliveryId)) return;
    settled.add(deliveryId);
    steps.push(
      ...failPendingDeliverySteps(delivery, reason, now),
      ...deadLetterDeliveryWakeSteps(deliveryId, snapshot.wakesByDelivery.get(deliveryId) ?? [], reason, now)
    );
    const continuation = snapshot.continuationsByDelivery.get(deliveryId);
    if (continuation) steps.push(...cancelledContinuationSteps(continuation, now));
  };
  for (const delivery of snapshot.deliveries) failDelivery(delivery, TARGET_GONE_FAILURE_REASON);
  for (const submission of snapshot.answerSubmissions) {
    const submissionId = requireId(submission.id, 'AnswerSubmission.id');
    const inboxItems = snapshot.answerInboxItems.filter((row) => row.source_id === submissionId);
    steps.push(DOMAIN_REPOSITORIES.domain('RuntimeInboxItem').assertExactIds(
      { source_kind: 'answer_submission', source_id: submissionId }, inboxItems.map((row) => String(row.id))));
    for (const inbox of inboxItems) {
      const inboxId = requireId(inbox.id, 'RuntimeInboxItem.id');
      const deliveries = snapshot.answerDeliveries.filter((row) => row.inbox_item_id === inboxId);
      steps.push(DOMAIN_REPOSITORIES.domain('RuntimeDelivery').assertExactIds(
        { inbox_item_id: inboxId }, deliveries.map((row) => String(row.id))));
      for (const delivery of deliveries) {
        failDelivery(delivery, scope.has(String(delivery.target_conversation_id))
          ? TARGET_GONE_FAILURE_REASON
          : ANSWER_SOURCE_GONE_FAILURE_REASON);
      }
      // A never-routed answer loses its AnswerSubmission with the child: nothing may route it later.
      steps.push(...settleAvailableInboxItemSteps(inbox, now));
    }
  }
  for (const receipt of snapshot.processReceipts) {
    const receiptId = requireId(receipt.id, 'ProcessReceipt.id');
    const dispatches = snapshot.processDispatches.filter((row) => row.process_receipt_id === receiptId);
    steps.push(DOMAIN_REPOSITORIES.domain('ProcessCompletionDispatch').assertExactIds(
      { process_receipt_id: receiptId }, dispatches.map((row) => String(row.id))));
    for (const dispatch of dispatches) {
      steps.push(...deadLetterProcessCompletionDispatchSteps(dispatch, TARGET_GONE_FAILURE_REASON, now));
    }
  }
  for (const inboxId of new Set(snapshot.answerDeliveries.map((row) => String(row.inbox_item_id)))) {
    steps.push(DOMAIN_REPOSITORIES.domain('RuntimeDelivery').assertNone({ inbox_item_id: inboxId, state: 'pending' }));
  }
  return steps;
}

/**
 * The runtime input a running parent Turn has not absorbed yet, changed in the deletion
 * transaction: exactly as read, before the Turn handles it (RuntimeDeliveryControlPlane.markInputHandled).
 */
function unabsorbedInputSteps(
  pendingInput: { link: DomainRow; input: DomainRow },
  change: { content_object_id: string } | { state: 'consumed' },
  now: string
): RepositoryTransactionStep[] {
  const { link, input } = pendingInput;
  const inputId = requireId(input.id, 'PendingTurnInput.id');
  const linkId = requireId(link.id, 'RuntimeDeliveryInputLink.id');
  return [
    DOMAIN_REPOSITORIES.domain('ContextSegmentSource').assertNone({
      source_kind: 'runtime_context', source_id: inputId, source_revision: 0n
    }),
    DOMAIN_REPOSITORIES.domain('RuntimeDeliveryInputLink').assert(linkId, {
      delivery_id: link.delivery_id,
      pending_turn_input_id: inputId,
      handled_at: null
    }),
    DOMAIN_REPOSITORIES.domain('PendingTurnInput').assert(inputId, {
      turn_id: input.turn_id,
      input_kind: 'runtime_delivery',
      state: 'pending',
      content_object_id: input.content_object_id
    }),
    DOMAIN_REPOSITORIES.domain('PendingTurnInput').update(inputId, { ...change, updated_at: now }),
    ...'state' in change
      ? [DOMAIN_REPOSITORIES.domain('RuntimeDeliveryInputLink').update(linkId, { handled_at: now, updated_at: now })]
      : []
  ];
}

/** A queued runtime continuation of a delivery that fails: it never opens a Turn (its child lineage link goes with it). */
function cancelledContinuationSteps(
  continuation: { intent: DomainRow; childLinks: DomainRow[] },
  now: string
): RepositoryTransactionStep[] {
  const intentId = requireId(continuation.intent.id, 'TurnIntent.id');
  return [
    DOMAIN_REPOSITORIES.domain('TurnIntent').assert(intentId, { state: 'queued', turn_id: null }),
    DOMAIN_REPOSITORIES.domain('TurnIntent').update(intentId, { state: 'cancelled', updated_at: now }),
    ...continuation.childLinks.flatMap((link) => [
      DOMAIN_REPOSITORIES.domain('ChildExecutionIntentLink').assert(String(link.id), { turn_intent_id: intentId, state: 'pending' }),
      DOMAIN_REPOSITORIES.domain('ChildExecutionIntentLink').update(String(link.id), { state: 'cancelled', updated_at: now })
    ])
  ];
}

function descendantFirstConversationIds(rootId: string, origins: readonly DomainRow[]): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const origin of origins) {
    const parentId = String(origin.source_conversation_id);
    const childId = String(origin.conversation_id);
    const children = childrenByParent.get(parentId) ?? [];
    children.push(childId);
    childrenByParent.set(parentId, children);
  }
  for (const children of childrenByParent.values()) children.sort();
  const result: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (conversationId: string): void => {
    if (visiting.has(conversationId)) throw new Error('Subagent Conversation lineage contains a cycle.');
    if (visited.has(conversationId)) return;
    visiting.add(conversationId);
    for (const childId of childrenByParent.get(conversationId) ?? []) visit(childId);
    visiting.delete(conversationId);
    visited.add(conversationId);
    result.push(conversationId);
  };
  visit(rootId);
  return result;
}

function groupIds(rows: readonly DomainRow[], key: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const row of rows) {
    const scopeId = String(row[key]);
    const ids = result.get(scopeId) ?? [];
    ids.push(String(row.id));
    result.set(scopeId, ids);
  }
  for (const ids of result.values()) ids.sort();
  return result;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} 必须是非空字符串。`);
  return value.trim();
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
