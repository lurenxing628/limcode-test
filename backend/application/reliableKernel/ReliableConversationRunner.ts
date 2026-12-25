import { readConversationContextHandleStateRow } from '../../reliableKernel/conversationContextHandleState';
import type {
  ChatModelOverrideRecord,
  CompressionCommandTarget,
  MessageContent,
  MessageRetryTarget
} from '../../../shared/protocol';
import {
  ReliableKernelApplication
} from '../../reliableKernel/runtimeApplication';
import { listAllDomainRows } from '../../reliableKernel/repositoryPagination';
import type {
  TurnCommandResult,
  TurnContinuationCommand,
  TurnEditAndRunCommand,
  TurnGuidanceCancelCommand,
  TurnGuidanceEditCommand,
  TurnGuidanceHoldCommand,
  TurnGuidanceReorderCommand,
  TurnInputCommand,
  TurnRetryCommand,
  TurnRuntimeContinuationCommand,
  ExecutionLeaseRenewalResult
} from '../../reliableKernel/turnControlPlane';
import type { TurnRecoveryFacts, TurnRecoveryJudgment } from '../../reliableKernel/turnRecovery';
import {
  ExecutionHandoffError,
  isExecutionHandoffError,
  ExecutionEligibilityLostError,
  runWithExecutionLeaseFence,
  type ExecutionLeaseFence
} from '../../reliableKernel/executionLeaseFence';
import {
  ConversationHostIneligibleError,
  isConversationRuntimeOwnerBusyError,
  isConversationRuntimeOwnerClaimError,
  type ConversationRuntimeEligibleClaimResult,
  type ConversationRuntimeExecutionEligibility,
  type ConversationRuntimeOwnerManager
} from '../../reliableKernel/ConversationRuntimeOwnerManager';
import { DOMAIN_REPOSITORIES } from '../../reliableKernel/repositories';
import { DEAD_HOST_STOP_REASON } from '../../reliableKernel/phaseDRecovery';
import type { CoordinateCompressionResult } from '../../reliableKernel/contextCompressionCoordinator';
import type { ContentObjectMetadata } from '../../reliableKernel/contentAddressedStore';
import type { ReliableDiagnosticObserver } from '../../reliableKernel/diagnosticJournal';
import {
  CompressionRebuildPreviewCache,
  type CompressionRebuildPreview
} from '../../reliableKernel/compressionRebuildPreview';
import { applyRequestCompressionSettings } from '../../reliableKernel/requestCompressionSettings';
import { isRetryableLocalExecutionError, LOCAL_EXECUTION_MAX_RETRIES, LocalExecutionRecoveryExhaustedError, localExecutionRetryDelayMs, waitForLocalExecutionRetry } from '../../reliableKernel/localExecutionRecovery';

const DEFAULT_LEASE_DURATION_MS = 30_000;
const EXTERNAL_WAKE_POLL_MS = 500;
const TERMINATION_RECOVERY_BASE_DELAY_MS = 250;
const TERMINATION_RECOVERY_MAX_DELAY_MS = 10_000;
/** A Host that does not serve a Conversation re-checks it rarely; folder changes trigger a rescan. */
const INELIGIBLE_RECHECK_MS = 30_000;
const UNKNOWN_ELIGIBILITY_BASE_DELAY_MS = 1_000;
const UNKNOWN_ELIGIBILITY_MAX_DELAY_MS = 30_000;
/** Another window's commits trigger at most one scan for Turns no live Host holds per interval. */
const UNHELD_TURN_SCAN_INTERVAL_MS = 2_000;
const UNHELD_TURN_RECOVERY_INTERVAL_MS = 5_000;
/** How long after a skipped lease's expiry the takeover scan looks again. */
const UNHELD_TURN_EXPIRY_MARGIN_MS = 250;
/** Queued admission stood down as busy or unknown retries on its own, with backoff. */
const ADMISSION_RETRY_BASE_DELAY_MS = 1_000;
const ADMISSION_RETRY_MAX_DELAY_MS = 30_000;
/** How often admission looks again at a Conversation this window's deletion is stopping. */
const DELETION_ADMISSION_RECHECK_MS = 500;
const TERMINATION_INPUT_KINDS = new Set([
  'interrupt_request',
  'interrupt_current_turn',
  'termination_request'
]);
const LOCAL_TURN_WAKE_DOMAINS = new Set([
  'EffectIntent',
  'EffectReceipt',
  'Operation',
  'ToolResultArtifact',
  'ToolOutcome',
  'ToolModelResult',
  'InteractionResponse',
  'FileChangeDecision',
  'ProcessReceipt',
  'PendingTurnInput',
  'RuntimeDelivery'
]);

interface DriveSlot {
  conversationId: string;
  turnId: string;
  requestedGeneration: bigint;
  completedGeneration: bigint;
  terminal: boolean;
  waitingExternalDataVersion?: string;
  waitingWakeFingerprint?: string;
  waitingContextHandleUpgrade?: true;
  waitingChildDeadlineAt?: number;
  maintenanceResult?: CoordinateCompressionResult;
  /** Why this Host did not drive the slot: another live Host owns it, or this Host does not serve it. */
  stoodDown?: Exclude<ConversationRuntimeEligibleClaimResult, 'owned'>;
  error?: unknown;
  task: Promise<void>;
}

type ManualCompressionMaintenance = (
  | {
      kind: 'manual_context_compression';
      version: 1;
      compressSegmentCount: number;
      commandSourceKey: string;
    }
  | {
      kind: 'manual_context_compression';
      version: 2;
      compressSegmentCount: number;
      target: CompressionCommandTarget;
      commandSourceKey: string;
    }) & { sourceReplay?: 'immutable_provenance' };

interface FrozenManualCompressionDrive {
  descriptor: ManualCompressionMaintenance;
  settingsSnapshotContentObjectId?: string;
  authoritySnapshotId: string;
  headRootId: string;
  compressSegmentCount: number;
}

interface AdmissionSlot {
  conversationId: string;
  requestedGeneration: bigint;
  completedGeneration: bigint;
  task: Promise<void>;
}

interface WaitingOwnedTurn {
  conversationId: string;
  turnId: string;
  externalDataVersion: string;
  wakeFingerprint: string;
  waitingContextHandleUpgrade?: true;
  childDeadlineAt?: number;
  childDeadlineRetryAt?: number;
}

interface DeferredRecoveryTurn {
  conversationId: string;
  turnId: string;
  nextAttemptAt?: number;
  failureCount?: number;
  unknownEligibilityCount?: number;
}

export interface ReliableConversationRunnerRecoveryReport {
  activeTurnsScanned: number;
  resumedTurnIds: string[];
  finalizedTurnIds: string[];
  needsHumanTurnIds: string[];
  liveOwnedTurnIds: string[];
  /** Active Turns left untouched for a Host that serves their project/frozen work environment. */
  ineligibleTurnIds: string[];
  /** Active Turns whose eligibility could not be established here; retried with backoff. */
  eligibilityUnknownTurnIds: string[];
  /** Stop requests this Host settled to a terminal state without executing the Turn. */
  interruptedTurnIds: string[];
  queuedConversationIds: string[];
}

/**
 * A stop's outcome. `executingWindowAlive` means a tool of the Turn is still running in another
 * window that is alive (or cannot be proven gone): the stop is recorded for that window.
 */
export type ReliableInterruptResult = TurnCommandResult & { executingWindowAlive?: true };

export interface ReliableManualCompressionResult {
  turnId: string;
  deduplicated: boolean;
  inProgress?: boolean;
  terminal?: {
    status: 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'outcome_unknown';
    reason: string;
  };
  compression?: CoordinateCompressionResult;
}

export interface ReliableManualCompressionDriveResult {
  terminalStatus: 'completed' | 'interrupted' | 'waiting';
  waitingContextHandleUpgrade?: true;
  compression?: CoordinateCompressionResult;
}

/** What a new Turn would be: see ConversationNextTurnOptions in conversationHostEligibility. */
export interface ConversationEntryOptions {
  executorAgentId?: string;
  inheritsFromTurnId?: string;
}

export type ConversationEntryEligibilityProbe = (
  conversationId: string,
  options?: ConversationEntryOptions
) => Promise<ConversationRuntimeExecutionEligibility>;

export type ReliableConversationRunnerErrorHandler = (
  error: unknown,
  context: {
    operation: 'drive' | 'admit-next' | 'watch-external' | 'watch-recovery';
    conversationId: string;
    turnId?: string;
  }
) => void;

/**
 * Product-side admission/drive coordinator. Durable ordering remains TurnIntent + ExecutionLease in
 * SQLite; this class only wakes the relevant Agent loop and drains the next frozen queued Intent.
 */
export class ReliableConversationRunner {
  private readonly active = new Map<string, DriveSlot>();
  private readonly admissions = new Map<string, AdmissionSlot>();
  private readonly waitingOwned = new Map<string, WaitingOwnedTurn>();
  private readonly deferredRecovery = new Map<string, DeferredRecoveryTurn>();
  private entryEligibility: ConversationEntryEligibilityProbe | undefined;
  private readonly admissionRetries = new Map<string, { failures: number; timer?: NodeJS.Timeout }>();
  private unheldScanAt = 0;
  private unheldScanRequested = false;
  private readonly admissionRechecks = new Set<Promise<void>>();
  private unheldScanTimer: NodeJS.Timeout | undefined;
  private unheldScanTask: Promise<void> | undefined;
  private readonly unheldRecoveredAt = new Map<string, number>();
  private unheldExpiryTimer: NodeJS.Timeout | undefined;
  private unheldExpiryAt: number | undefined;
  /** Lease hand-backs in progress (waiting for this Host's native calls of the Turn to settle). */
  private readonly leaseHandBacks = new Map<string, Promise<LeaseHandBackResult>>();
  /** Turn → Conversation: lease hand-backs a Conversation held by another window deferred; retried each poll. */
  private readonly pendingLeaseHandBacks = new Map<string, string>();
  private takeoverIncludesChildExecutions = false;
  private conversationTakeover: (conversationId: string) => Promise<void> = async (conversationId) => {
    await this.recoverStartup(undefined, conversationId);
  };
  private readonly terminationRecoveryFailures = new Map<string, number>();
  /** Host-local exception budgets; durable active Turns/queued Intents remain restart authority. */
  private readonly localDriveRecoveryFailures = new Map<string, number>();
  private readonly localAdmissionRecoveryFailures = new Map<string, number>();
  private readonly interruptCancellationSignaled = new Set<string>();
  private externalWakeTimer: NodeJS.Timeout | undefined;
  private unsubscribeExternalVersion: ((() => void) & { setIdle?(idle: boolean): void }) | undefined;
  private observedExternalDataVersion: string | undefined;
  private externalWakePollInFlight = false;
  private externalWakeTask: Promise<void> | undefined;
  private localWakeRequested = false;
  private localCancellationCheckNeeded = false;
  private cancellationCheckExternalDataVersion: string | undefined;
  private readonly uncheckedCancellationTurns = new Set<string>();
  private readonly unsubscribeCommit: () => void;
  private readonly rebuildPreviews = new CompressionRebuildPreviewCache();
  private disposed = false;

  public constructor(
    private readonly application: ReliableKernelApplication,
    private readonly leaseOwnerId: string,
    private readonly onError: ReliableConversationRunnerErrorHandler = defaultErrorHandler,
    private readonly leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
    private readonly diagnostics?: ReliableDiagnosticObserver
  ) {
    this.unsubscribeCommit = application.database.onCommit((commit) => {
      const hasPendingTurnInput = commit.changes.some((change) => change.domain === 'PendingTurnInput');
      if (hasPendingTurnInput) {
        this.localCancellationCheckNeeded = true;
        if (this.active.size > 0 && !this.disposed) {
          void this.cancelDurablyInterruptedLocalTurns().catch((error) => {
            if (this.disposed) return;
            const first = this.active.values().next().value as DriveSlot | undefined;
            this.onError(error, {
              operation: 'watch-external',
              conversationId: first?.conversationId ?? 'unknown',
              ...(first ? { turnId: first.turnId } : {})
            });
          });
        }
      }
      if (!commit.internalChangedDomains?.includes('ConversationContextHandleState')
        && !commit.changes.some((change) => LOCAL_TURN_WAKE_DOMAINS.has(change.domain))) return;
      this.localWakeRequested = true;
      this.ensureExternalWakePolling();
    });
  }

  public async input(input: {
    commandId: string;
    conversationId: string;
    text?: string;
    content?: MessageContent;
    agentId?: string;
    model?: ChatModelOverrideRecord;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    await this.requireExecutionHost(input.conversationId, executorOption(input.agentId));
    return this.conversationOwners.run(input.conversationId, async () => {
      const content = serializeUserContent(input.text, input.content);
      const command: TurnInputCommand = {
        source: { kind: 'command', key: input.commandId },
        ...this.lease(input.conversationId),
        ...(input.agentId?.trim() ? { executorAgentId: input.agentId.trim() } : {}),
        ...(input.model ? { modelOverride: input.model } : {}),
        content: content.value,
        contentType: content.contentType
      };
      const result = await this.application.turns.input(command);
      this.wake(result);
      return result;
    });
  }

  public async editGuidance(input: {
    commandId: string;
    conversationId: string;
    intentId: string;
    expectedRevisionSeq: string;
    text: string;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    return this.conversationOwners.run(input.conversationId, async () => {
      const command: TurnGuidanceEditCommand = {
        source: { kind: 'command', key: input.commandId },
        conversationId: input.conversationId,
        intentId: input.intentId,
        expectedRevisionSeq: input.expectedRevisionSeq,
        text: input.text
      };
      const result = await this.application.turns.editGuidance(command);
      this.wake(result);
      return result;
    });
  }

  public async cancelGuidance(input: {
    commandId: string;
    conversationId: string;
    intentId: string;
    expectedRevisionSeq: string;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    return this.conversationOwners.run(input.conversationId, async () => {
      const command: TurnGuidanceCancelCommand = {
        source: { kind: 'command', key: input.commandId },
        conversationId: input.conversationId,
        intentId: input.intentId,
        expectedRevisionSeq: input.expectedRevisionSeq
      };
      const result = await this.application.turns.cancelGuidance(command);
      this.wake(result);
      return result;
    });
  }

  public async setGuidanceHold(input: {
    commandId: string;
    conversationId: string;
    intentId: string;
    expectedRevisionSeq: string;
    hold: 'none' | 'paused';
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    return this.conversationOwners.run(input.conversationId, async () => {
      const command: TurnGuidanceHoldCommand = {
        source: { kind: 'command', key: input.commandId },
        conversationId: input.conversationId,
        intentId: input.intentId,
        expectedRevisionSeq: input.expectedRevisionSeq,
        hold: input.hold
      };
      const result = await this.application.turns.setGuidanceHold(command);
      this.wake(result);
      return result;
    });
  }

  public async reorderGuidance(input: {
    commandId: string;
    conversationId: string;
    items: Array<{ intentId: string; expectedRevisionSeq: string }>;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    return this.conversationOwners.run(input.conversationId, async () => {
      const command: TurnGuidanceReorderCommand = {
        source: { kind: 'command', key: input.commandId },
        conversationId: input.conversationId,
        items: input.items
      };
      const result = await this.application.turns.reorderGuidance(command);
      this.wake(result);
      return result;
    });
  }

  public async retry(input: {
    commandId: string;
    conversationId: string;
    sourceTurnId: string;
    target: MessageRetryTarget;
    expectedMessageRevisionId?: string;
    agentId?: string;
    model?: ChatModelOverrideRecord;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    await this.requireExecutionHost(input.conversationId, executorOption(input.agentId));
    return this.conversationOwners.run(input.conversationId, async () => {
      const command: TurnRetryCommand = {
        source: { kind: 'command', key: input.commandId },
        ...this.lease(input.conversationId),
        ...(input.agentId?.trim() ? { executorAgentId: input.agentId.trim() } : {}),
        ...(input.model ? { modelOverride: input.model } : {}),
        sourceTurnId: input.sourceTurnId,
        target: input.target,
        ...(input.expectedMessageRevisionId
          ? { expectedMessageRevisionId: input.expectedMessageRevisionId }
          : {})
      };
      const result = await this.application.turns.retry(command);
      this.wake(result);
      return result;
    });
  }

  public async editAndRun(input: {
    commandId: string;
    conversationId: string;
    messageId: string;
    expectedRevisionId: string;
    text?: string;
    content?: MessageContent;
    deleteFollowing?: boolean;
    agentId?: string;
    model?: ChatModelOverrideRecord;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    await this.requireExecutionHost(input.conversationId, executorOption(input.agentId));
    return this.conversationOwners.run(input.conversationId, async () => {
      const content = serializeUserContent(input.text, input.content);
      const command: TurnEditAndRunCommand = {
        source: { kind: 'command', key: input.commandId },
        ...this.lease(input.conversationId),
        messageId: input.messageId,
        expectedRevisionId: input.expectedRevisionId,
        content: content.value,
        contentType: content.contentType,
        ...(input.deleteFollowing ? { deleteFollowing: true } : {}),
        ...(input.agentId?.trim() ? { executorAgentId: input.agentId.trim() } : {}),
        ...(input.model ? { modelOverride: input.model } : {})
      };
      const result = await this.application.turns.editAndRun(command);
      this.wake(result);
      return result;
    });
  }

  public async continuation(input: {
    commandId: string;
    conversationId: string;
    sourceTurnId: string;
    text?: string;
    content?: MessageContent;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    await this.requireExecutionHost(input.conversationId);
    return this.conversationOwners.run(input.conversationId, async () => {
      const content = serializeUserContent(input.text, input.content);
      const command: TurnContinuationCommand = {
        source: { kind: 'command', key: input.commandId },
        ...this.lease(input.conversationId),
        sourceTurnId: input.sourceTurnId,
        content: content.value,
        contentType: content.contentType
      };
      const result = await this.application.turns.continuation(command);
      this.wake(result);
      return result;
    });
  }

  /**
   * Durable internal continuation without a visible synthetic user message. A non-null source Turn
   * supplies frozen authority; a collaboration delivery (null) runs under current settings.
   */
  public async runtimeContinuation(input: {
    commandId: string;
    deliveryId: string;
    conversationId: string;
    sourceTurnId: string | null;
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    // A continuation with a source Turn inherits that Turn's frozen work environment.
    await this.requireExecutionHost(
      input.conversationId,
      input.sourceTurnId === null ? {} : { inheritsFromTurnId: input.sourceTurnId }
    );
    return this.conversationOwners.run(input.conversationId, async () => {
      const command: TurnRuntimeContinuationCommand = {
        source: { kind: 'internal', key: input.commandId },
        ...this.lease(input.conversationId),
        sourceTurnId: input.sourceTurnId,
        deliveryId: input.deliveryId
      };
      const result = await this.application.turns.runtimeContinuation(command);
      this.wake(result);
      return result;
    });
  }

  /**
   * Runs an explicit compression command inside a no-visible-message maintenance Turn. The Turn
   * supplies the same ExecutionLease/Authority/ModelRequest fences as normal Agent work, while the
   * completed maintenance Turn remains absent from the chat transcript.
   */
  public async manualCompression(input: {
    commandId: string;
    conversationId: string;
    compressSegmentCount: number;
    target?: CompressionCommandTarget;
    sourceReplay?: 'immutable_provenance';
  }): Promise<ReliableManualCompressionResult> {
    this.requireOpen();
    await this.requireExecutionHost(input.conversationId, await this.manualCompressionEntry(input.conversationId));
    return this.conversationOwners.run(input.conversationId, async () => {
      const replay = await this.inspectManualCompression({
        commandId: input.commandId,
        conversationId: input.conversationId,
        target: input.target,
        sourceReplay: input.sourceReplay
      });
      if (replay) return replay;
      const started = await this.admitManualCompression(input);
      const turnId = requireId(started.turnId, 'Manual compression Turn.id');
      if (started.admitted !== true) {
        throw new Error('手动压缩维护 Turn 未取得当前对话执行租约。');
      }
      // Use the same registered DriveSlot as ordinary Turns. This makes remote durable interrupts,
      // lease renewal/handoff and waitForIdle observe maintenance work; scheduleDrive classifies the
      // Turn from its immutable TurnIntent payload before choosing a driver.
      const slot = this.scheduleDrive(input.conversationId, turnId);
      if (!slot) throw new Error('手动压缩维护 Turn 未能进入可靠调度。');
      await slot.task;
      if (slot.stoodDown === 'ineligible' || slot.stoodDown === 'unknown') {
        // Nothing ran: close the maintenance Turn here rather than leave it active for no Host.
        await this.failUnstartedManualCompression(input.conversationId, turnId);
        throw new ConversationHostIneligibleError(input.conversationId, slot.stoodDown);
      }
      if (slot.error) throw slot.error;
      return {
        turnId,
        deduplicated: started.deduplicated,
        ...(slot.maintenanceResult ? { compression: slot.maintenanceResult } : {})
      };
    });
  }

  /**
   * Admits the immutable maintenance Turn for either the ordinary conversation scheduler or the
   * scheduler that owns a ChildExecution. Driving is deliberately separate: scheduler membership
   * and the ExecutionLease owner must remain the same across live work and startup recovery.
   */
  public async admitManualCompression(input: {
    commandId: string;
    conversationId: string;
    compressSegmentCount: number;
    target?: CompressionCommandTarget;
    sourceReplay?: 'immutable_provenance';
    childExecution?: {
      childExecutionId: string;
      leaseOwnerId: string;
    };
  }): Promise<TurnCommandResult> {
    this.requireOpen();
    await this.requireExecutionHost(
      input.conversationId,
      await this.manualCompressionEntry(input.conversationId, input.childExecution?.childExecutionId)
    );
    const sourceReplay = parseManualCompressionSourceReplay(input.sourceReplay, input.target);
    return this.conversationOwners.run(input.conversationId, async () => {
      if (sourceReplay) {
        const heads = await listAllDomainRows(this.application.database, 'ConversationContextHeadLink', {
          conversation_id: input.conversationId
        });
        if (heads.length !== 1 || input.target?.kind !== 'current_head'
          || heads[0].root_id !== input.target.expectedRootId) {
          throw new Error('重建摘要的当前上下文已变化，请重新确认。');
        }
        const structure = await this.application.context.materializeStructure(input.target.expectedRootId);
        if (structure.records.length === 0 || structure.records.length !== input.compressSegmentCount) {
          throw new Error('从原始记录重建摘要必须包含当前完整上下文。');
        }
      }
      const commandSourceKey = `manual-compression:${input.commandId}:turn`;
      const sourceTurnId = await this.manualCompressionSourceTurn(
        input.conversationId,
        input.childExecution?.childExecutionId
      );
      const execution = input.childExecution
        ? {
            conversationId: input.conversationId,
            leaseOwnerId: requireId(input.childExecution.leaseOwnerId, 'Child scheduler lease owner'),
            hostBootId: this.application.database.hostBootId,
            leaseExpiresAt: new Date(Date.now() + this.leaseDurationMs).toISOString(),
            membership: {
              kind: 'child_execution' as const,
              childExecutionId: requireId(
                input.childExecution.childExecutionId,
                'Manual compression ChildExecution.id'
              )
            }
          }
        : this.lease(input.conversationId);
      return this.application.turns.runtimeContinuation({
        source: { kind: 'internal', key: commandSourceKey },
        ...execution,
        sourceTurnId,
        // Calls which predate target freezing retain the exact v1 descriptor. Every UI command now
        // supplies a frozen target and therefore emits v2; recovery must continue to understand
        // already-persisted v1 Turns without rewriting their identity or payload shape.
        maintenance: input.target
          ? {
              kind: 'manual_context_compression',
              version: 2,
              compressSegmentCount: input.compressSegmentCount,
              target: input.target,
              ...(sourceReplay ? { sourceReplay } : {}),
              commandSourceKey
            }
          : {
              kind: 'manual_context_compression',
              version: 1,
              compressSegmentCount: input.compressSegmentCount,
              commandSourceKey
            }
      });
    });
  }

  /**
   * A maintenance Turn this window admitted but may not drive (its eligibility changed in between)
   * is recorded as failed under the lease it still holds; no model request was made.
   */
  private async failUnstartedManualCompression(conversationId: string, turnId: string): Promise<void> {
    this.forgetRecoveryCandidate(turnId);
    this.ensureExternalWakePolling();
    const fence = await this.application.turns.executionLeaseFence({
      turnId,
      leaseOwnerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId
    });
    if (!fence) return;
    await runWithExecutionLeaseFence(fence, () => this.application.turns.terminal({
      source: { kind: 'internal', key: `manual-compression-maintenance:${turnId}:not-served` },
      turnId,
      terminalStatus: 'failed',
      reason: 'manual_context_compression_not_served_here'
    }));
    this.scheduleAdmission(conversationId);
  }

  /** Runs a maintenance descriptor under the caller's already-established execution fence. */
  public async driveManualCompressionIfPresent(input: {
    conversationId: string;
    turnId: string;
  }): Promise<ReliableManualCompressionDriveResult | null> {
    this.requireOpen();
    const slot = {
      conversationId: requireId(input.conversationId, 'Manual compression Conversation.id'),
      turnId: requireId(input.turnId, 'Manual compression Turn.id')
    };
    await this.requireExecutionHost(slot.conversationId);
    // The caller holds the execution fence; it must also hold this Conversation's runtime
    // ownership. Driving peer-owned work is never allowed, even through an established fence.
    await this.conversationOwners.assertOwned(slot.conversationId);
    const frozen = await this.readManualCompressionDrive(slot);
    return frozen ? this.driveManualCompression(slot, frozen) : null;
  }

  /**
   * The Agent that executes a manual compression's maintenance Turn: its source Turn's executor
   * (the maintenance Turn inherits that authority and freezes the work environment that Agent's
   * next Turn would use here), or the Conversation's default Agent without a source Turn. The entry
   * decision uses the same Agent, so it approves exactly the work environment the Turn freezes.
   */
  public async manualCompressionExecutorAgentId(
    conversationId: string,
    childExecutionId?: string
  ): Promise<string | undefined> {
    const sourceTurnId = await this.manualCompressionSourceTurn(conversationId, childExecutionId);
    if (!sourceTurnId) return undefined;
    const [executor] = await listAllDomainRows(this.application.database, 'TurnExecutorLink', { turn_id: sourceTurnId });
    return requireId(executor?.agent_id, 'TurnExecutorLink.agent_id');
  }

  private async manualCompressionEntry(conversationId: string, childExecutionId?: string): Promise<ConversationEntryOptions> {
    return executorOption(await this.manualCompressionExecutorAgentId(conversationId, childExecutionId));
  }

  /**
   * The Turn whose frozen authority a manual compression inherits: the latest ended Turn the
   * Conversation admitted itself. Copied history Turns of a fork have no TurnIntent here and never
   * supply the authority of new work; without an own Turn the maintenance Turn (null) compiles the
   * Conversation's current settings.
   */
  private async manualCompressionSourceTurn(
    conversationId: string,
    childExecutionId?: string
  ): Promise<string | null> {
    if (childExecutionId) {
      const links = (await listAllDomainRows(this.application.database, 'ChildExecutionTurnLink', {
        child_execution_id: childExecutionId
      })).sort((left, right) => compareBigInt(right.turn_seq, left.turn_seq));
      const latest = links[0];
      if (!latest) throw new Error('ChildExecution 没有可供手动压缩继承的 Turn 谱系。');
      const sourceTurnId = requireId(latest.turn_id, 'Manual compression child source Turn.id');
      const sourceTurns = await listAllDomainRows(this.application.database, 'Turn', { id: sourceTurnId });
      if (sourceTurns.length !== 1 || sourceTurns[0].conversation_id !== conversationId) {
        throw new Error('ChildExecution 最新 Turn 不属于当前 Conversation。');
      }
      const [authority, executor] = await Promise.all([
        listAllDomainRows(this.application.database, 'AuthoritySnapshot', { turn_id: sourceTurnId }),
        listAllDomainRows(this.application.database, 'TurnExecutorLink', { turn_id: sourceTurnId })
      ]);
      if (authority.length !== 1 || executor.length !== 1) {
        throw new Error('ChildExecution 最新 Turn 缺少可继承的冻结模型配置。');
      }
      return sourceTurnId;
    }
    const ownTurnIds = new Set((await listAllDomainRows(this.application.database, 'TurnIntent', {
      conversation_id: conversationId
    })).flatMap((intent) => typeof intent.turn_id === 'string' ? [intent.turn_id] : []));
    const candidates = (await listAllDomainRows(this.application.database, 'Turn', {
      conversation_id: conversationId,
      status: 'terminated'
    }))
      .filter((turn) => turn.conversation_id === conversationId && turn.status === 'terminated'
        && ownTurnIds.has(requireId(turn.id, 'Manual compression source Turn.id')))
      .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at))
        || String(right.id).localeCompare(String(left.id)));
    for (const candidate of candidates) {
      const candidateId = requireId(candidate.id, 'Manual compression source Turn.id');
      const [authority, executor] = await Promise.all([
        listAllDomainRows(this.application.database, 'AuthoritySnapshot', { turn_id: candidateId }),
        listAllDomainRows(this.application.database, 'TurnExecutorLink', { turn_id: candidateId })
      ]);
      if (authority.length === 1 && executor.length === 1) {
        return candidateId;
      }
    }
    return null;
  }

  /**
   * Read-only estimate of rebuilding the current summary from original records. It resolves the same
   * source Turn, maintenance authority and current compression settings a rebuild would freeze and
   * previews that frozen plan; no Turn is admitted and nothing is written.
   */
  public async previewSourceReplayCompression(input: {
    conversationId: string;
    expectedRootId: string;
    childExecutionId?: string;
  }): Promise<CompressionRebuildPreview> {
    this.requireOpen();
    const conversationId = requireId(input.conversationId, 'Compression rebuild preview Conversation.id');
    const expectedRootId = requireId(input.expectedRootId, 'Compression rebuild preview expectedRootId');
    const heads = await listAllDomainRows(this.application.database, 'ConversationContextHeadLink', {
      conversation_id: conversationId
    });
    if (heads.length !== 1) throw new Error('Conversation 缺少唯一当前 Context head。');
    if (heads[0].root_id !== expectedRootId) return { outcome: { kind: 'stale' } };
    const sourceTurnId = await this.manualCompressionSourceTurn(conversationId, input.childExecutionId);
    const authority = await this.application.turns.previewMaintenanceAuthority(conversationId, sourceTurnId);
    const settings = await this.application.modelProvider.resolveCurrentRequestSettings(authority, conversationId);
    return this.rebuildPreviews.preview({
      database: this.application.database,
      contentStore: this.application.contentStore,
      conversationId,
      rootId: expectedRootId,
      authority: settings === undefined ? authority : applyRequestCompressionSettings(authority, settings)
    });
  }

  /** Reads an already-admitted exact maintenance command without consulting the mutable Context head. */
  public async inspectManualCompression(input: {
    commandId: string;
    conversationId: string;
    target?: CompressionCommandTarget;
    sourceReplay?: 'immutable_provenance';
  }): Promise<ReliableManualCompressionResult | null> {
    this.requireOpen();
    const sourceReplay = parseManualCompressionSourceReplay(input.sourceReplay, input.target);
    const commandSourceKey = `manual-compression:${input.commandId}:turn`;
    const existingReceipts = await listAllDomainRows(this.application.database, 'CommandReceipt', {
      source_kind: 'internal',
      source_key: commandSourceKey
    });
    if (existingReceipts.length > 1) throw new Error('手动压缩命令身份不唯一。');
    if (existingReceipts.length === 0) return null;
    const existingTurnId = await this.findManualCompressionTurn(commandSourceKey, input.conversationId);
    if (!existingTurnId) throw new Error('手动压缩命令回执缺少对应的维护 Turn。');
    const descriptor = await this.readRuntimeMaintenanceDescriptor({
      conversationId: input.conversationId,
      turnId: existingTurnId
    });
    if (
      !descriptor
      || descriptor.sourceReplay !== sourceReplay
      || (descriptor.version === 1 && input.target !== undefined)
      || (descriptor.version === 2 && (!input.target || !sameCompressionTarget(descriptor.target, input.target)))
    ) {
      throw new Error('相同的手动压缩命令被用于不同的冻结目标或原始记录重建方式。');
    }
    const existing = (await listAllDomainRows(this.application.database, 'Turn', { id: existingTurnId }))[0];
    if (!existing || existing.conversation_id !== input.conversationId) {
      throw new Error('手动压缩命令回放指向另一 Conversation。');
    }
    if (existing.status !== 'terminated') {
      return { turnId: existingTurnId, deduplicated: true, inProgress: true };
    }
    const terminations = await listAllDomainRows(this.application.database, 'TurnTermination', {
      turn_id: existingTurnId
    });
    if (terminations.length !== 1) {
      throw new Error('已终止的手动压缩 Turn 缺少唯一终态事实。');
    }
    const terminal = {
      status: parseTurnTerminalStatus(terminations[0].terminal_status),
      reason: requireId(terminations[0].reason, 'Manual compression TurnTermination.reason')
    };
    return terminal.status === 'completed' && terminal.reason === 'manual_context_compression_completed'
      ? { turnId: existingTurnId, deduplicated: true }
      : { turnId: existingTurnId, deduplicated: true, terminal };
  }

  public resume(conversationId: string, turnId: string): void {
    if (this.disposed) return;
    this.scheduleDrive(conversationId, turnId);
  }

  /**
   * Startup entrypoint, to be called after ReliableKernelApplication.recover(). It reclaims every
   * resumable active Turn according to identity.json, finalizes orphan Turns, and level-triggers
   * ordinary queued admission. Scheduling is idempotent; use waitForIdle() only when shutdown/tests
   * need to drain the resulting work.
   *
   * Every recovered Conversation is first claimed through the runtime owner manager. A
   * Conversation owned by a live/unknown peer Host is skipped (reported as live-owned) without
   * poisoning unrelated recovery; resume candidates stay level-triggered via deferredRecovery so
   * a later peer release/shutdown still reclaims execution in this Host.
   *
   * A Conversation this Host does not serve (its project folder or frozen work environment is not
   * open here, or that cannot be established) is never executed here. Control-only settlement still
   * happens in any window: an orphan Turn is finalized and a durable stop request is recorded as the
   * terminal state. Other Turns stay active for the Host that serves them and remain low-frequency
   * candidates here, so opening the folder (rescan) or recovering eligibility picks them up.
   *
   * Passing conversationId scopes every repository scan and ownership claim to that one
   * Conversation: a view taking over a crashed peer's Conversation recovers it inside this
   * already-running Host without a reboot or a global sweep.
   */
  public async recoverStartup(
    signal?: AbortSignal,
    conversationId?: string
  ): Promise<ReliableConversationRunnerRecoveryReport> {
    this.requireOpen();
    signal?.throwIfAborted();
    const scopedConversationId = conversationId === undefined
      ? undefined
      : requireId(conversationId, 'Recovery Conversation.id');
    const childTurnIds = new Set(
      (await listAllDomainRows(this.application.database, 'ChildExecutionActiveTurnLink'))
        .map((link) => requireId(link.turn_id, 'ChildExecutionActiveTurnLink.turn_id'))
    );
    // The mutable active pointer is committed atomically with every child Turn admission. Reading
    // it avoids scanning immutable historical membership while still preventing this runner from
    // replacing the child coordinator's lease generation.
    const activeTurns = (await listAllDomainRows(this.application.database, 'Turn', {
      status: 'active',
      ...(scopedConversationId ? { conversation_id: scopedConversationId } : {})
    }))
      .filter((turn) => !childTurnIds.has(requireId(turn.id, 'Turn.id')))
      .sort((left, right) => String(left.created_at).localeCompare(String(right.created_at))
        || String(left.id).localeCompare(String(right.id)));
    const report: ReliableConversationRunnerRecoveryReport = {
      activeTurnsScanned: activeTurns.length,
      resumedTurnIds: [],
      finalizedTurnIds: [],
      needsHumanTurnIds: [],
      liveOwnedTurnIds: [],
      ineligibleTurnIds: [],
      eligibilityUnknownTurnIds: [],
      interruptedTurnIds: [],
      queuedConversationIds: []
    };
    const admissionBlockedConversationIds = new Set<string>();
    const ownership = new Map<string, ConversationRuntimeEligibleClaimResult>();
    for (const turn of activeTurns) {
      signal?.throwIfAborted();
      const turnId = requireId(turn.id, 'Turn.id');
      const turnConversationId = requireId(turn.conversation_id, 'Turn.conversation_id');
      if (this.retainRecoveryForActiveSlot(turnId)) {
        report.liveOwnedTurnIds.push(turnId);
        admissionBlockedConversationIds.add(turnConversationId);
        continue;
      }
      const facts = await this.application.turns.recoveryFacts(turnId);
      if (facts.judgment === 'needs_human') {
        report.needsHumanTurnIds.push(turnId);
        admissionBlockedConversationIds.add(turnConversationId);
        continue;
      }
      const claim = await this.tryOwnConversation(turnConversationId, ownership);
      if (this.retainRecoveryForActiveSlot(turnId)) {
        report.liveOwnedTurnIds.push(turnId);
        admissionBlockedConversationIds.add(turnConversationId);
        continue;
      }
      if (claim === 'busy') {
        // A live peer Host owns this Conversation. Skipping it must not poison unrelated
        // recovery; the resume candidate stays level-triggered for a later release/shutdown.
        report.liveOwnedTurnIds.push(turnId);
        admissionBlockedConversationIds.add(turnConversationId);
        if (facts.judgment === 'resume') this.deferRecoveryCandidate(turnConversationId, turnId, 'busy');
        continue;
      }
      if (claim === 'ineligible' || claim === 'unknown') {
        admissionBlockedConversationIds.add(turnConversationId);
        const settled = await this.settleWithoutExecution(turnConversationId, turnId);
        if (settled === 'finalized') report.finalizedTurnIds.push(turnId);
        else if (settled === 'interrupted') report.interruptedTurnIds.push(turnId);
        else if (settled === 'inactive') continue;
        else if (settled === 'busy') {
          report.liveOwnedTurnIds.push(turnId);
          this.deferRecoveryCandidate(turnConversationId, turnId, 'busy');
        } else {
          (claim === 'ineligible' ? report.ineligibleTurnIds : report.eligibilityUnknownTurnIds).push(turnId);
          this.deferRecoveryCandidate(turnConversationId, turnId, claim);
        }
        continue;
      }
      if (facts.judgment === 'finalize') {
        await this.application.turns.finalizeRecovery({
          source: { kind: 'recovery', key: `runner-finalize-orphan:${turnId}` },
          turnId,
          terminalStatus: 'cancelled',
          reason: 'Startup recovery finalized an active Turn with no execution ownership or pending input.'
        });
        report.finalizedTurnIds.push(turnId);
        continue;
      }
      const claimed = await this.application.turns.claimRecoveryExecution({
        turnId,
        ...this.lease(turnConversationId)
      });
      if (!claimed) {
        // A live owner or another recovery contender won the exact-row CAS. Both are safe,
        // non-error startup outcomes; this Host must not schedule the Turn.
        report.liveOwnedTurnIds.push(turnId);
        admissionBlockedConversationIds.add(turnConversationId);
        this.deferRecoveryCandidate(turnConversationId, turnId, 'busy');
        continue;
      }
      // A command can have scheduled a local drive during the claim's asynchronous reads.
      // Its slot must finish before this recovery wake is allowed to replace it.
      if (this.retainRecoveryForActiveSlot(turnId)) {
        report.liveOwnedTurnIds.push(turnId);
        admissionBlockedConversationIds.add(turnConversationId);
        continue;
      }
      this.deferredRecovery.delete(turnId);
      report.resumedTurnIds.push(turnId);
      admissionBlockedConversationIds.add(turnConversationId);
      this.scheduleDrive(turnConversationId, turnId);
    }

    const [queued, childIntentLinks] = await Promise.all([
      listAllDomainRows(this.application.database, 'TurnIntent', {
        state: 'queued',
        turn_id: null,
        ...(scopedConversationId ? { conversation_id: scopedConversationId } : {})
      }),
      listAllDomainRows(this.application.database, 'ChildExecutionIntentLink', { state: 'pending' })
    ]);
    const childIntentIds = new Set(childIntentLinks.map((link) => String(link.turn_intent_id)));
    const queuedConversationIds = [...new Set(queued
      .filter((intent) => !childIntentIds.has(String(intent.id)))
      .filter((intent) => !admissionBlockedConversationIds.has(String(intent.conversation_id)))
      .map((intent) => requireId(intent.conversation_id, 'TurnIntent.conversation_id'))
    )].sort();
    for (const queuedConversationId of queuedConversationIds) {
      signal?.throwIfAborted();
      // Queued admission drains only under this Host's Conversation ownership; a live peer owner
      // drains its own queue and a Host that does not serve it leaves it for the project's Host.
      const claim = await this.tryOwnConversation(queuedConversationId, ownership);
      if (claim !== 'owned') {
        await this.deferUnownedAdmission(queuedConversationId, claim);
        continue;
      }
      report.queuedConversationIds.push(queuedConversationId);
      this.scheduleAdmission(queuedConversationId);
    }
    if (!scopedConversationId) {
      // Counts only; no identifiers or content. `unchanged` = left for the Host serving the project,
      // `unknown` = eligibility could not be established here.
      this.diagnostics?.observe({
        eventKind: 'recovery.scan.completed',
        scopeKind: 'runtime',
        metadata: {
          kind: 'conversation-runner',
          status: 'completed',
          hostBootId: this.application.database.hostBootId,
          scanned: report.activeTurnsScanned,
          reconciled: report.resumedTurnIds.length + report.finalizedTurnIds.length + report.interruptedTurnIds.length,
          unchanged: report.ineligibleTurnIds.length,
          unknown: report.eligibilityUnknownTurnIds.length
        }
      });
    }
    return report;
  }

  /**
   * Re-evaluates every candidate now, for example after the window's folders changed or its
   * workspace synchronization recovered. Busy results go back to the deferred candidates.
   */
  public async rescan(signal?: AbortSignal): Promise<ReliableConversationRunnerRecoveryReport> {
    this.requireOpen();
    for (const deferred of this.deferredRecovery.values()) delete deferred.nextAttemptAt;
    // A waiting Turn whose folder left this window stops being held here for execution.
    for (const waiting of [...this.waitingOwned.values()]) {
      const eligibility = await this.conversationOwners.executionEligibility(waiting.conversationId);
      if (eligibility === 'eligible') continue;
      this.deferRecoveryCandidate(waiting.conversationId, waiting.turnId, eligibility);
      if (eligibility === 'ineligible') await this.releaseWaitingTurn(waiting.conversationId, waiting.turnId);
      await this.conversationOwners.releaseIfIdle(waiting.conversationId);
    }
    return this.recoverStartup(signal);
  }

  /**
   * A Turn whose lease this window holds but which it no longer serves (its folder left the window)
   * and does not drive: the lease goes back so a window serving the Conversation continues the Turn
   * (an answer, a stop) while this one stays open. This window's native calls of the Turn that still
   * run finish first and record their results here; then the lease row this window holds goes back
   * whether or not it expired (a Turn that waited longer than the lease is still held by this live
   * Host, which no other Host may displace). A caller never waits for such a call: the hand-back
   * then completes in the background ('quiescing'). 'busy' means another window holds the
   * Conversation right now: the hand-back stays pending and each wake poll retries it while this
   * Host still holds the lease and does not serve the Conversation.
   */
  private releaseWaitingTurn(conversationId: string, turnId: string): Promise<LeaseHandBackResult> {
    if (this.leaseHandBacks.has(turnId)) return Promise.resolve('quiescing');
    // A drive in progress hands its lease back itself, between rounds.
    if (this.active.has(turnId)) return Promise.resolve('not_held');
    const detached = this.application.agentLoop.hasNativeCalls(turnId);
    const lease = {
      turnId,
      leaseOwnerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId
    };
    const handBack = (async (): Promise<LeaseHandBackResult> => {
      try {
        await this.application.agentLoop.quiesceNativeCalls(turnId);
        if (this.disposed) return 'not_held';
        // Nothing to hand back: the Conversation is not claimed for it.
        if (!await this.application.turns.heldExecutionLeaseFence(lease)) return 'not_held';
        return await this.conversationOwners.run(conversationId, async () => {
          // Re-checked under the claim: the folder may have come back meanwhile, and a drive owns its lease.
          if (this.active.has(turnId)
            || await this.conversationOwners.executionEligibility(conversationId) !== 'ineligible') return 'not_held';
          const fence = await this.application.turns.heldExecutionLeaseFence(lease);
          if (!fence) return 'not_held';
          return await this.application.turns.releaseExecutionLease(fence) ? 'released' : 'not_held';
        });
      } catch (error) {
        if (isConversationRuntimeOwnerBusyError(error)) return 'busy';
        this.onError(error, { operation: 'watch-external', conversationId, turnId });
        return isRetryableLocalExecutionError(error) ? 'retry' : 'not_held';
      }
    })().then((result) => {
      if ((result === 'busy' || result === 'retry') && !this.disposed) {
        this.pendingLeaseHandBacks.set(turnId, conversationId);
        this.ensureExternalWakePolling();
      } else {
        this.pendingLeaseHandBacks.delete(turnId);
        this.ensureExternalWakePolling();
      }
      return result;
    }).finally(() => {
      if (this.leaseHandBacks.get(turnId) === handBack) this.leaseHandBacks.delete(turnId);
    });
    this.leaseHandBacks.set(turnId, handBack);
    return detached ? Promise.resolve('quiescing') : handBack;
  }

  /**
   * A stop works in every window. The durable request is always written first; a live owner then
   * executes it. Without one, a Host that serves the Conversation recovers and drives the Turn,
   * which records the interrupt; any other Host settles the request to the terminal state under a
   * short control claim, without the Provider or tools, and hands the Conversation back.
   */
  public async interrupt(input: {
    commandId: string;
    conversationId: string;
    turnId: string;
    expectedLeaseGeneration?: string;
    reason: string;
  }): Promise<ReliableInterruptResult> {
    this.requireOpen();
    const result = await this.application.turns.requestExternalInterrupt(input.conversationId, {
      source: { kind: 'command', key: input.commandId },
      turnId: input.turnId,
      ...(input.expectedLeaseGeneration
        ? { expectedLeaseGeneration: input.expectedLeaseGeneration }
        : {}),
      reason: input.reason
    });
    if (result.ignoredBecauseTerminal) return result;
    // Only this explicit stop may close work a window left running when it exited unexpectedly. A
    // window serving the Conversation first recovers that work the way startup does, checking the
    // workspace where it can; only what remains unresolved is then closed as outcome_unknown.
    if (!this.active.has(input.turnId)) {
      await this.recoverDeadHostEffectsByInspection(input.conversationId, input.turnId);
      await this.recordSpawnedChildren(input.turnId);
      const closed = await this.settleDeadHostExecution(input.conversationId, input.turnId);
      if (closed === 'interrupted') return result;
      if (closed === 'live') return { ...await this.interruptThroughOwner(input, result), executingWindowAlive: true };
    }
    return this.interruptThroughOwner(input, result);
  }

  private async recoverDeadHostEffectsByInspection(conversationId: string, turnId: string): Promise<void> {
    try {
      if (await this.conversationOwners.executionEligibility(conversationId) !== 'eligible') return;
      const preview = await this.application.phaseDRecovery.deadHostEffectsForTurn(
        turnId,
        this.application.database.hostBootId
      );
      if (preview.state !== 'dead') return;
      await this.application.phaseDRecovery.runAll(undefined, conversationId);
    } catch (error) {
      this.onError(error, { operation: 'watch-recovery', conversationId, turnId });
    }
  }

  /**
   * A user's stop of a Turn whose run_agent spawn was dispatched but never receipted because the
   * window that dispatched it exited in between (deadHostEffectsForTurn lists spawns only once that
   * Host is proven dead; while it lives, it records the spawn and drives the child itself). The spawn
   * transaction already created the child, so the spawn is recorded as succeeded through the child
   * scheduler's own recovery transition, under the child Conversation's short control claim; the
   * stop then closes the parent's wait and a cascade stops the child. Nothing is driven here: a
   * child that should now run is handed back at once, so a window's child scheduler that serves it
   * takes it over (an ordinary stop lets the child continue in the background).
   */
  private async recordSpawnedChildren(turnId: string): Promise<void> {
    try {
      const effects = await this.application.phaseDRecovery.deadHostEffectsForTurn(
        turnId,
        this.application.database.hostBootId
      );
      if (effects.state !== 'unsupported' || !effects.spawnEffectIntentIds) return;
      for (const effectIntentId of effects.spawnEffectIntentIds) {
        const childConversationId = await this.spawnedChildConversation(effectIntentId);
        await this.conversationOwners.run(childConversationId, async () => {
          const recovered = await this.application.runtime.children.recoverSpawnIntent(effectIntentId);
          if (recovered.shouldDrive) await this.conversationOwners.handBack(childConversationId);
        });
      }
    } catch (error) {
      if (!isConversationRuntimeOwnerBusyError(error)) {
        this.onError(error, { operation: 'watch-recovery', conversationId: 'unknown', turnId });
      }
    }
  }

  private async spawnedChildConversation(effectIntentId: string): Promise<string> {
    const [intent] = await listAllDomainRows(this.application.database, 'EffectIntent', { id: effectIntentId });
    const [attempt] = await listAllDomainRows(this.application.database, 'Attempt', {
      id: requireId(intent?.attempt_id, 'EffectIntent.attempt_id')
    });
    const [operation] = await listAllDomainRows(this.application.database, 'Operation', {
      id: requireId(attempt?.operation_id, 'Attempt.operation_id')
    });
    if (operation?.owner_kind !== 'child_execution') throw new Error(`Spawn ${effectIntentId} has no ChildExecution Operation.`);
    const [child] = await listAllDomainRows(this.application.database, 'ChildExecution', {
      id: requireId(operation.owner_id, 'Operation.owner_id')
    });
    return requireId(child?.child_conversation_id, 'ChildExecution.child_conversation_id');
  }

  private async interruptThroughOwner(
    input: { conversationId: string; turnId: string; reason: string },
    result: TurnCommandResult
  ): Promise<ReliableInterruptResult> {
    const eligibility = await this.conversationOwners.executionEligibility(input.conversationId);
    // A Turn running here stops through its own drive, whatever this window serves now.
    if (this.active.has(input.turnId) || (eligibility === 'eligible' && this.conversationOwners.owns(input.conversationId))) {
      this.scheduleDrive(input.conversationId, input.turnId);
      void this.cancelLocalExecution(input.conversationId, input.turnId, input.reason).catch((error) => {
        this.onError(error, {
          operation: 'drive',
          conversationId: input.conversationId,
          turnId: input.turnId
        });
      });
      return result;
    }
    if (eligibility === 'eligible') {
      // Not owned here: take it over like a view would; a live owner keeps it and executes the stop.
      void this.recoverStartup(undefined, input.conversationId).catch((error) => {
        this.onError(error, { operation: 'watch-recovery', conversationId: input.conversationId, turnId: input.turnId });
      });
      return result;
    }
    const settled = await this.settleWithoutExecution(input.conversationId, input.turnId);
    if (settled === 'busy') this.deferRecoveryCandidate(input.conversationId, input.turnId, 'busy');
    else if (settled === 'retry' || settled === 'none') {
      this.deferRecoveryCandidate(input.conversationId, input.turnId, eligibility);
    }
    return result;
  }

  /**
   * Control-only settlement for a Host that must not execute the Conversation. An orphan Turn (no
   * lease, no pending input) is finalized; a durable stop request is recorded as the terminal state
   * through the Agent loop's termination path, which cancels durable waits and never dispatches the
   * Provider or tools. The short claim is handed back by the owner manager right after. 'busy'
   * means a live Host owns the Conversation and executes the request itself.
   */
  private async settleWithoutExecution(
    conversationId: string,
    turnId: string
  ): Promise<'finalized' | 'interrupted' | 'inactive' | 'none' | 'busy' | 'retry'> {
    try {
      // Read-only preview first, so a candidate with nothing to settle never touches the owner record.
      const preview = await this.application.turns.recoveryFacts(turnId);
      if (preview.turnStatus !== 'active') return 'inactive';
      if (preview.judgment === 'needs_human') return 'none';
      if (preview.judgment === 'resume' && !await this.findPendingTermination(turnId)) return 'none';
      return await this.conversationOwners.run(conversationId, async () => {
        const facts = await this.application.turns.recoveryFacts(turnId);
        if (facts.turnStatus !== 'active') return 'inactive';
        if (facts.judgment === 'finalize') {
          await this.application.turns.finalizeRecovery({
            source: { kind: 'recovery', key: `runner-finalize-orphan:${turnId}` },
            turnId,
            terminalStatus: 'cancelled',
            reason: 'Recovery finalized an active Turn with no execution ownership or pending input.'
          });
          return 'finalized';
        }
        if (facts.judgment !== 'resume' || !await this.findPendingTermination(turnId)) return 'none';
        // Work dispatched without a Receipt stays with the Host that ran it: a live one handles the
        // stop, and only a user's explicit stop closes what a dead one left (settleDeadHostExecution).
        // Effects never dispatched, such as an approved file change not applied yet, are cancelled.
        const effects = await this.application.phaseDRecovery.deadHostEffectsForTurn(
          turnId,
          this.application.database.hostBootId
        );
        if (effects.state !== 'none') return 'none';
        const fence = await this.claimControlLease(conversationId, turnId);
        // A live lease holder observes the durable request and stops the Turn itself.
        if (!fence) return 'busy';
        return await this.settleUnderClaimedLease(fence, async () => {
          await this.application.phaseDRecovery.reconcileArrivedReceipts(effects.receiptEffectIntentIds);
          return this.application.agentLoop.terminateRequested(turnId);
        }) ? 'interrupted' : 'retry';
      });
    } catch (error) {
      if (isConversationRuntimeOwnerBusyError(error)) return 'busy';
      this.onError(error, { operation: 'watch-recovery', conversationId, turnId });
      return 'retry';
    }
  }

  /**
   * A user's explicit stop of a Turn whose tool is still marked executing by a window that exited
   * unexpectedly. Only when every Host that dispatched that work, and the Host holding the Turn's
   * lease, is proven dead (process gone or PID reused) is the work closed as outcome_unknown with
   * DEAD_HOST_STOP_REASON and the Turn recorded as interrupted; nothing is dispatched or retried.
   * Works in any window. 'live' means a Host that is alive or cannot be verified still runs it,
   * so nothing is marked; 'none' leaves the stop to the ordinary paths.
   */
  private async settleDeadHostExecution(
    conversationId: string,
    turnId: string
  ): Promise<'interrupted' | 'live' | 'none' | 'retry'> {
    const phaseD = this.application.phaseDRecovery;
    const hostBootId = this.application.database.hostBootId;
    try {
      const preview = await phaseD.deadHostEffectsForTurn(turnId, hostBootId);
      if (preview.state === 'live') return 'live';
      if (preview.state !== 'dead') return 'none';
      return await this.conversationOwners.run(conversationId, async () => {
        const facts = await this.application.turns.recoveryFacts(turnId);
        if (facts.turnStatus !== 'active' || facts.judgment !== 'resume') return 'none';
        if (!await this.findPendingTermination(turnId)) return 'none';
        const fence = await this.claimControlLease(conversationId, turnId);
        if (!fence) return 'live';
        let unsettled: 'live' | 'none' | 'retry' = 'retry';
        return await this.settleUnderClaimedLease(fence, async () => {
          // Re-read under the lease: another stop may have closed some of the work meanwhile.
          const current = await phaseD.deadHostEffectsForTurn(turnId, hostBootId);
          if (current.state === 'live' || current.state === 'unsupported') {
            unsettled = current.state === 'live' ? 'live' : 'none';
            return false;
          }
          if (current.state === 'dead') {
            await phaseD.abandonDeadHostEffects({
              sourceKey: `user-stop-dead-host:${turnId}`,
              effectIntentIds: current.effectIntentIds,
              reason: DEAD_HOST_STOP_REASON
            });
          } else {
            await phaseD.reconcileArrivedReceipts(current.receiptEffectIntentIds);
          }
          return this.application.agentLoop.terminateRequested(turnId, 'user-stop-after-window-exit');
        }) ? 'interrupted' : unsettled;
      });
    } catch (error) {
      if (isConversationRuntimeOwnerBusyError(error)) return 'live';
      this.onError(error, { operation: 'drive', conversationId, turnId });
      return 'retry';
    }
  }

  /**
   * Claims a Turn's lease for control-only settlement. The fence is the exact generation the claim
   * committed, so no read-back can fail between the claim and the hand-back below; if the claim
   * itself fails after committing, whatever this Host now holds is handed back before rethrowing.
   */
  private async claimControlLease(conversationId: string, turnId: string): Promise<ExecutionLeaseFence | null> {
    let claimed: Awaited<ReturnType<ReliableKernelApplication['turns']['claimRecoveryExecution']>>;
    try {
      claimed = await this.application.turns.claimRecoveryExecution({ turnId, ...this.lease(conversationId) });
    } catch (error) {
      await this.releaseHeldLease(conversationId, turnId);
      throw error;
    }
    if (!claimed) return null;
    return {
      id: claimed.executionLeaseId,
      conversationId: claimed.conversationId,
      turnId: claimed.turnId,
      ownerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId,
      generation: BigInt(claimed.leaseGeneration)
    };
  }

  private async releaseHeldLease(conversationId: string, turnId: string): Promise<void> {
    try {
      const fence = await this.application.turns.executionLeaseFence({
        turnId,
        leaseOwnerId: this.leaseOwnerId,
        hostBootId: this.application.database.hostBootId
      });
      if (fence) await this.application.turns.releaseExecutionLease(fence);
    } catch (error) {
      this.onError(error, { operation: 'watch-recovery', conversationId, turnId });
    }
  }

  /**
   * Control-only settlement under a lease this Host just claimed. Anything short of a terminal Turn,
   * a failure included, hands the lease back within the same owner hold, so a Host serving the
   * Conversation can take the Turn over while this one stays alive.
   */
  private async settleUnderClaimedLease(fence: ExecutionLeaseFence, settle: () => Promise<boolean>): Promise<boolean> {
    let settled = false;
    try {
      settled = await runWithExecutionLeaseFence(fence, settle);
      return settled;
    } finally {
      if (!settled) {
        await this.application.turns.releaseExecutionLease(fence).catch((error: unknown) => {
          this.onError(error, { operation: 'watch-recovery', conversationId: fence.conversationId, turnId: fence.turnId });
        });
      }
    }
  }

  public async waitForIdle(): Promise<void> {
    for (;;) {
      const tasks = [
        ...[...this.active.values()].map((slot) => slot.task),
        ...[...this.admissions.values()].map((slot) => slot.task),
        ...(this.disposed && this.externalWakeTask ? [this.externalWakeTask] : []),
        ...(this.disposed && this.unheldScanTask ? [this.unheldScanTask] : []),
        ...(this.disposed ? [...this.leaseHandBacks.values(), ...this.admissionRechecks] : [])
      ];
      if (tasks.length === 0) return;
      await Promise.allSettled(tasks);
    }
  }

  /**
   * Called when another window committed. An active Turn this window serves that no live Host holds,
   * or ordinary input left queued after its predecessor ended, is recovered here at most once per
   * UNHELD_TURN_RECOVERY_INTERVAL_MS. This is how an answer recorded in a window that does not serve
   * the Conversation reaches a serving window that was already open.
   */
  public recoverUnheldTurns(): void {
    if (this.disposed) return;
    this.unheldScanRequested = true;
    if (this.unheldScanTimer || this.unheldScanTask) return;
    const delay = Math.max(0, this.unheldScanAt + UNHELD_TURN_SCAN_INTERVAL_MS - Date.now());
    this.unheldScanTimer = setTimeout(() => {
      this.unheldScanTimer = undefined;
      this.unheldScanAt = Date.now();
      this.unheldScanRequested = false;
      const task = this.scanUnheldTurns().catch((error: unknown) => {
        this.unheldScanRequested = true;
        this.onError(error, { operation: 'watch-recovery', conversationId: 'unknown' });
      }).finally(() => {
        if (this.unheldScanTask === task) this.unheldScanTask = undefined;
        if (this.unheldScanRequested) this.recoverUnheldTurns();
      });
      this.unheldScanTask = task;
    }, delay);
    this.unheldScanTimer.unref();
  }

  private async scanUnheldTurns(): Promise<void> {
    const childTurnIds = new Set((await listAllDomainRows(this.application.database, 'ChildExecutionActiveTurnLink'))
      .map((link) => requireId(link.turn_id, 'ChildExecutionActiveTurnLink.turn_id')));
    const now = Date.now();
    for (const [conversationId, at] of this.unheldRecoveredAt) {
      if (now - at >= UNHELD_TURN_RECOVERY_INTERVAL_MS) this.unheldRecoveredAt.delete(conversationId);
    }
    let nextExpiry: number | undefined;
    const activeTurns = await listAllDomainRows(this.application.database, 'Turn', { status: 'active' });
    const activeConversationIds = new Set(activeTurns.map((turn) => requireId(turn.conversation_id, 'Turn.conversation_id')));
    for (const turn of activeTurns) {
      if (this.disposed) return;
      const turnId = requireId(turn.id, 'Turn.id');
      const conversationId = requireId(turn.conversation_id, 'Turn.conversation_id');
      const childTurn = childTurnIds.has(turnId);
      if ((childTurn && !this.takeoverIncludesChildExecutions) || this.active.has(turnId) || this.waitingOwned.has(turnId)) continue;
      if (this.deferredRecovery.has(turnId)) continue;
      const recoveredAt = this.unheldRecoveredAt.get(conversationId);
      if (!childTurn && recoveredAt !== undefined) {
        const retryAt = recoveredAt + UNHELD_TURN_RECOVERY_INTERVAL_MS;
        nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
        continue;
      }
      const leases = await listAllDomainRows(this.application.database, 'ExecutionLease', { turn_id: turnId });
      let childEligibility: ConversationRuntimeExecutionEligibility | undefined;
      if (childTurn) {
        // This is discovery, not a second child executor. In particular, a local parked child
        // keeps its exact scheduler/failure budget even when its waiting lease has expired.
        if (leases.length === 1 && leases[0].host_boot_id === this.application.database.hostBootId) {
          this.unheldRecoveredAt.delete(conversationId);
          continue;
        }
        if (this.application.conversationDeletion.isStopping(conversationId)) {
          const retryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
          nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
          continue;
        }
        childEligibility = await this.conversationOwners.executionEligibility(conversationId);
        if (childEligibility !== 'eligible') {
          if (childEligibility === 'unknown') {
            const retryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
            nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
          }
          continue;
        }
      }
      if (leases.length === 1) {
        // Only the holder of an expired lease gets the (cached) process-identity comparison. An
        // unexpired lease gets the cheap checks only (its liveness record, whether its process still
        // exists), which already recognize a Host that closed or exited; one whose PID another
        // process took over is compared once the lease expires, when the scan looks again by itself
        // (an exited Host commits nothing more that would start another scan).
        const expiresAt = Date.parse(String(leases[0].expires_at));
        if (!Number.isFinite(expiresAt)) continue;
        const expired = expiresAt <= Date.now();
        if (await this.application.database.isHostAliveCached(
          requireId(leases[0].host_boot_id, 'ExecutionLease.host_boot_id'),
          { compareIdentity: expired }
        )) {
          const ordinaryActionAt = !childTurn
            && leases[0].host_boot_id !== this.application.database.hostBootId
            && await this.conversationOwners.executionEligibility(conversationId) !== 'ineligible'
            ? await this.nextUnheldTurnActionAt(turnId) : undefined;
          if (childTurn || ordinaryActionAt !== undefined) {
            // A quiesced peer can leave without another SQLite commit, even after expiry.
            // Future child waits need one deadline wake; runnable work uses bounded liveness
            // checks. Every rescan re-reads authority and facts before claiming a dead owner.
            const observedAt = Date.now();
            const retryAt = ordinaryActionAt !== undefined && ordinaryActionAt > observedAt
              ? (expired ? ordinaryActionAt : Math.min(expiresAt, ordinaryActionAt))
              : (expired ? observedAt + UNHELD_TURN_RECOVERY_INTERVAL_MS
                : Math.min(expiresAt, observedAt + UNHELD_TURN_RECOVERY_INTERVAL_MS));
            nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
          } else if (!expired) nextExpiry = Math.min(nextExpiry ?? expiresAt, expiresAt);
          continue;
        }
      }
      if (childTurn && recoveredAt !== undefined) {
        const retryAt = recoveredAt + UNHELD_TURN_RECOVERY_INTERVAL_MS;
        nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
        continue;
      }
      const eligibility = childEligibility ?? await this.conversationOwners.executionEligibility(conversationId);
      if (eligibility !== 'eligible') {
        if (eligibility === 'unknown') {
          const actionAt = await this.nextUnheldTurnActionAt(turnId);
          if (actionAt !== undefined) {
            const retryAt = Math.max(actionAt, Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS);
            nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
          }
        }
        continue;
      }
      if (this.disposed) return;
      this.unheldRecoveredAt.set(conversationId, Date.now());
      try {
        // The same per-Conversation recovery as a view takeover: work the exited window left
        // dispatched is checked first (Phase D), then the child scheduler, then this runner.
        await this.conversationTakeover(conversationId);
      } catch (error) {
        const retryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
        nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
        if (!isConversationRuntimeOwnerBusyError(error)) {
          this.onError(error, { operation: 'watch-recovery', conversationId, turnId });
        }
      }
    }
    // A peer may close after committing a terminal Turn but before admitting its durable queue.
    // There is then no active Turn/lease for the scan above to discover. Read only unadmitted
    // queued intents (the existing turn_id index excludes admitted history), never every chat.
    if (this.disposed) return;
    const queued = await listAllDomainRows(this.application.database, 'TurnIntent', { state: 'queued', turn_id: null });
    const observedConversationIds = new Set([...activeConversationIds, ...queued.map((intent) => String(intent.conversation_id))]);
    if (queued.length > 0 && !this.disposed) {
      const childIntentIds = new Set((await listAllDomainRows(this.application.database, 'ChildExecutionIntentLink', {
        state: 'pending'
      })).map((link) => String(link.turn_intent_id)));
      const childQueuedConversationIds = new Set(queued
        .filter((intent) => childIntentIds.has(String(intent.id)))
        .map((intent) => requireId(intent.conversation_id, 'TurnIntent.conversation_id')));
      const queuedConversationIds = new Set(queued
        .filter((intent) => this.takeoverIncludesChildExecutions || !childIntentIds.has(String(intent.id)))
        .map((intent) => requireId(intent.conversation_id, 'TurnIntent.conversation_id')));
      for (const conversationId of queuedConversationIds) {
        if (this.disposed) return;
        if (activeConversationIds.has(conversationId) || this.admissions.has(conversationId)
          || this.admissionRetries.get(conversationId)?.timer
          || (this.localAdmissionRecoveryFailures.get(conversationId) ?? 0) > LOCAL_EXECUTION_MAX_RETRIES) continue;
        const recoveredAt = this.unheldRecoveredAt.get(conversationId);
        if (recoveredAt !== undefined) {
          const retryAt = recoveredAt + UNHELD_TURN_RECOVERY_INTERVAL_MS;
          nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
          continue;
        }
        if (childQueuedConversationIds.has(conversationId)) {
          if (this.application.conversationDeletion.isStopping(conversationId)) {
            const retryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
            nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
            continue;
          }
          const eligibility = await this.conversationOwners.executionEligibility(conversationId);
          if (eligibility !== 'eligible') {
            if (eligibility === 'unknown') {
              const retryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
              nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
            }
            continue;
          }
          if (this.disposed) return;
          this.unheldRecoveredAt.set(conversationId, Date.now());
          try {
            // Child queues are never admitted by this runner. The product's scoped takeover
            // performs normal recovery and delegates to the exclusive child scheduler.
            await this.conversationTakeover(conversationId);
          } catch (error) {
            const retryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
            nextExpiry = Math.min(nextExpiry ?? retryAt, retryAt);
            if (!isConversationRuntimeOwnerBusyError(error)) {
              this.onError(error, { operation: 'watch-recovery', conversationId });
            }
          }
          continue;
        }
        this.unheldRecoveredAt.set(conversationId, Date.now());
        // Reuse normal admission: ownership, frozen environment, deletion, held guidance and the
        // atomic Turn/lease gate are rechecked there. Busy/unknown owners retain bounded retries.
        this.scheduleAdmission(conversationId);
      }
    }
    for (const conversationId of this.unheldRecoveredAt.keys()) {
      if (!observedConversationIds.has(conversationId)) this.unheldRecoveredAt.delete(conversationId);
    }
    if (nextExpiry !== undefined) this.scheduleUnheldRescanAt(nextExpiry);
    else if (this.unheldExpiryTimer) {
      clearTimeout(this.unheldExpiryTimer);
      this.unheldExpiryTimer = undefined;
      this.unheldExpiryAt = undefined;
    }
  }

  /** Human waits are event-driven; foreground child waits also have a durable deadline wake. */
  private async nextUnheldTurnActionAt(turnId: string): Promise<number | undefined> {
    const pending = await listAllDomainRows(this.application.database, 'ToolCall', { turn_id: turnId, status: 'pending' });
    if (pending.length > 0) return Date.now();
    const waiting = (await Promise.all(['executing', 'waiting_answer', 'waiting_approval'].map((status) =>
      listAllDomainRows(this.application.database, 'ToolCall', { turn_id: turnId, status })
    ))).flat();
    if (waiting.length === 0 || await this.findPendingTermination(turnId)) return Date.now();
    let nextDeadline: number | undefined;
    for (const call of waiting) {
      const childCall = ['run_agent', 'read_agent_answer'].includes(String(call.tool_name));
      if (call.status === 'executing' && !childCall) return Date.now();
      const toolCallId = requireId(call.id, 'ToolCall.id');
      const [toolFacts, links] = await Promise.all([
        this.application.database.snapshot([
          DOMAIN_REPOSITORIES.domain('ToolOutcome').list({ where: { tool_call_id: toolCallId }, limit: 1 }),
          DOMAIN_REPOSITORIES.domain('FileChangeSet').list({ where: { tool_call_id: toolCallId }, limit: 1 }),
          DOMAIN_REPOSITORIES.domain('ToolExecution').list({ where: { tool_call_id: toolCallId }, limit: 1 })
        ]),
        listAllDomainRows(this.application.database, 'InteractionToolCallLink', { tool_call_id: toolCallId })
      ]);
      const [outcomes, changes, executions] = toolFacts.snapshot;
      if (!Array.isArray(outcomes) || !Array.isArray(changes) || !Array.isArray(executions)) {
        throw new TypeError('Waiting tool evidence lookup did not return rows.');
      }
      if (outcomes.length > 0) return Date.now();
      const deadline = executions[0]?.wait_deadline_at;
      let hasChildDeadline = false;
      if (childCall && executions[0]?.status === 'waiting_answer' && typeof deadline === 'string') {
        const deadlineAt = Date.parse(deadline);
        if (Number.isFinite(deadlineAt)) {
          hasChildDeadline = true;
          if (deadlineAt <= Date.now()) return Date.now();
          nextDeadline = Math.min(nextDeadline ?? deadlineAt, deadlineAt);
        }
      }
      if (call.status === 'executing' && !hasChildDeadline) return Date.now();
      if (changes.length > 0) {
        const decisions = await listAllDomainRows(this.application.database, 'FileChangeDecision', {
          change_set_id: requireId(changes[0].id, 'FileChangeSet.id')
        });
        if (decisions.length > 0) return Date.now();
      }
      for (const link of links) {
        const requestId = requireId(link.request_id, 'InteractionToolCallLink.request_id');
        const [request, responses] = (await this.application.database.snapshot([
          DOMAIN_REPOSITORIES.domain('InteractionRequest').get(requestId),
          DOMAIN_REPOSITORIES.domain('InteractionResponse').list({ where: { request_id: requestId }, limit: 1 })
        ])).snapshot;
        // Ask/plan responses are stable per call and can precede ToolOutcome finalization.
        // Ignore an older exec_approval response: a newer question may still be unanswered.
        if (request && !Array.isArray(request) && ['ask_user', 'plan_review'].includes(String(request.request_kind))
          && Array.isArray(responses) && responses.length > 0) return Date.now();
      }
    }
    return nextDeadline;
  }

  /** Runs the takeover scan again once the earliest lease it skipped as unexpired has expired. */
  private scheduleUnheldRescanAt(expiresAt: number): void {
    if (this.disposed || (this.unheldExpiryTimer && this.unheldExpiryAt !== undefined && this.unheldExpiryAt <= expiresAt)) {
      return;
    }
    if (this.unheldExpiryTimer) clearTimeout(this.unheldExpiryTimer);
    this.unheldExpiryAt = expiresAt;
    this.unheldExpiryTimer = setTimeout(() => {
      this.unheldExpiryTimer = undefined;
      this.unheldExpiryAt = undefined;
      this.recoverUnheldTurns();
    }, Math.max(0, expiresAt - Date.now()) + UNHELD_TURN_EXPIRY_MARGIN_MS);
    this.unheldExpiryTimer.unref();
  }

  /**
   * Installs how an eligible window takes over a Conversation whose active Turn no live Host holds
   * (VscodeReliableKernelProductRuntime: the same recovery as a view takeover). By default only
   * this runner's recovery runs.
   */
  public setConversationTakeover(
    takeover: (conversationId: string) => Promise<void>,
    options: { includeChildExecutions?: boolean } = {}
  ): void {
    this.conversationTakeover = takeover;
    // Only the product's full scoped recovery can discover children. Standalone ordinary
    // runners retain their root-only execution contract.
    this.takeoverIncludesChildExecutions = options.includeChildExecutions === true;
  }

  public dispose(): void {
    this.disposed = true;
    this.unheldScanRequested = false;
    this.unsubscribeCommit();
    this.releaseExternalVersionSubscription();
    if (this.externalWakeTimer) clearTimeout(this.externalWakeTimer);
    this.externalWakeTimer = undefined;
    if (this.unheldScanTimer) clearTimeout(this.unheldScanTimer);
    this.unheldScanTimer = undefined;
    if (this.unheldExpiryTimer) clearTimeout(this.unheldExpiryTimer);
    this.unheldExpiryTimer = undefined;
    for (const conversationId of [...this.admissionRetries.keys()]) this.clearAdmissionRetry(conversationId);
    this.waitingOwned.clear();
    this.deferredRecovery.clear();
    this.pendingLeaseHandBacks.clear();
    this.terminationRecoveryFailures.clear();
    this.localDriveRecoveryFailures.clear();
    this.localAdmissionRecoveryFailures.clear();
    this.interruptCancellationSignaled.clear();
    this.rebuildPreviews.clear();
  }

  private wake(result: TurnCommandResult): void {
    if (result.admitted && result.turnId && result.conversationId) {
      this.scheduleDrive(result.conversationId, result.turnId);
      return;
    }
    if (result.conversationId) this.scheduleAdmission(result.conversationId);
  }

  private scheduleDrive(conversationId: string, turnId: string): DriveSlot | undefined {
    if (this.disposed) return undefined;
    this.waitingOwned.delete(turnId);
    const existing = this.active.get(turnId);
    if (existing) {
      if (existing.terminal) return existing;
      existing.requestedGeneration += 1n;
      return existing;
    }
    const slot: DriveSlot = {
      conversationId,
      turnId,
      requestedGeneration: 1n,
      completedGeneration: 0n,
      terminal: false,
      task: Promise.resolve()
    };
    const task = this.runOwnedDriveSlot(slot)
      .catch(async (error) => {
        slot.error = error;
        // An exception consumed this scheduling edge. Retrying it below must obey backoff rather
        // than finishDriveSlot immediately recreating the failed slot in a tight loop.
        slot.completedGeneration = slot.requestedGeneration;
        let terminationPending = false;
        try {
          terminationPending = Boolean(await this.findPendingTermination(turnId));
        } catch (inspectionError) {
          this.onError(inspectionError, { operation: 'watch-recovery', conversationId, turnId });
        }
        if (terminationPending && !this.disposed) {
          this.deferFailedTerminationRecovery(slot, error);
        } else if (!this.disposed && isRetryableLocalExecutionError(error)) {
          const failures = (this.localDriveRecoveryFailures.get(turnId) ?? 0) + 1;
          this.localDriveRecoveryFailures.set(turnId, failures);
          if (failures <= LOCAL_EXECUTION_MAX_RETRIES) {
            this.deferredRecovery.set(turnId, { conversationId, turnId,
              nextAttemptAt: Date.now() + localExecutionRetryDelayMs(failures) });
            this.ensureExternalWakePolling();
          } else {
            this.deferredRecovery.delete(turnId);
            this.waitingOwned.delete(turnId);
          }
        }
        this.onError(error, { operation: 'drive', conversationId, turnId });
      })
      .finally(() => this.finishDriveSlot(slot));
    slot.task = task;
    this.active.set(turnId, slot);
    this.uncheckedCancellationTurns.add(turnId);
    this.ensureExternalWakePolling();
    return slot;
  }

  /**
   * Every asynchronous drive pins its Conversation runtime ownership for the entire slot
   * lifetime, so an idle ownership release can never race a scheduled drive. A Conversation
   * owned by a live peer Host is a quiet stand-down, not an error: the level-triggered deferred
   * candidate reclaims execution here once the peer releases ownership or shuts down.
   */
  private async runOwnedDriveSlot(slot: DriveSlot): Promise<void> {
    // Driving is execution: only a Host serving the Conversation claims it, and holding the owner
    // record is not enough. A scheduling nudge in another project's window (an answer or stop
    // recorded there) settles control-only facts and leaves the Turn to the Host serving it.
    const claim = await this.conversationOwners.tryClaimEligible(slot.conversationId);
    if (this.disposed) return;
    if (claim !== 'owned') {
      slot.terminal = true;
      slot.stoodDown = claim;
      slot.completedGeneration = slot.requestedGeneration;
      if (claim === 'busy') {
        this.deferExecutionRecovery(slot);
        return;
      }
      const settled = await this.settleWithoutExecution(slot.conversationId, slot.turnId);
      if (settled === 'busy') this.deferRecoveryCandidate(slot.conversationId, slot.turnId, 'busy');
      else if (settled === 'none' || settled === 'retry') {
        this.deferRecoveryCandidate(slot.conversationId, slot.turnId, claim);
      }
      await this.conversationOwners.releaseIfIdle(slot.conversationId);
      return;
    }
    try {
      await this.conversationOwners.run(slot.conversationId, () => this.disposed ? Promise.resolve() : this.runDriveSlot(slot));
    } catch (error) {
      if (isConversationRuntimeOwnerBusyError(error)) {
        slot.terminal = true;
        slot.completedGeneration = slot.requestedGeneration;
        this.deferExecutionRecovery(slot);
        return;
      }
      throw error;
    }
  }

  private async runDriveSlot(slot: DriveSlot): Promise<void> {
    for (;;) {
      if (this.disposed) return;
      // Driving/dispatching requires this Host to own the Conversation runtime. The enclosing
      // ownership pin makes this a cheap invariant assertion rather than an acquisition.
      await this.conversationOwners.assertOwned(slot.conversationId);
      const generation = slot.requestedGeneration;
      let fence: ExecutionLeaseFence | null = null;
      try {
        fence = await this.application.turns.executionLeaseFence({
          turnId: slot.turnId,
          leaseOwnerId: this.leaseOwnerId,
          hostBootId: this.application.database.hostBootId
        });
        if (!fence) {
          fence = await this.recoverMissingExecutionFence(slot);
          if (!fence) {
            // A resolver Host may observe the wake while another live Host still owns the Turn.
            // The deferred level-trigger keeps the fact alive through owner shutdown/expiry; it
            // never adopts the other Host's generation.
            slot.terminal = true;
            slot.completedGeneration = slot.requestedGeneration;
            return;
          }
        }
        this.deferredRecovery.delete(slot.turnId);
        const preflightRenewal = await this.renewExecutionLease(slot, fence, 'before_drive');
        if (!preflightRenewal.renewed) {
          // A waiting Turn can resume while its old lease still passes the fence read but has less
          // lifetime than the first interval tick. Never start Provider/tool work on that stale
          // authority: retain a level-triggered recovery fact and let the exact-row claim advance
          // generation before re-drive.
          this.deferExecutionRecovery(slot);
          slot.error = new ExecutionHandoffError(
            `ExecutionLease preflight renewal lost for Turn ${slot.turnId}: ${preflightRenewal.reason}.`
          );
          slot.terminal = true;
          slot.completedGeneration = slot.requestedGeneration;
          return;
        }
        const renewal = this.startLeaseRenewal(slot, fence);
        let result: { terminalStatus: string; waitingToolCallId?: string; waitingContextHandleUpgrade?: true };
        try {
          result = await runWithExecutionLeaseFence(fence, async () => {
            const maintenance = await this.readManualCompressionDrive(slot);
            if (!maintenance) return this.application.agentLoop.drive(slot.turnId);
            if ((await readConversationContextHandleStateRow(this.application.database, slot.conversationId)).state === 'pending') {
              if (await this.application.agentLoop.terminateRequested(slot.turnId, 'context-handle-upgrade-wait')) {
                return { terminalStatus: 'interrupted' };
              }
              return { terminalStatus: 'waiting', waitingContextHandleUpgrade: true as const };
            }
            const driven = await this.driveManualCompression(slot, maintenance);
            if (driven.compression) slot.maintenanceResult = driven.compression;
            return { terminalStatus: driven.terminalStatus,
              ...(driven.waitingContextHandleUpgrade ? { waitingContextHandleUpgrade: true as const } : {}) };
          });
        } finally {
          await renewal.stop();
        }
        slot.completedGeneration = generation;
        if (this.disposed) return;
        if (result.terminalStatus === 'waiting') {
          this.terminationRecoveryFailures.delete(slot.turnId);
          if (slot.requestedGeneration > generation) continue;
          if (!await this.ownsExecution(slot.turnId)) {
            // The Turn is still durably active, but this process no longer owns its generation.
            // Keep a level-triggered recovery candidate instead of silently abandoning it.
            this.deferredRecovery.set(slot.turnId, {
              conversationId: slot.conversationId,
              turnId: slot.turnId
            });
            this.ensureExternalWakePolling();
            slot.terminal = true;
            slot.completedGeneration = slot.requestedGeneration;
            return;
          }
          slot.waitingContextHandleUpgrade = result.waitingContextHandleUpgrade;
          const observation = await this.observeWaitingWake(slot.turnId, result.waitingToolCallId, result.waitingContextHandleUpgrade);
          if (observation.ready) {
            // The answer/interrupt raced the Agent loop's final waiting read. Re-drive immediately;
            // the Turn-scoped observation below proves this is a target-Turn fact, not global noise.
            slot.requestedGeneration += 1n;
            continue;
          }
          slot.waitingExternalDataVersion = observation.externalDataVersion;
          slot.waitingWakeFingerprint = observation.fingerprint;
          slot.waitingChildDeadlineAt = observation.childDeadlineAt;
          return;
        }
        // Terminal commits release ExecutionLease. Queue admission is a separate level-triggered
        // slot so a queued command racing this release cannot be lost between a one-shot scan and
        // an old Promise.finally callback.
        slot.terminal = true;
        slot.completedGeneration = slot.requestedGeneration;
        this.terminationRecoveryFailures.delete(slot.turnId);
        this.localDriveRecoveryFailures.delete(slot.turnId);
        this.scheduleAdmission(slot.conversationId);
        return;
      } catch (error) {
        slot.completedGeneration = generation;
        if (error instanceof ExecutionEligibilityLostError && fence) {
          // The folder or work environment left this window mid-Turn: the loop stopped between
          // rounds; hand the lease back so the Host serving the Conversation continues the Turn,
          // once the async native calls this Host still runs for it have recorded their results.
          await this.application.agentLoop.quiesceNativeCalls(slot.turnId);
          await this.application.turns.releaseExecutionLease(fence).catch((releaseError: unknown) => {
            this.onError(releaseError, { operation: 'drive', conversationId: slot.conversationId, turnId: slot.turnId });
          });
          slot.error = error;
          slot.terminal = true;
          if (!this.disposed) this.deferRecoveryCandidate(slot.conversationId, slot.turnId, 'ineligible');
          return;
        }
        if (isExecutionHandoffError(error)) {
          // A local handoff is not a durable terminal fact. Unless this Host itself is shutting
          // down, preserve a level-triggered recovery candidate so an expired/replaced generation
          // cannot orphan an active Turn and streaming ModelRequest until the next user command.
          if (!this.disposed) this.deferExecutionRecovery(slot);
          slot.error = error;
          slot.terminal = true;
          return;
        }
        throw error;
      }
    }
  }

  /**
   * Classifies a no-message maintenance Turn from its immutable TurnIntentRevision payload. Once
   * a compression ModelRequest exists, its immutable recipe becomes the replay authority for the
   * exact source root/count. This deliberately runs before AgentLoop selection on every wake.
   */
  private async readManualCompressionDrive(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>
  ): Promise<FrozenManualCompressionDrive | null> {
    const descriptor = await this.readRuntimeMaintenanceDescriptor(slot);
    if (!descriptor) return null;

    const authorities = await listAllDomainRows(this.application.database, 'AuthoritySnapshot', {
      turn_id: slot.turnId
    });
    if (authorities.length !== 1) {
      throw new Error(`Manual compression Turn ${slot.turnId} lacks one frozen AuthoritySnapshot.`);
    }
    const authoritySnapshotId = requireId(authorities[0].id, 'Manual compression AuthoritySnapshot.id');
    const requests = (await listAllDomainRows(this.application.database, 'ModelRequest', {
      turn_id: slot.turnId
    })).sort((left, right) => compareBigInt(left.request_seq, right.request_seq));
    if (requests.length > 6) throw new Error('Manual compression exceeded its bounded method chain.');
    if (requests.length > 0) {
      let headRootId: string | undefined;
      const settingsSnapshotContentObjectId = requireId(
        requests[0].settings_snapshot_object_id, 'Manual compression frozen request settings'
      );
      for (const [index, request] of requests.entries()) {
        if (request.authority_snapshot_id !== authoritySnapshotId
          || request.settings_snapshot_object_id !== settingsSnapshotContentObjectId) {
          throw new Error('Manual compression methods do not share the same frozen authority/settings.');
        }
        if (index < requests.length - 1 && request.status !== 'terminal') {
          throw new Error('Manual compression started a fallback before its predecessor terminated.');
        }
        const recipe = await this.readJsonContentObject(
          requireId(request.recipe_object_id, 'Manual compression ModelRequest.recipe_object_id'),
          `Manual compression ModelRequest ${String(request.id)} recipe`
        );
        if (!recipe || recipe.kind !== 'reliable-context-compression'
          || recipe.trigger !== 'manual' || recipe.requestKind !== 'context_compression_manual') {
          throw new Error(`Maintenance Turn ${slot.turnId} contains a non-manual-compression ModelRequest.`);
        }
        if (recipe.sourceReplay !== descriptor.sourceReplay) {
          throw new Error('Manual compression replay changed its immutable source replay selection.');
        }
        const sourceRootId = requireId(recipe.sourceRootId, 'Manual compression source root');
        const sourceCount = requireSafePositiveInteger(recipe.sourceSegmentCount, 'Manual compression prefix');
        if ((headRootId && headRootId !== sourceRootId) || sourceCount > descriptor.compressSegmentCount) {
          throw new Error('Manual compression fallback changed its frozen source or widened the selected prefix.');
        }
        if (descriptor.sourceReplay && (sourceCount !== descriptor.compressSegmentCount
          || descriptor.version !== 2 || descriptor.target.kind !== 'current_head'
          || sourceRootId !== descriptor.target.expectedRootId)) {
          throw new Error('Immutable source rebuild replay changed its complete frozen context.');
        }
        headRootId = sourceRootId;
      }
      return {
        descriptor, authoritySnapshotId, settingsSnapshotContentObjectId,
        headRootId: requireId(headRootId, 'Manual compression source root'),
        compressSegmentCount: descriptor.compressSegmentCount
      };
    }

    // Before the first ModelRequest, the Conversation lease makes the current head immutable to
    // other Turns. The descriptor freezes the requested count; coordinator creation then freezes
    // the exact root and boundary into its recipe atomically with the request.
    const heads = await listAllDomainRows(this.application.database, 'ConversationContextHeadLink', {
      conversation_id: slot.conversationId
    });
    if (heads.length !== 1) {
      throw new Error(`Manual compression Turn ${slot.turnId} lacks one current Context head.`);
    }
    if (descriptor.sourceReplay && (descriptor.version !== 2 || descriptor.target.kind !== 'current_head'
      || heads[0].root_id !== descriptor.target.expectedRootId)) {
      throw new Error('Immutable source rebuild lost its frozen current Context head.');
    }
    return {
      descriptor,
      authoritySnapshotId,
      headRootId: requireId(heads[0].root_id, 'Manual compression Context head.root_id'),
      compressSegmentCount: descriptor.compressSegmentCount
    };
  }

  private async readRuntimeMaintenanceDescriptor(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>
  ): Promise<ManualCompressionMaintenance | null> {
    const intents = await listAllDomainRows(this.application.database, 'TurnIntent', {
      turn_id: slot.turnId
    });
    if (intents.length === 0) return null;
    const intent = intents[0];
    if (intent.conversation_id !== slot.conversationId) {
      throw new Error(`TurnIntent for ${slot.turnId} belongs to another Conversation.`);
    }
    const revisions = (await listAllDomainRows(this.application.database, 'TurnIntentRevision', {
      intent_id: requireId(intent.id, 'Manual maintenance TurnIntent.id')
    })).sort((left, right) => compareBigInt(right.revision_seq, left.revision_seq));
    if (revisions.length === 0) throw new Error(`TurnIntent for ${slot.turnId} has no revision.`);
    const intentPayload = await this.readJsonContentObject(
      requireId(revisions[0].content_object_id, 'TurnIntentRevision.content_object_id'),
      `TurnIntent ${String(intent.id)} payload`,
      'application/vnd.limcode.turn-intent+json'
    );
    // Input intents store the user content directly and therefore are intentionally not JSON
    // maintenance envelopes. Retry/continuation envelopes use the MIME type above.
    if (!intentPayload) return null;
    const runtimeMaintenance = intentPayload.runtimeMaintenance;
    if (runtimeMaintenance === undefined) return null;
    return parseManualCompressionMaintenance(runtimeMaintenance);
  }

  private async findManualCompressionTurn(
    commandSourceKey: string,
    conversationId: string
  ): Promise<string | null> {
    const intents = await listAllDomainRows(this.application.database, 'TurnIntent', {
      conversation_id: conversationId
    });
    for (const intent of intents) {
      if (typeof intent.turn_id !== 'string' || intent.turn_id.length === 0) continue;
      const descriptor = await this.readRuntimeMaintenanceDescriptor({
        conversationId,
        turnId: intent.turn_id
      });
      if (descriptor?.commandSourceKey === commandSourceKey) return intent.turn_id;
    }
    return null;
  }

  private async driveManualCompression(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>,
    frozen: FrozenManualCompressionDrive
  ): Promise<ReliableManualCompressionDriveResult> {
    for (let retryNumber = 0; ; retryNumber += 1) {
      try {
        return await this.driveManualCompressionOnce(slot, frozen, retryNumber < LOCAL_EXECUTION_MAX_RETRIES);
      } catch (error) {
        if ((error as { code?: string }).code === 'MODEL_CONTEXT_HANDLE_FRONTIER_CHANGED') {
          retryNumber -= 1;
          await new Promise<void>(resolve => setImmediate(resolve));
          continue;
        }
        if (!isRetryableLocalExecutionError(error)) throw error;
        if (retryNumber >= LOCAL_EXECUTION_MAX_RETRIES) throw new LocalExecutionRecoveryExhaustedError(error);
        await waitForLocalExecutionRetry(retryNumber + 1, async () => {
          if (this.disposed) throw new ExecutionHandoffError('Runtime stopped during local compression recovery.');
          try { return await this.hasPendingTermination(slot.turnId); }
          catch (stopError) {
            if (!isRetryableLocalExecutionError(stopError)) throw stopError;
            return false;
          }
        });
      }
    }
  }

  private async driveManualCompressionOnce(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>,
    frozen: FrozenManualCompressionDrive,
    allowLocalRetry: boolean
  ): Promise<{
    terminalStatus: 'completed' | 'interrupted' | 'waiting';
    waitingContextHandleUpgrade?: true;
    compression?: CoordinateCompressionResult;
  }> {
    try {
      if (await this.hasPendingTermination(slot.turnId)) {
        await this.settleManualCompressionInterrupted(slot, 'manual_context_compression_interrupted_before_dispatch');
        return { terminalStatus: 'interrupted' };
      }
      const compression = await this.application.compressionCoordinator.coordinate({
        turnId: slot.turnId,
        authoritySnapshotId: frozen.authoritySnapshotId,
        ...(frozen.settingsSnapshotContentObjectId ? { settingsSnapshotContentObjectId: frozen.settingsSnapshotContentObjectId } : {}),
        headRootId: frozen.headRootId,
        trigger: 'manual',
        compressSegmentCount: frozen.compressSegmentCount,
        ...(frozen.descriptor.sourceReplay ? { sourceReplay: frozen.descriptor.sourceReplay } : {}),
        title: frozen.descriptor.sourceReplay ? '从原始记录重建摘要' : '手动上下文压缩'
      });
      if (await this.hasPendingTermination(slot.turnId)) {
        await this.settleManualCompressionInterrupted(slot, 'manual_context_compression_interrupted_after_provider');
        return { terminalStatus: 'interrupted', compression };
      }
      if (compression.status === 'error') {
        throw new Error(
          `${compression.code}: ${compression.message} `
          + `(${compression.estimatedTokens}/${compression.limitTokens} tokens)`
        );
      }
      await this.application.turns.terminal({
        source: { kind: 'internal', key: `manual-compression-maintenance:${slot.turnId}:terminal` },
        turnId: slot.turnId,
        terminalStatus: 'completed',
        reason: compression.status === 'compressed'
          ? 'manual_context_compression_completed'
          : `manual_context_compression_${compression.reason}`
      });
      return { terminalStatus: 'completed', compression };
    } catch (error) {
      if (isExecutionHandoffError(error)) throw error;
      if (allowLocalRetry && isRetryableLocalExecutionError(error)) throw error;
      if (await this.hasPendingTermination(slot.turnId)) {
        await this.settleManualCompressionInterrupted(slot, 'manual_context_compression_interrupted');
        return { terminalStatus: 'interrupted' };
      }
      if ((error as { code?: string }).code === 'MODEL_CONTEXT_HANDLE_UPGRADE_PENDING') {
        return { terminalStatus: 'waiting', waitingContextHandleUpgrade: true };
      }
      if ((error as { code?: string }).code === 'MODEL_CONTEXT_HANDLE_FRONTIER_CHANGED') throw error;
      try {
        await this.application.turns.terminal({
          source: { kind: 'internal', key: `manual-compression-maintenance:${slot.turnId}:failed` },
          turnId: slot.turnId,
          terminalStatus: 'failed',
          reason: error instanceof Error ? error.message : String(error)
        });
      } catch {
        // An interrupt may win between the read above and the failed terminal transaction. Its
        // durable PendingTurnInput takes precedence and must not leave the maintenance Turn active.
        if (await this.hasPendingTermination(slot.turnId)) {
          await this.settleManualCompressionInterrupted(slot, 'manual_context_compression_interrupted');
          return { terminalStatus: 'interrupted' };
        }
      }
      throw error;
    }
  }

  private async settleManualCompressionInterrupted(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>,
    reason: string
  ): Promise<void> {
    // Startup recovery can encounter an interrupt committed against a streaming request whose
    // original Host is already gone. Persistently cancel every non-terminal request before the
    // Turn terminal assertion; process-local AbortControllers alone are insufficient there.
    await this.cancelLocalExecution(slot.conversationId, slot.turnId, reason);
    await this.application.turns.terminal({
      source: { kind: 'internal', key: `manual-compression-maintenance:${slot.turnId}:interrupted` },
      turnId: slot.turnId,
      terminalStatus: 'interrupted',
      reason
    });
  }

  private async hasPendingTermination(turnId: string): Promise<boolean> {
    return (await this.findPendingTermination(turnId)) !== undefined;
  }

  private async findPendingTermination(turnId: string) {
    const pending = await listAllDomainRows(this.application.database, 'PendingTurnInput', {
      turn_id: turnId,
      state: 'pending'
    });
    return pending.find((input) => TERMINATION_INPUT_KINDS.has(String(input.input_kind)));
  }

  private async readJsonContentObject(
    contentObjectId: string,
    label: string,
    expectedContentType?: string
  ): Promise<Record<string, unknown> | null> {
    const rows = await listAllDomainRows(this.application.database, 'ContentObject', { id: contentObjectId });
    if (rows.length !== 1) throw new Error(`${label} ContentObject does not exist.`);
    if (expectedContentType && rows[0].content_type !== expectedContentType) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse((await this.application.contentStore.read(
        asContentObjectMetadata(rows[0], label)
      )).toString('utf8')) as unknown;
    } catch (error) {
      throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError(`${label} must be a JSON object.`);
    }
    return parsed as Record<string, unknown>;
  }

  private finishDriveSlot(slot: DriveSlot): void {
    if (this.active.get(slot.turnId) !== slot) return;
    this.active.delete(slot.turnId);
    this.uncheckedCancellationTurns.delete(slot.turnId);
    this.interruptCancellationSignaled.delete(slot.turnId);
    if (!this.disposed && slot.requestedGeneration > slot.completedGeneration) {
      this.scheduleDrive(slot.conversationId, slot.turnId);
      return;
    }
    if (
      !this.disposed
      && !slot.terminal
      && slot.waitingExternalDataVersion !== undefined
      && slot.waitingWakeFingerprint !== undefined
    ) {
      this.waitingOwned.set(slot.turnId, {
        conversationId: slot.conversationId,
        turnId: slot.turnId,
        externalDataVersion: slot.waitingExternalDataVersion,
        wakeFingerprint: slot.waitingWakeFingerprint,
        waitingContextHandleUpgrade: slot.waitingContextHandleUpgrade,
        childDeadlineAt: slot.waitingChildDeadlineAt
      });
    }
    this.ensureExternalWakePolling();
  }

  private releaseExternalVersionSubscription(): void {
    if (!this.unsubscribeExternalVersion) return;
    const unsubscribe = this.unsubscribeExternalVersion;
    this.unsubscribeExternalVersion = undefined;
    unsubscribe();
  }

  private ensureExternalWakePolling(): void {
    const hasActiveOrWaiting = this.active.size > 0 || this.waitingOwned.size > 0;
    const hasDeferredWork = this.deferredRecovery.size > 0 || this.pendingLeaseHandBacks.size > 0;
    if (this.disposed || (!hasActiveOrWaiting && !hasDeferredWork)) {
      this.releaseExternalVersionSubscription();
      if (this.externalWakeTimer) clearTimeout(this.externalWakeTimer);
      this.externalWakeTimer = undefined;
      return;
    }
    if (hasActiveOrWaiting && typeof this.application.database.subscribeExternalDataVersion === 'function') {
      if (this.externalWakeTimer) {
        clearTimeout(this.externalWakeTimer);
        this.externalWakeTimer = undefined;
      }
      if (!this.unsubscribeExternalVersion) {
        this.unsubscribeExternalVersion = this.application.database.subscribeExternalDataVersion(
          (version) => {
            this.onObservedExternalDataVersion(version);
          },
          {
            pollIntervalMs: EXTERNAL_WAKE_POLL_MS,
            idle: false,
            onError: (error) => {
              if (this.disposed) return;
              const waiting = this.waitingOwned.values().next().value as WaitingOwnedTurn | undefined;
              const deferred = this.deferredRecovery.values().next().value as DeferredRecoveryTurn | undefined;
              const first = waiting ?? deferred;
              this.onError(error, {
                operation: waiting ? 'watch-external' : 'watch-recovery',
                conversationId: first?.conversationId ?? 'unknown',
                ...(first ? { turnId: first.turnId } : {})
              });
            }
          }
        );
      } else {
        this.unsubscribeExternalVersion.setIdle?.(false);
      }
      return;
    }
    this.releaseExternalVersionSubscription();
    if (this.externalWakeTimer) return;
    this.externalWakeTimer = setTimeout(() => {
      this.externalWakeTimer = undefined;
      this.triggerExternalWakePoll(undefined);
    }, EXTERNAL_WAKE_POLL_MS);
    this.externalWakeTimer.unref();
  }

  private onObservedExternalDataVersion(version: string): void {
    if (this.disposed) return;
    this.observedExternalDataVersion = version;
    if (!this.externalWakeNeedsPollForVersion(version)) return;
    this.triggerExternalWakePoll(version);
  }

  private externalWakeNeedsPollForVersion(version: string): boolean {
    if (this.deferredRecovery.size > 0 || this.pendingLeaseHandBacks.size > 0) return true;
    if (this.active.size > 0) {
      if (
        this.localCancellationCheckNeeded
        || this.uncheckedCancellationTurns.size > 0
        || version !== this.cancellationCheckExternalDataVersion
      ) return true;
    }
    if (this.waitingOwned.size > 0) {
      if (this.localWakeRequested) return true;
      const now = Date.now();
      for (const waiting of this.waitingOwned.values()) {
        if (waiting.externalDataVersion !== version) return true;
        if (
          this.takeoverIncludesChildExecutions
          && waiting.childDeadlineAt !== undefined
          && waiting.childDeadlineAt <= now
          && (waiting.childDeadlineRetryAt === undefined || waiting.childDeadlineRetryAt <= now)
        ) return true;
      }
    }
    return false;
  }

  private triggerExternalWakePoll(observedExternalVersion: string | undefined): void {
    if (this.disposed || this.externalWakePollInFlight) return;
    const task = this.pollExternalWakes(observedExternalVersion);
    this.externalWakeTask = task;
    void task.finally(() => {
      if (this.externalWakeTask === task) this.externalWakeTask = undefined;
    }).catch(() => undefined);
  }

  private async pollExternalWakes(observedExternalVersion?: string): Promise<void> {
    if (
      this.disposed
      || this.externalWakePollInFlight
      || (this.active.size === 0 && this.waitingOwned.size === 0 && this.deferredRecovery.size === 0
        && this.pendingLeaseHandBacks.size === 0)
    ) return;
    this.externalWakePollInFlight = true;
    let consumedLocalWake = false;
    try {
      const ownership = new Map<string, ConversationRuntimeEligibleClaimResult>();
      const externalVersion = (this.active.size > 0 || this.waitingOwned.size > 0)
        ? (observedExternalVersion ?? await this.application.database.externalDataVersion())
        : undefined;
      if (this.disposed) return;
      if (this.active.size > 0) {
        const shouldCheckCancellations = this.localCancellationCheckNeeded
          || this.uncheckedCancellationTurns.size > 0
          || externalVersion !== this.cancellationCheckExternalDataVersion;
        if (shouldCheckCancellations) {
          this.localCancellationCheckNeeded = false;
          this.uncheckedCancellationTurns.clear();
          try {
            await this.cancelDurablyInterruptedLocalTurns();
            this.cancellationCheckExternalDataVersion = externalVersion;
          } catch (error) {
            this.localCancellationCheckNeeded = true;
            throw error;
          }
        }
      }
      for (const [turnId, conversationId] of [...this.pendingLeaseHandBacks]) {
        // A hand-back another window's hold deferred: retried while this Host still holds the lease
        // (checked before any claim) and does not serve the Conversation.
        if (await this.conversationOwners.executionEligibility(conversationId) !== 'ineligible') {
          this.pendingLeaseHandBacks.delete(turnId);
          continue;
        }
        await this.releaseWaitingTurn(conversationId, turnId);
      }
      if (this.waitingOwned.size > 0) {
        const localWake = this.localWakeRequested;
        consumedLocalWake = localWake;
        this.localWakeRequested = false;
        const version = externalVersion ?? await this.application.database.externalDataVersion();
        if (this.disposed) return;
        for (const waiting of [...this.waitingOwned.values()]) {
          if (this.disposed) return;
          const deadlineWake = this.takeoverIncludesChildExecutions
            && waiting.childDeadlineAt !== undefined && waiting.childDeadlineAt <= Date.now()
            && (waiting.childDeadlineRetryAt === undefined || waiting.childDeadlineRetryAt <= Date.now());
          if (!localWake && waiting.externalDataVersion === version && !deadlineWake) continue;
          // SQLite data_version is database-global: check first that this Turn's own facts changed,
          // so another window's unrelated commits never probe this window's eligibility.
          const observation = await this.observeWaitingWake(waiting.turnId, undefined, waiting.waitingContextHandleUpgrade);
          if (this.disposed) return;
          if (this.waitingOwned.get(waiting.turnId) !== waiting) continue;
          waiting.childDeadlineAt = observation.childDeadlineAt;
          const deadlineDue = deadlineWake && observation.childDeadlineAt !== undefined
            && observation.childDeadlineAt <= Date.now();
          if (observation.fingerprint === waiting.wakeFingerprint) {
            waiting.externalDataVersion = observation.externalDataVersion;
            if (!deadlineDue) continue;
          }
          const claim = await this.tryOwnConversation(waiting.conversationId, ownership);
          if (claim === 'busy') {
            // A peer owns this Conversation now. Keep the changed fact as a deferred candidate:
            // it still cannot execute here until ownership becomes available, but a peer release
            // must not discard the only wake for this waiting Turn.
            this.deferRecoveryCandidate(waiting.conversationId, waiting.turnId, 'busy');
            continue;
          }
          if (claim !== 'owned') {
            // This Host no longer serves the Conversation (or cannot tell): keep a candidate so a
            // stop is still settled here and the Turn resumes once eligibility returns.
            this.deferRecoveryCandidate(waiting.conversationId, waiting.turnId, claim);
            if (claim === 'ineligible') await this.releaseWaitingTurn(waiting.conversationId, waiting.turnId);
            await this.conversationOwners.releaseIfIdle(waiting.conversationId);
            continue;
          }
          if (this.disposed) return;
          if (this.waitingOwned.get(waiting.turnId) !== waiting) continue;
          if (deadlineDue) {
            // Re-entry only observes a durable child wait. Its existing Phase F recovery owns
            // timeout settlement; retain this exact wake if that scoped recovery cannot finish.
            waiting.childDeadlineRetryAt = Date.now() + UNHELD_TURN_RECOVERY_INTERVAL_MS;
            await this.conversationTakeover(waiting.conversationId);
            continue;
          }
          this.waitingOwned.delete(waiting.turnId);
          this.scheduleDrive(waiting.conversationId, waiting.turnId);
        }
      }
      consumedLocalWake = false;
      for (const deferred of [...this.deferredRecovery.values()]) {
        if (this.disposed) return;
        // Handoff marks the old slot terminal before its ownership/native cleanup finishes.
        // Keep this wake until that slot leaves: it cannot accept a replacement drive yet.
        if (this.active.has(deferred.turnId)) continue;
        if (deferred.nextAttemptAt !== undefined && Date.now() < deferred.nextAttemptAt) continue;
        const facts = await this.recoveryFactsUnlessDeleted(deferred.turnId);
        if (this.disposed) return;
        if (this.retainRecoveryForActiveSlot(deferred.turnId)
          || this.deferredRecovery.get(deferred.turnId) !== deferred) continue;
        if (!facts || facts.judgment === 'needs_human') {
          this.forgetRecoveryCandidate(deferred.turnId);
          continue;
        }
        if (facts.turnStatus !== 'active') {
          // A peer may finish the predecessor, then exit before admitting its durable queue.
          // Preserve that admission wake when the active-Turn recovery candidate is retired.
          this.forgetRecoveryCandidate(deferred.turnId);
          this.scheduleAdmission(deferred.conversationId);
          continue;
        }
        // A live/unknown peer Conversation owner must never be displaced. The candidate stays
        // level-triggered so a later peer release/shutdown still reclaims execution here.
        const claim = facts.judgment === 'finalize'
          ? 'control'
          : await this.tryOwnConversation(deferred.conversationId, ownership);
        if (this.disposed) return;
        if (this.retainRecoveryForActiveSlot(deferred.turnId)
          || this.deferredRecovery.get(deferred.turnId) !== deferred) continue;
        if (claim === 'busy') continue;
        if (claim !== 'owned') {
          // Control-only work happens in any window: an orphan is finalized and a stop request is
          // settled. Anything else stays a candidate: rarely re-checked when this Host does not
          // serve the Conversation, with backoff when that cannot be established. It is never
          // dropped, so opening the folder or a recovered probe resumes it.
          if (this.active.has(deferred.turnId)) continue;
          const settled = await this.settleWithoutExecution(deferred.conversationId, deferred.turnId);
          if (settled === 'finalized' || settled === 'interrupted' || settled === 'inactive') {
            this.forgetRecoveryCandidate(deferred.turnId);
            this.scheduleAdmission(deferred.conversationId);
            continue;
          }
          if (settled === 'busy') {
            this.deferRecoveryCandidate(deferred.conversationId, deferred.turnId, 'busy');
            continue;
          }
          const eligibility = claim === 'control'
            ? await this.conversationOwners.executionEligibility(deferred.conversationId)
            : claim;
          if (eligibility === 'eligible') continue;
          this.deferRecoveryCandidate(deferred.conversationId, deferred.turnId, eligibility);
          // A lease this Host still holds for a Turn it does not serve goes back.
          if (eligibility === 'ineligible') await this.releaseWaitingTurn(deferred.conversationId, deferred.turnId);
          continue;
        }
        const claimed = await this.application.turns.claimRecoveryExecution({
          turnId: deferred.turnId,
          ...this.lease(deferred.conversationId)
        });
        if (this.disposed) return;
        // A command may have started a newer local slot while these recovery reads awaited.
        // Leave its exact candidate/backoff intact until that slot's cleanup has completed.
        if (this.retainRecoveryForActiveSlot(deferred.turnId)
          || this.deferredRecovery.get(deferred.turnId) !== deferred) continue;
        if (!claimed) continue;
        this.deferredRecovery.delete(deferred.turnId);
        this.scheduleDrive(deferred.conversationId, deferred.turnId);
      }
    } catch (error) {
      if (consumedLocalWake && !this.disposed) this.localWakeRequested = true;
      const waiting = this.waitingOwned.values().next().value as WaitingOwnedTurn | undefined;
      const deferred = this.deferredRecovery.values().next().value as DeferredRecoveryTurn | undefined;
      const first = waiting ?? deferred;
      this.onError(error, {
        operation: waiting ? 'watch-external' : 'watch-recovery',
        conversationId: first?.conversationId ?? 'unknown',
        ...(first ? { turnId: first.turnId } : {})
      });
    } finally {
      this.externalWakePollInFlight = false;
      this.ensureExternalWakePolling();
      if (
        !this.disposed
        && this.unsubscribeExternalVersion
        && this.observedExternalDataVersion !== undefined
        && observedExternalVersion !== undefined
        && this.observedExternalDataVersion !== observedExternalVersion
        && this.externalWakeNeedsPollForVersion(this.observedExternalDataVersion)
      ) {
        this.triggerExternalWakePoll(this.observedExternalDataVersion);
      }
    }
  }

  /**
   * A candidate's Turn is gone once its Conversation was deleted (from this window or another one,
   * after the Turn stopped): nothing is left to recover or settle, so the candidate is dropped.
   */
  private async recoveryFactsUnlessDeleted(
    turnId: string
  ): Promise<(TurnRecoveryFacts & { judgment: TurnRecoveryJudgment }) | undefined> {
    try {
      return await this.application.turns.recoveryFacts(turnId);
    } catch (error) {
      if ((await listAllDomainRows(this.application.database, 'Turn', { id: turnId })).length > 0) throw error;
      return undefined;
    }
  }

  /**
   * Turn-scoped level-trigger for a waiting Agent loop. SQLite data_version only tells us that some
   * other connection committed; this fingerprint proves whether the target Turn's resumable facts
   * changed. It intentionally excludes ExecutionLease renewals and unrelated Conversation rows.
   */
  private async observeWaitingWake(
    turnId: string,
    waitingToolCallId?: string,
    waitingContextHandleUpgrade = false
  ): Promise<{ externalDataVersion: string; fingerprint: string; ready: boolean; childDeadlineAt?: number }> {
    const before = await this.application.database.externalDataVersion();
    const observation = await this.waitingWakeFingerprint(turnId, waitingToolCallId, waitingContextHandleUpgrade);
    const after = await this.application.database.externalDataVersion();
    // If another connection committed during the Turn-scoped read, retain the older edge. The next
    // poll must then re-observe the target facts. This closes the publish race without spinning or
    // starving behind a different Conversation that is continuously streaming commits.
    return {
      externalDataVersion: before === after ? after : before,
      ...observation
    };
  }

  private async waitingWakeFingerprint(
    turnId: string,
    waitingToolCallId?: string,
    waitingContextHandleUpgrade = false
  ): Promise<{ fingerprint: string; ready: boolean; childDeadlineAt?: number }> {
    if (waitingContextHandleUpgrade) {
      const turns = await listAllDomainRows(this.application.database, 'Turn', { id: turnId });
      if (!turns[0] || turns[0].status !== 'active') return { ready: true, fingerprint: 'context-handle-upgrade:turn-ended' };
      const state = await readConversationContextHandleStateRow(this.application.database, String(turns[0].conversation_id));
      const inputs = await listAllDomainRows(this.application.database, 'PendingTurnInput', { turn_id: turnId, state: 'pending' });
      const stopped = inputs.some(row => TERMINATION_INPUT_KINDS.has(String(row.input_kind)));
      return { ready: state.state === 'ready' || stopped, fingerprint: `context-handle-upgrade:${String(state.state)}:${stopped}` };
    }
    const [turns, pendingInputs, toolCalls] = await Promise.all([
      listAllDomainRows(this.application.database, 'Turn', { id: turnId }),
      listAllDomainRows(this.application.database, 'PendingTurnInput', { turn_id: turnId }),
      listAllDomainRows(this.application.database, 'ToolCall', { turn_id: turnId })
    ]);
    const waitingToolCalls = toolCalls
      .filter((row) => row.status !== 'terminal')
      .sort((left, right) => String(left.id).localeCompare(String(right.id)));
    const [executionsByCall, operationsByCall] = await Promise.all([
      Promise.all(waitingToolCalls.map((row) => listAllDomainRows(
        this.application.database,
        'ToolExecution',
        { tool_call_id: requireId(row.id, 'ToolCall.id') }
      ))),
      Promise.all(waitingToolCalls.map((row) => listAllDomainRows(
        this.application.database,
        'Operation',
        { tool_call_id: requireId(row.id, 'ToolCall.id') }
      )))
    ]);
    const waitingToolCall = waitingToolCallId
      ? toolCalls.find((row) => row.id === waitingToolCallId)
      : undefined;
    const childCallIds = new Set(waitingToolCalls
      .filter((row) => ['run_agent', 'read_agent_answer'].includes(String(row.tool_name)))
      .map((row) => String(row.id)));
    const childDeadlines = executionsByCall.flat()
      .filter((row) => childCallIds.has(String(row.tool_call_id)) && row.status === 'waiting_answer')
      .map((row) => typeof row.wait_deadline_at === 'string' ? Date.parse(row.wait_deadline_at) : NaN)
      .filter(Number.isFinite);
    const ready = turns.some((row) => row.status !== 'active')
      // A stop is actionable inside an unresolved tool batch. Runtime deliveries are consumed
      // only at the next request boundary, after the entire assistant/tool-result batch closes.
      // Keep them in the fingerprint so arrival wakes once, then park on the unchanged wait.
      || pendingInputs.some((row) => row.state === 'pending' && TERMINATION_INPUT_KINDS.has(String(row.input_kind)))
      || Boolean(waitingToolCallId && (!waitingToolCall || waitingToolCall.status === 'terminal'));
    return {
      ready,
      ...(childDeadlines.length > 0 ? { childDeadlineAt: Math.min(...childDeadlines) } : {}),
      fingerprint: JSON.stringify({
        turn: turns.map((row) => [String(row.id), String(row.status)]).sort(),
        pendingInputs: pendingInputs.map((row) => [
          String(row.id), String(row.position), String(row.input_kind), String(row.state)
        ]).sort((left, right) => left.join('\u0000').localeCompare(right.join('\u0000'))),
        waitingToolCalls: waitingToolCalls.map((row) => [
          String(row.id), String(row.status)
        ]),
        waitingToolExecutions: executionsByCall.flat().map((row) => [
          String(row.id), String(row.tool_call_id), String(row.status), String(row.wait_deadline_at)
        ]).sort((left, right) => left.join('\u0000').localeCompare(right.join('\u0000'))),
        waitingOperations: operationsByCall.flat().map((row) => [
          String(row.id), String(row.tool_call_id), String(row.status)
        ]).sort((left, right) => left.join('\u0000').localeCompare(right.join('\u0000')))
      })
    };
  }

  /**
   * PendingTurnInput is the durable, host-directed interrupt wake. Every Host may observe it, but
   * only the Host that still owns the exact lease is allowed to touch its local AbortControllers.
   */
  private async cancelDurablyInterruptedLocalTurns(): Promise<void> {
    for (const slot of [...this.active.values()]) {
      if (this.interruptCancellationSignaled.has(slot.turnId)) continue;
      const interruption = await this.findPendingTermination(slot.turnId);
      if (!interruption) continue;
      this.interruptCancellationSignaled.add(slot.turnId);
      try {
        await this.cancelLocalExecution(
          slot.conversationId,
          slot.turnId,
          `Durable ${String(interruption.input_kind)} wake reached the owning Host.`
        );
      } catch (error) {
        this.interruptCancellationSignaled.delete(slot.turnId);
        throw error;
      }
    }
  }

  /**
   * Waiting Turns intentionally stop renewing their lease. A human answer can therefore arrive
   * after expiry; that wake must reclaim a fresh generation rather than disappear when the old
   * fence lookup returns null. ChildExecutionTurnLink remains exclusive scheduler membership and
   * is never claimed by the ordinary conversation runner.
   */
  private async recoverMissingExecutionFence(slot: DriveSlot): Promise<ExecutionLeaseFence | null> {
    const membership = await this.application.database.snapshot([
      DOMAIN_REPOSITORIES.domain('ChildExecutionTurnLink').list({
        where: { turn_id: slot.turnId },
        limit: 2
      })
    ]);
    const childLinks = membership.snapshot[0];
    if (!Array.isArray(childLinks)) throw new TypeError('ChildExecutionTurnLink lookup did not return rows.');
    if (childLinks.length > 0) return null;

    const facts = await this.application.turns.recoveryFacts(slot.turnId);
    if (facts.judgment !== 'resume') {
      this.deferredRecovery.delete(slot.turnId);
      this.terminationRecoveryFailures.delete(slot.turnId);
      return null;
    }
    const claimed = await this.application.turns.claimRecoveryExecution({
      turnId: slot.turnId,
      ...this.lease(slot.conversationId)
    });
    if (!claimed) {
      this.deferredRecovery.set(slot.turnId, {
        conversationId: slot.conversationId,
        turnId: slot.turnId
      });
      this.ensureExternalWakePolling();
      return null;
    }
    this.deferredRecovery.delete(slot.turnId);
    const fence = await this.application.turns.executionLeaseFence({
      turnId: slot.turnId,
      leaseOwnerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId
    });
    if (!fence) {
      throw new ExecutionHandoffError(
        `Recovered Turn ${slot.turnId} lost its new ExecutionLease before drive admission.`
      );
    }
    return fence;
  }

  private async cancelLocalExecution(
    conversationId: string,
    turnId: string,
    reason: string
  ): Promise<void> {
    const fence = await this.application.turns.executionLeaseFence({
      turnId,
      leaseOwnerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId
    });
    if (!fence) return;
    const results = await runWithExecutionLeaseFence(fence, () => Promise.allSettled([
      this.application.modelProvider.cancelTurnDispatches(turnId, reason),
      Promise.resolve(this.application.toolDispatcher.cancelActive?.({ turnId, reason }))
    ]));
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (rejected) throw rejected.reason;
  }

  private async quiesceLocalExecution(
    conversationId: string,
    turnId: string,
    reason: ExecutionHandoffError
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.application.modelProvider.quiesceTurnDispatches(turnId, reason),
      Promise.resolve(this.application.toolDispatcher.quiesceTurn?.({ turnId, reason }))
    ]);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (rejected) this.onError(rejected.reason, { operation: 'drive', conversationId, turnId });
  }

  private deferFailedTerminationRecovery(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>,
    error: unknown
  ): void {
    if (this.disposed) return;
    const failureCount = (this.terminationRecoveryFailures.get(slot.turnId) ?? 0) + 1;
    this.terminationRecoveryFailures.set(slot.turnId, failureCount);
    const delayMs = Math.min(
      TERMINATION_RECOVERY_MAX_DELAY_MS,
      TERMINATION_RECOVERY_BASE_DELAY_MS * (2 ** Math.min(10, failureCount - 1))
    );
    this.waitingOwned.delete(slot.turnId);
    this.deferredRecovery.set(slot.turnId, {
      conversationId: slot.conversationId,
      turnId: slot.turnId,
      failureCount,
      nextAttemptAt: Date.now() + delayMs
    });
    this.diagnostics?.observe({
      eventKind: 'turn_interrupt_recovery_scheduled',
      scopeKind: 'turn',
      scopeId: slot.turnId,
      correlationId: slot.turnId,
      metadata: {
        conversationId: slot.conversationId,
        turnId: slot.turnId,
        stage: 'drive_failed_with_pending_termination',
        status: 'scheduled',
        reasonCode: 'pending_termination',
        round: failureCount,
        errorName: error instanceof Error ? error.name : 'unknown'
      }
    });
    this.ensureExternalWakePolling();
  }

  /**
   * Keeps a Turn this Host cannot execute right now as a level-triggered candidate. 'busy' retries
   * on the next poll; 'ineligible' (this window does not serve it) is re-checked rarely, and a
   * folder change rescans at once; 'unknown' (the eligibility probe failed) backs off
   * exponentially. The candidate is only dropped once the Turn is no longer active.
   */
  private deferRecoveryCandidate(
    conversationId: string,
    turnId: string,
    reason: 'busy' | 'ineligible' | 'unknown'
  ): void {
    if (this.disposed) return;
    if (reason === 'busy') {
      this.deferExecutionRecovery({ conversationId, turnId });
      return;
    }
    this.waitingOwned.delete(turnId);
    const existing = this.deferredRecovery.get(turnId);
    const unknownCount = reason === 'unknown' ? (existing?.unknownEligibilityCount ?? 0) + 1 : 0;
    const delayMs = reason === 'unknown'
      ? Math.min(
        UNKNOWN_ELIGIBILITY_MAX_DELAY_MS,
        UNKNOWN_ELIGIBILITY_BASE_DELAY_MS * (2 ** Math.min(10, unknownCount - 1))
      )
      : INELIGIBLE_RECHECK_MS;
    this.deferredRecovery.set(turnId, {
      conversationId,
      turnId,
      nextAttemptAt: Date.now() + delayMs,
      ...(existing?.failureCount ? { failureCount: existing.failureCount } : {}),
      ...(unknownCount > 0 ? { unknownEligibilityCount: unknownCount } : {})
    });
    this.ensureExternalWakePolling();
  }

  private forgetRecoveryCandidate(turnId: string): void {
    this.deferredRecovery.delete(turnId);
    this.terminationRecoveryFailures.delete(turnId);
    this.localDriveRecoveryFailures.delete(turnId);
  }

  /**
   * Installs how new input decides whether it may start a Turn here (see
   * evaluateConversationEntryEligibility); by default it is the Conversation's execution eligibility.
   */
  public setEntryEligibility(probe: ConversationEntryEligibilityProbe): void {
    this.entryEligibility = probe;
  }

  /**
   * Whether a runtime delivery's continuation may start here: the same entry decision its admission
   * makes (runtimeContinuation), judged by the work environment that Turn will freeze — the source
   * Turn's when it inherits one (null: a collaboration continuation compiles current settings).
   */
  public continuationEligibility(
    conversationId: string,
    sourceTurnId: string | null
  ): Promise<ConversationRuntimeExecutionEligibility> {
    return this.entryDecision(conversationId, sourceTurnId === null ? {} : { inheritsFromTurnId: sourceTurnId });
  }

  private async entryDecision(
    conversationId: string,
    options: ConversationEntryOptions
  ): Promise<ConversationRuntimeExecutionEligibility> {
    return this.entryEligibility
      ? this.entryEligibility(conversationId, options)
      : this.conversationOwners.executionEligibility(conversationId);
  }

  /** Execution commands (new input, retry, edit, continuation, compression) need a serving Host. */
  private async requireExecutionHost(conversationId: string, options: ConversationEntryOptions = {}): Promise<void> {
    const eligibility = await this.entryDecision(conversationId, options);
    if (eligibility !== 'eligible') throw new ConversationHostIneligibleError(conversationId, eligibility);
  }

  /** A local slot marked terminal may still be handing off an active durable Turn. */
  private retainRecoveryForActiveSlot(turnId: string): boolean {
    const slot = this.active.get(turnId);
    if (!slot) return false;
    if (slot.terminal && !this.deferredRecovery.has(turnId)) this.deferExecutionRecovery(slot);
    return true;
  }

  private deferExecutionRecovery(slot: Pick<DriveSlot, 'conversationId' | 'turnId'>): void {
    if (this.disposed) return;
    this.waitingOwned.delete(slot.turnId);
    const existing = this.deferredRecovery.get(slot.turnId);
    this.deferredRecovery.set(slot.turnId, {
      conversationId: slot.conversationId,
      turnId: slot.turnId,
      ...(existing?.failureCount ? { failureCount: existing.failureCount } : {})
    });
    this.ensureExternalWakePolling();
  }

  private async renewExecutionLease(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>,
    fence: ExecutionLeaseFence,
    stage: 'before_drive' | 'interval'
  ): Promise<ExecutionLeaseRenewalResult> {
    const observedAt = Date.now();
    const requestedExpiresAt = new Date(observedAt + this.leaseDurationMs).toISOString();
    try {
      const result = await this.application.turns.renewExecutionLeaseDetailed({
        fence,
        leaseExpiresAt: requestedExpiresAt
      });
      this.observeLeaseRenewal(slot, fence, stage, observedAt, result);
      return result;
    } catch (error) {
      this.deferExecutionRecovery(slot);
      this.diagnostics?.observe({
        eventKind: 'execution_lease_renewal',
        scopeKind: 'turn',
        scopeId: slot.turnId,
        correlationId: fence.id,
        metadata: {
          conversationId: slot.conversationId,
          turnId: slot.turnId,
          hostBootId: fence.hostBootId,
          stage,
          status: 'failed',
          leaseGeneration: fence.generation.toString(),
          leaseExpiresAt: requestedExpiresAt,
          renewalReason: 'exception',
          errorName: error instanceof Error ? error.name : 'unknown'
        }
      });
      throw error;
    }
  }

  private observeLeaseRenewal(
    slot: Pick<DriveSlot, 'conversationId' | 'turnId'>,
    fence: ExecutionLeaseFence,
    stage: 'before_drive' | 'interval',
    observedAt: number,
    result: ExecutionLeaseRenewalResult
  ): void {
    const leaseExpiresAt = result.renewed
      ? result.renewedExpiresAt
      : result.observedExpiresAt;
    this.diagnostics?.observe({
      eventKind: 'execution_lease_renewal',
      scopeKind: 'turn',
      scopeId: slot.turnId,
      correlationId: fence.id,
      metadata: {
        conversationId: slot.conversationId,
        turnId: slot.turnId,
        hostBootId: fence.hostBootId,
        stage,
        status: result.renewed ? 'renewed' : 'lost',
        leaseGeneration: fence.generation.toString(),
        ...(leaseExpiresAt ? {
          leaseExpiresAt,
          remainingMs: Date.parse(leaseExpiresAt) - observedAt
        } : {}),
        ...(!result.renewed ? { renewalReason: result.reason } : {})
      }
    });
  }

  private startLeaseRenewal(slot: DriveSlot, fence: ExecutionLeaseFence): {
    stop(): Promise<void>;
  } {
    let stopped = false;
    let renewal = Promise.resolve();
    const intervalMs = Math.max(1_000, Math.min(10_000, Math.floor(this.leaseDurationMs / 3)));
    const timer = setInterval(() => {
      renewal = renewal.then(async () => {
        if (stopped || this.disposed) return;
        const result = await this.renewExecutionLease(slot, fence, 'interval');
        if (result.renewed) return;
        stopped = true;
        clearInterval(timer);
        this.deferExecutionRecovery(slot);
        await this.quiesceLocalExecution(
          slot.conversationId,
          slot.turnId,
          new ExecutionHandoffError(
            `ExecutionLease renewal lost for Turn ${slot.turnId}: ${result.reason}.`
          )
        );
      }).catch(async (error) => {
        stopped = true;
        clearInterval(timer);
        this.onError(error, {
          operation: 'drive',
          conversationId: slot.conversationId,
          turnId: slot.turnId
        });
        this.deferExecutionRecovery(slot);
        await this.quiesceLocalExecution(
          slot.conversationId,
          slot.turnId,
          new ExecutionHandoffError(`ExecutionLease renewal failed for Turn ${slot.turnId}.`)
        );
      });
    }, intervalMs);
    timer.unref();
    return {
      stop: async () => {
        stopped = true;
        clearInterval(timer);
        await renewal;
      }
    };
  }

  private async ownsExecution(turnId: string): Promise<boolean> {
    return (await this.application.turns.executionLeaseFence({
      turnId,
      leaseOwnerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId
    })) !== null;
  }

  private scheduleAdmission(conversationId: string): void {
    if (this.disposed) return;
    const existing = this.admissions.get(conversationId);
    if (existing) {
      existing.requestedGeneration += 1n;
      return;
    }
    const slot: AdmissionSlot = {
      conversationId,
      requestedGeneration: 1n,
      completedGeneration: 0n,
      task: Promise.resolve()
    };
    const task = this.runOwnedAdmissionSlot(slot)
      // After dispose the database closes under an admission still in flight; its error is expected.
      .catch((error) => {
        slot.completedGeneration = slot.requestedGeneration;
        if (this.disposed) return;
        if (isRetryableLocalExecutionError(error)) this.deferFailedAdmission(conversationId);
        this.onError(error, { operation: 'admit-next', conversationId });
      })
      .finally(() => this.finishAdmissionSlot(slot));
    slot.task = task;
    this.admissions.set(conversationId, slot);
  }

  /**
   * Queued admission drains only under this Host's Conversation runtime ownership, pinned through
   * completion so an idle release cannot race an in-flight admission. A live peer owner drains
   * its own queue; standing down is a safe no-op because the queued Intent stays durable.
   */
  private async runOwnedAdmissionSlot(slot: AdmissionSlot): Promise<void> {
    if (this.application.conversationDeletion.isStopping(slot.conversationId)) {
      // A deletion of this window stops the Conversation (ConversationDeletionControlPlane.markStopping):
      // nothing queued starts a Turn meanwhile, the deletion cancels it. Checked again shortly, so a
      // deletion that does not complete leaves the queue to be admitted as usual.
      slot.completedGeneration = slot.requestedGeneration;
      this.deferAdmissionWhileDeleting(slot.conversationId);
      return;
    }
    if (this.disposed) return;
    // Admission starts a Turn, so it is execution: the queued Intent stays durable for the Host
    // serving the Conversation.
    const claim = await this.conversationOwners.tryClaimEligible(slot.conversationId);
    if (this.disposed) return;
    if (this.application.conversationDeletion.isStopping(slot.conversationId)) {
      slot.completedGeneration = slot.requestedGeneration;
      this.deferAdmissionWhileDeleting(slot.conversationId);
      return;
    }
    if (claim !== 'owned') {
      // Standing down answers every wake so far: the queued Intent stays durable. Rescheduling at
      // once would loop without ever yielding when the claim is answered from memory. A live peer
      // owner (busy) or a failing probe (unknown) is retried after a backoff delay; a window that
      // does not serve the Conversation waits for a rescan (its folders changed).
      slot.completedGeneration = slot.requestedGeneration;
      await this.deferUnownedAdmission(slot.conversationId, claim);
      return;
    }
    try {
      await this.conversationOwners.run(slot.conversationId, () => {
        if (this.disposed) return Promise.resolve();
        if (this.application.conversationDeletion.isStopping(slot.conversationId)) {
          slot.completedGeneration = slot.requestedGeneration;
          this.deferAdmissionWhileDeleting(slot.conversationId);
          return Promise.resolve();
        }
        // Preserve the backoff until the activity pin is acquired: a successful eligibility
        // claim alone does not end repeated claim-to-pin ownership contention.
        this.clearAdmissionRetry(slot.conversationId);
        return this.runAdmissionSlot(slot);
      });
    } catch (error) {
      if (isConversationRuntimeOwnerBusyError(error)) {
        slot.completedGeneration = slot.requestedGeneration;
        // Ownership can change between the eligibility claim and the activity pin above. The
        // durable queue needs the same retry as a busy result from the initial claim.
        await this.retryAdmissionLater(slot.conversationId);
        return;
      }
      throw error;
    }
  }

  private async deferUnownedAdmission(
    conversationId: string,
    claim: Exclude<ConversationRuntimeEligibleClaimResult, 'owned'>
  ): Promise<void> {
    if (claim !== 'busy') await this.conversationOwners.releaseIfIdle(conversationId);
    if (claim !== 'ineligible') await this.retryAdmissionLater(conversationId);
    else this.clearAdmissionRetry(conversationId);
  }

  /** Looks again shortly; by then the deletion may have removed the Conversation with its queue. */
  private deferAdmissionWhileDeleting(conversationId: string): void {
    if (this.disposed) return;
    const entry = this.admissionRetries.get(conversationId) ?? { failures: 0 };
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (this.disposed) return;
      const task = listAllDomainRows(this.application.database, 'TurnIntent', { conversation_id: conversationId, state: 'queued', turn_id: null })
        .then((queued) => {
          if (this.disposed) return;
          if (queued.length > 0) this.scheduleAdmission(conversationId);
          else this.clearAdmissionRetry(conversationId);
        })
        .catch((error) => {
          if (this.disposed) return;
          if (isRetryableLocalExecutionError(error)) this.deferFailedAdmission(conversationId);
          this.onError(error, { operation: 'admit-next', conversationId });
        }).finally(() => this.admissionRechecks.delete(task));
      this.admissionRechecks.add(task);
    }, DELETION_ADMISSION_RECHECK_MS);
    entry.timer.unref();
    this.admissionRetries.set(conversationId, entry);
  }

  private async retryAdmissionLater(conversationId: string): Promise<void> {
    if (this.disposed) return;
    const queued = await listAllDomainRows(this.application.database, 'TurnIntent', {
      conversation_id: conversationId,
      state: 'queued',
      turn_id: null
    });
    if (queued.length === 0 || this.disposed) {
      this.clearAdmissionRetry(conversationId);
      return;
    }
    const entry = this.admissionRetries.get(conversationId) ?? { failures: 0 };
    if (entry.timer) return;
    entry.failures += 1;
    const delayMs = Math.min(
      ADMISSION_RETRY_MAX_DELAY_MS,
      ADMISSION_RETRY_BASE_DELAY_MS * (2 ** Math.min(10, entry.failures - 1))
    );
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.disposed) this.scheduleAdmission(conversationId);
    }, delayMs);
    entry.timer.unref();
    this.admissionRetries.set(conversationId, entry);
  }

  private clearAdmissionRetry(conversationId: string): void {
    const entry = this.admissionRetries.get(conversationId);
    if (entry?.timer) clearTimeout(entry.timer);
    this.admissionRetries.delete(conversationId);
  }

  private async runAdmissionSlot(slot: AdmissionSlot): Promise<void> {
    for (;;) {
      if (this.disposed) return;
      const generation = slot.requestedGeneration;
      try {
        // A previous admission may have committed before its acknowledgment failed. Recover its
        // exact Turn first; otherwise the queue looks empty and its only drive wake would be lost.
        if (this.localAdmissionRecoveryFailures.has(slot.conversationId)) {
          const active = await listAllDomainRows(this.application.database, 'Turn', {
            conversation_id: slot.conversationId, status: 'active'
          });
          if (active.length > 0) {
            slot.completedGeneration = slot.requestedGeneration;
            this.localAdmissionRecoveryFailures.delete(slot.conversationId);
            for (const turn of active) this.scheduleDrive(slot.conversationId, requireId(turn.id, 'Turn.id'));
            return;
          }
        }
        if (this.disposed) return;
        if (this.application.conversationDeletion.isStopping(slot.conversationId)) {
          slot.completedGeneration = slot.requestedGeneration;
          this.deferAdmissionWhileDeleting(slot.conversationId);
          return;
        }
        const next = await this.application.turns.admitNextQueued(this.lease(slot.conversationId));
        this.localAdmissionRecoveryFailures.delete(slot.conversationId);
        slot.completedGeneration = generation;
        if (this.disposed) return;
        if (next?.turnId) {
          // An admitted Turn now owns the Conversation lease; absorb redundant admission wakes.
          slot.completedGeneration = slot.requestedGeneration;
          this.scheduleDrive(slot.conversationId, next.turnId);
          return;
        }
        if (slot.requestedGeneration > generation) continue;
        return;
      } catch (error) {
        slot.completedGeneration = generation;
        throw error;
      }
    }
  }

  private finishAdmissionSlot(slot: AdmissionSlot): void {
    if (this.admissions.get(slot.conversationId) !== slot) return;
    this.admissions.delete(slot.conversationId);
    if (!this.disposed && slot.requestedGeneration > slot.completedGeneration) {
      this.scheduleAdmission(slot.conversationId);
    }
  }

  private deferFailedAdmission(conversationId: string): void {
    if (this.disposed) return;
    const failures = (this.localAdmissionRecoveryFailures.get(conversationId) ?? 0) + 1;
    this.localAdmissionRecoveryFailures.set(conversationId, failures);
    if (failures > LOCAL_EXECUTION_MAX_RETRIES) return;
    const entry = this.admissionRetries.get(conversationId) ?? { failures: 0 };
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.disposed) this.scheduleAdmission(conversationId);
    }, localExecutionRetryDelayMs(failures));
    entry.timer.unref();
    this.admissionRetries.set(conversationId, entry);
  }

  private lease(conversationId: string): {
    conversationId: string;
    leaseOwnerId: string;
    hostBootId: string;
    leaseExpiresAt: string;
  } {
    return {
      conversationId,
      leaseOwnerId: this.leaseOwnerId,
      hostBootId: this.application.database.hostBootId,
      leaseExpiresAt: new Date(Date.now() + this.leaseDurationMs).toISOString()
    };
  }

  private get conversationOwners(): ConversationRuntimeOwnerManager {
    return this.application.database.conversationOwners;
  }

  /**
   * Claims a Conversation for recovery/poll work with stand-down semantics: 'busy' means a
   * live/unknown peer Host owns it, 'ineligible' means this Host does not serve its project or
   * frozen work environment; in both cases this Host must not drive its work. Results are cached
   * per recovery sweep/poll tick; each new tick re-evaluates, which keeps the level trigger alive.
   */
  private async tryOwnConversation(
    conversationId: string,
    cache: Map<string, ConversationRuntimeEligibleClaimResult>
  ): Promise<ConversationRuntimeEligibleClaimResult> {
    const cached = cache.get(conversationId);
    if (cached !== undefined) return cached;
    try {
      const claim = await this.conversationOwners.tryClaimEligible(conversationId);
      cache.set(conversationId, claim);
      return claim;
    } catch (error) {
      if (isConversationRuntimeOwnerClaimError(error) && error.code === 'conversation-runtime-owner-invalid') {
        this.diagnostics?.observe({
          eventKind: 'recovery.conversation_owner_claim_failed',
          scopeKind: 'conversation',
          scopeId: conversationId,
          metadata: {
            conversationId,
            hostBootId: this.application.database.hostBootId,
            operation: 'tryOwnConversation',
            reasonCode: error.code,
            errorName: error.name
          }
        });
        cache.set(conversationId, 'busy');
        return 'busy';
      }
      throw error;
    }
  }

  private requireOpen(): void {
    if (this.disposed) throw new Error('ReliableConversationRunner 已关闭。');
  }
}

type LeaseHandBackResult = 'released' | 'not_held' | 'busy' | 'quiescing' | 'retry';

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty id.`);
  return value;
}

function parseManualCompressionMaintenance(value: unknown): ManualCompressionMaintenance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Runtime maintenance descriptor must be an object.');
  }
  const descriptor = value as Record<string, unknown>;
  if (
    descriptor.kind !== 'manual_context_compression'
    || (descriptor.version !== 1 && descriptor.version !== 2)
  ) {
    throw new TypeError('Unsupported runtime maintenance descriptor.');
  }
  const compressSegmentCount = requireSafePositiveInteger(
    descriptor.compressSegmentCount,
    'Runtime maintenance compressSegmentCount'
  );
  const commandSourceKey = requireId(
    descriptor.commandSourceKey,
    'Runtime maintenance commandSourceKey'
  );
  const target = descriptor.version === 2 ? parseCompressionTarget(descriptor.target) : undefined;
  const sourceReplay = parseManualCompressionSourceReplay(descriptor.sourceReplay, target);
  if (descriptor.version === 1) {
    return {
      kind: 'manual_context_compression',
      version: 1,
      compressSegmentCount,
      commandSourceKey
    };
  }
  return {
    kind: 'manual_context_compression',
    version: 2,
    compressSegmentCount,
    target: target!,
    ...(sourceReplay ? { sourceReplay } : {}),
    commandSourceKey
  };
}

function parseManualCompressionSourceReplay(
  value: unknown,
  target: CompressionCommandTarget | undefined
): 'immutable_provenance' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'immutable_provenance') {
    throw new TypeError('Manual compression sourceReplay is invalid.');
  }
  if (target?.kind !== 'current_head') {
    throw new TypeError('从原始记录重建摘要必须明确选择当前完整上下文。');
  }
  return value;
}

function parseCompressionTarget(value: unknown): CompressionCommandTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Runtime maintenance target must be an object.');
  }
  const target = value as Record<string, unknown>;
  if (target.kind === 'current_head') {
    return {
      kind: 'current_head',
      expectedRootId: requireId(target.expectedRootId, 'Runtime maintenance target.expectedRootId')
    };
  }
  if (target.kind === 'through_message') {
    return {
      kind: 'through_message',
      messageId: requireId(target.messageId, 'Runtime maintenance target.messageId'),
      expectedRevisionId: requireId(
        target.expectedRevisionId,
        'Runtime maintenance target.expectedRevisionId'
      )
    };
  }
  throw new TypeError('Unsupported Runtime maintenance target.');
}

function sameCompressionTarget(left: CompressionCommandTarget, right: CompressionCommandTarget): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'current_head'
    ? left.expectedRootId === (right as Extract<CompressionCommandTarget, { kind: 'current_head' }>).expectedRootId
    : left.messageId === (right as Extract<CompressionCommandTarget, { kind: 'through_message' }>).messageId
      && left.expectedRevisionId === (right as Extract<CompressionCommandTarget, { kind: 'through_message' }>).expectedRevisionId;
}

function parseTurnTerminalStatus(
  value: unknown
): 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'outcome_unknown' {
  if (
    value === 'completed'
    || value === 'failed'
    || value === 'interrupted'
    || value === 'cancelled'
    || value === 'outcome_unknown'
  ) return value;
  throw new TypeError('Manual compression TurnTermination.terminal_status is invalid.');
}

function requireSafePositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function compareBigInt(left: unknown, right: unknown): number {
  if (typeof left !== 'bigint' || typeof right !== 'bigint') {
    throw new TypeError('Reliable sequence values must remain bigint inside JavaScript.');
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

function asContentObjectMetadata(row: Record<string, unknown>, label: string): ContentObjectMetadata {
  const byteLength = row.byte_length;
  if (typeof byteLength !== 'bigint' || byteLength < 0n) {
    throw new TypeError(`${label} ContentObject.byte_length must be a non-negative bigint.`);
  }
  return {
    ...row,
    id: requireId(row.id, `${label} ContentObject.id`),
    content_type: requireId(row.content_type, `${label} ContentObject.content_type`),
    sha256: requireId(row.sha256, `${label} ContentObject.sha256`),
    byte_length: byteLength,
    storage_key: requireId(row.storage_key, `${label} ContentObject.storage_key`),
    created_at: requireId(row.created_at, `${label} ContentObject.created_at`)
  };
}

function serializeUserContent(text: string | undefined, content: MessageContent | undefined): {
  value: string;
  contentType: string;
} {
  if (content?.parts?.length) {
    return {
      value: JSON.stringify({ role: 'user', parts: content.parts }),
      contentType: 'application/vnd.limcode.message+json'
    };
  }
  const value = text?.trim() ?? '';
  if (!value) throw new TypeError('可靠 Turn 输入不能为空。');
  return { value, contentType: 'text/plain; charset=utf-8' };
}

function defaultErrorHandler(
  error: unknown,
  context: {
    operation: 'drive' | 'admit-next' | 'watch-external' | 'watch-recovery';
    conversationId: string;
    turnId?: string;
  }
): void {
  console.error('[LimCode] Reliable conversation runner failed.', context, error);
  if (!error || typeof error !== 'object') return;
  if ('originalError' in error) {
    console.error(
      '[LimCode] Reliable conversation runner original error.',
      context,
      (error as { originalError?: unknown }).originalError
    );
  }
  if ('terminalError' in error) {
    console.error(
      '[LimCode] Reliable conversation runner terminal-state error.',
      context,
      (error as { terminalError?: unknown }).terminalError
    );
  }
}

function executorOption(agentId: string | undefined): ConversationEntryOptions {
  return agentId?.trim() ? { executorAgentId: agentId.trim() } : {};
}
