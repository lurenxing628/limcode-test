import { emptyConversationContextHandleStateStep } from '../../reliableKernel/conversationContextHandleState';
import { completedMainTasks } from './taskCompletionSound';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { StorageDataResetResult } from '../../capabilities/types';
import { mapSettledWithBoundedConcurrency } from '../../capabilities/boundedConcurrency';
import {
  loadCommittedGlobalStatus, normalizeStatusDataRootPath, resolveDataRootUri, sameFsPath, updateGlobalStatusDataRoot
} from '../../capabilities/vscodeStorage/globalStatus';
import { createVscodeStoragePaths, type StoragePaths } from '../../capabilities/vscodeStorage/paths';
import { RUNTIME_KERNEL_EPOCH, createRuntimeRootPaths, type RuntimeRootPaths } from '../../reliableKernel/contracts';
import { listAllDomainRows } from '../../reliableKernel/repositoryPagination';
import { assertDataRootAvailable, ensureDataRootIdentity, settleDataRootRelocationBeforeOpen } from '../../reliableKernel/runtimeDataRootRelocation';
import type { ContentObjectMetadata } from '../../reliableKernel/contentAddressedStore';
import { projectFolderAssignmentSteps, projectFolderForConversation } from '../../reliableKernel/conversationProject';
import { summarizeRuntimeContentUsage } from '../../reliableKernel/runtimeContentUsage';
import { DOMAIN_REPOSITORIES, type DomainRow } from '../../reliableKernel/repositories';
import {
  createVscodeRootAuthority,
  completeVscodeRuntimeDataSetSelection,
  resolveVscodeWorkspaceRuntimePlacement,
  resolveVscodeWorkspaceRuntimeScope,
  type VscodeWorkspaceRuntimePlacement
} from '../../reliableKernel/vscodeRootAuthority';
import type { RootBinding, RuntimeCommitResult } from '../../reliableKernel/contracts';
import type { ConversationHistoryPageBoundary as HistoryPageBoundary } from '../../reliableKernel/databaseWorkerProtocol';
import {
  assertRuntimeHostsOffline,
  openUnderCurrentDataRootAdmission,
  withRuntimeDataRootAdmission,
  withRuntimeMaintenance,
  type RuntimeClaimWait
} from '../../reliableKernel/runtimeHostControl';
import {
  DEFAULT_CONVERSATION_TITLE,
  displayConversationTitle,
  hasExplicitConversationTitle
} from '../../../shared/conversationTitle';
import { BridgeMessageType } from '../../../shared/protocol';
import { EXTENSION_BRAND, EXTENSION_COMMAND_IDS } from '../../../shared/extensionIdentity';
import { STOP_WAITS_FOR_EXECUTING_WINDOW_MESSAGE } from './conversationHostEligibility';
import { stopAndDeleteConversation } from './conversationDeleteCommand';
import { recordRuntimeDeletedConversations } from '../../reliableKernel/runtimeMergeTombstones';
import { toStructuredClonePlainData } from '../../../shared/plainData';
import type {
  BridgeClientId,
  ConversationForkPayload,
  ConversationHistoryPageRecord,
  ConversationHistoryScope,
  ConversationOriginLinkRecord,
  ExtensionToWebviewMessage,
  GlobalSettingsSection,
  ProjectFolderCandidateRecord,
  SidebarConversationHistoryEntry,
  SidebarHistoryScopeKind,
  WebviewClientMeta,
  WebviewToExtensionMessage
} from '../../../shared/protocol';
import type {
  ApplicationFacade,
  ConversationAbortResult,
  ConversationAbortTarget,
  ConversationForkResult,
  ConversationHistoryRevealTarget,
  ConversationRecoveryResult
} from '../../../vscode/ApplicationFacade';
import { VscodeReliableKernelCommandRouter, watchConversationRefresh } from './VscodeReliableKernelCommandRouter';
import { isRuntimeWritesFrozenError, RuntimeWriteGate } from './runtimeWriteGate';
import {
  registerExclusiveMaintenanceParticipant,
  type ExclusiveMaintenanceRegistration
} from '../../reliableKernel/runtimeExclusiveMaintenance';
import {
  VscodeReliableKernelCutoverCoordinator,
  archiveCurrentRuntimeRootForReset
} from './VscodeReliableKernelCutoverCoordinator';
import { pinnedDataRootPaths, VscodeReliableKernelProductRuntime } from './VscodeReliableKernelProductRuntime';
import { openSettlingRelocatedWork } from './relocatedWorkOpening';
import { ReliableConversationLifecycle } from './conversationLifecycle';
import { ExternalDataVersionWatcher } from './ExternalDataVersionWatcher';
import {
  InteractionAttentionNotifier,
  InteractionLeaseEdgeTracker,
  readPendingInteractionAttention,
  runtimeCommitNeedsInteractionAttention
} from './interactionAttention';
import {
  ConversationHistoryContentReader,
  projectChildConversationHistory
} from './conversationHistoryProjection';

const HISTORY_CACHE_LIMIT = 512;
const HISTORY_CONTENT_READ_CONCURRENCY = 4;
const DEFAULT_HISTORY_PAGE_SIZE = 50;
const HISTORY_EXACT_OFFSET_ROWS = 10_000;
const INTERACTION_ATTENTION_REFRESH_DELAY_MS = 25;
/** Workspace-scoped memory of the folder the last active text editor was in; read when no editor has focus. */
const LAST_ACTIVE_PROJECT_FOLDER_URI_KEY = 'limcode.lastActiveProjectFolderUri';


/** VS Code shell facade backed only by the reliable SQLite/CAS Runtime and independent settings authority. */
export class VscodeReliableKernelApplicationFacade implements ApplicationFacade {
  private readonly historyEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeConversationHistory = this.historyEmitter.event;
  private readonly historyRevealEmitter = new vscode.EventEmitter<ConversationHistoryRevealTarget>();
  public readonly onDidRevealConversationHistoryTop = this.historyRevealEmitter.event;

  private readonly webviews = new Map<BridgeClientId, vscode.Webview>();
  /** Attach-meta Conversation binding per client; a feed may never retarget beyond it. */
  private readonly webviewConversationIds = new Map<BridgeClientId, string>();
  private readonly commandRouter: VscodeReliableKernelCommandRouter;
  /**
   * Refuses write commands while an exclusive data-directory operation is about to close this
   * Runtime. Public for extension commands that write outside the Facade (e.g. 清理备份 deletes files).
   */
  public readonly writeGate = new RuntimeWriteGate();
  private readonly externalHistoryWatcher: ExternalDataVersionWatcher;
  private readonly interactionAttentionNotifier: InteractionAttentionNotifier;
  private readonly interactionLeaseEdges: InteractionLeaseEdgeTracker;
  private readonly historyLeaseSignatures = new Map<string, { signature: string; expiresAtMs: number }>();
  private historyEntries: SidebarConversationHistoryEntry[] = [];
  private originLinks: ConversationOriginLinkRecord[] = [];
  private conversationTitleById: Map<string, string> | undefined;
  private readonly historyPreviewByRevisionId = new Map<string, string>();
  private readonly historyTitleByRevisionId = new Map<string, string>();
  private historyContentReader: ConversationHistoryContentReader | undefined;
  private historyPageInFlight: Map<string, { generation: number; promise: Promise<ConversationHistoryPageRecord> }> | undefined;
  private historyMutationGeneration = 0;
  private historyRefresh: Promise<void> | undefined;
  private historyRefreshPending: {
    promise: Promise<void>;
    resolve(): void;
    reject(error: unknown): void;
    notifyListeners: boolean;
  } | undefined;
  private historyRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private interactionAttentionRefresh: Promise<void> | undefined;
  private interactionAttentionRefreshPending: {
    promise: Promise<void>;
    resolve(): void;
    reject(error: unknown): void;
  } | undefined;
  private interactionAttentionRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private hydration: Promise<void> | undefined;
  private unsubscribeCommit: (() => void) | undefined;
  private unsubscribeSteering: (() => void) | undefined;
  private unsubscribeDatabaseClose: (() => void) | undefined;
  private runtimeFailure: Error | undefined;
  private activeEditorSubscription: vscode.Disposable | undefined;
  private lastActiveProjectFolderUri: string | undefined;
  private disposed = false;
  private productClosing = false;
  private productClosed = false;
  private productCloseAttempt: Promise<void> | undefined;
  private dataRootMovedWarned = false;
  private openingMaintenanceRegistration: ExclusiveMaintenanceRegistration | undefined;
  private readonly runtimeFailureHooks: {
    beforeClose?(error: Error): Promise<void> | void;
    afterClose?(error: Error): Promise<void> | void;
  } | undefined;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    public readonly product: VscodeReliableKernelProductRuntime,
    private readonly getPaths: () => StoragePaths,
    private readonly runtimePlacement: VscodeWorkspaceRuntimePlacement,
    lifecycle?: {
      openingMaintenanceRegistration?: ExclusiveMaintenanceRegistration;
      onRuntimeFailure?: {
        beforeClose?(error: Error): Promise<void> | void;
        afterClose?(error: Error): Promise<void> | void;
      };
    }
  ) {
    this.openingMaintenanceRegistration = lifecycle?.openingMaintenanceRegistration;
    this.runtimeFailureHooks = lifecycle?.onRuntimeFailure;
    this.interactionAttentionNotifier = new InteractionAttentionNotifier({
      showInformationMessage: (message, action) => vscode.window.showInformationMessage(message, action),
      openConversation: ({ conversationId, conversationTitle }) => vscode.commands.executeCommand(
        EXTENSION_COMMAND_IDS.openPanel,
        {
          conversationId,
          ...(conversationTitle ? { title: conversationTitle } : {}),
          reuse: true
        }
      ),
      onError: (error) => console.warn('[LimCode] Failed to notify pending user interaction.', error)
    });
    this.interactionLeaseEdges = new InteractionLeaseEdgeTracker(product.application.database.hostBootId);
    this.commandRouter = new VscodeReliableKernelCommandRouter(product, {
      broadcast: (message) => this.broadcast(message),
      postToConversation: (conversationId, message) =>
        this.product.application.webviewFeed.postToConversation(conversationId, { ...message }),
      // The router admits its commands through the write gate itself.
      createConversation: (options) => this.createConversationNow(options),
      forkConversation: (request) => this.forkConversationNow(request),
      onConversationActedOn: (conversationId) => void this.revealConversationHistoryTop(conversationId),
      conversationIdForClient: (clientId) => this.webviewConversationIds.get(clientId),
      writeGate: this.writeGate
    });
    this.externalHistoryWatcher = new ExternalDataVersionWatcher(
      () => product.application.database.externalDataVersion(),
      () => {
        this.invalidateHistoryPageDedup();
        return this.refreshConversationHistory({ notifyListeners: true });
      },
      {
        ...(typeof product.application.database.subscribeExternalDataVersion === 'function'
          ? { subscribe: (listener, options) => product.application.database.subscribeExternalDataVersion(listener, options) }
          : {}),
        onError: (error) => {
          console.error('[LimCode] Cross-host conversation history refresh failed.', error);
        }
      }
    );
    this.unsubscribeDatabaseClose = product.application.database.onClose(failure => {
      if (failure) this.onRuntimeFailure(failure);
    });
    this.unsubscribeCommit = product.application.database.onCommit((commit) => this.onRuntimeCommit(commit));
    this.unsubscribeSteering = product.application.modelProvider.subscribeSteering((update) => {
      this.broadcast({
        id: randomUUID(),
        type: BridgeMessageType.TurnSteerResult,
        channel: 'control',
        payload: {
          conversationId: update.conversationId,
          receipts: update.receipts,
          ...(update.commandId ? { commandId: update.commandId } : {}),
          ...(update.error ? { error: update.error } : {})
        }
      });
    });
  }

  /**
   * `onRuntimeWait` reports a long wait on the data-root admission or the scope maintenance claim
   * (another window migrating the data directory, merging, or opening), with the holder's published
   * activity, so the window can say why; the wait itself never ends early. `onRuntimeWaitOver` is
   * called whenever one of those claims was taken: what was shown about waiting for it is over.
   */
  public static async open(
    context: vscode.ExtensionContext,
    options: {
      onRuntimeWait?(wait: RuntimeClaimWait): void;
      onRuntimeWaitOver?(): void;
      signal?: AbortSignal;
      onRuntimeFailure?: {
        beforeClose?(error: Error): Promise<void> | void;
        afterClose?(error: Error): Promise<void> | void;
      };
    } = {}
  ): Promise<VscodeReliableKernelApplicationFacade> {
    const wait = options.onRuntimeWait || options.onRuntimeWaitOver || options.signal
      ? {
        ...(options.onRuntimeWait ? { onWait: options.onRuntimeWait } : {}),
        ...(options.onRuntimeWaitOver ? { onAcquired: options.onRuntimeWaitOver } : {}),
        ...(options.signal ? { signal: options.signal } : {})
      }
      : undefined;
    const getPaths = (): StoragePaths => createVscodeStoragePaths(resolveDataRootUri(context));
    let openedProduct: VscodeReliableKernelProductRuntime | undefined;
    let openingMaintenanceRegistration: ExclusiveMaintenanceRegistration | undefined;
    let facade: VscodeReliableKernelApplicationFacade | undefined;
    // The data-root admission serializes placement/cutover across every workspace scope sharing
    // this configuration root. It is acquired before placement resolution and the scope
    // maintenance claim nests inside it; both lock orders (open and reset) agree.
    try {
      return await openUnderCurrentDataRootAdmission(async () => {
        options.signal?.throwIfAborted();
        const status = await loadCommittedGlobalStatus(context);
        const root = getPaths().globalStoragePath;
        // A configured directory (VS Code's own storage excepted) must exist and hold LimCode data:
        // placement would otherwise create an empty history on an unmounted drive or lost share.
        if (normalizeStatusDataRootPath(context, status.dataRootPath)) await assertDataRootAvailable(root, status.dataRootId);
        return root;
      }, async () => {
        options.signal?.throwIfAborted();
        // A relocation into this directory that never finished is undone first (never over content
        // written since) or, while its process may still run, the open is refused.
        // The installation that relocated its data here confirms its own relocation (see settleDataRootRelocationBeforeOpen).
        const opened = await loadCommittedGlobalStatus(context);
        const root = getPaths().globalStoragePath;
        const publishedRelocationId = opened.lastMigration && sameFsPath(opened.lastMigration.toPath, root) ? opened.lastMigration.relocationId : undefined;
        const settled = await settleDataRootRelocationBeforeOpen(root, {
          installation: context.globalStorageUri.fsPath, ...(publishedRelocationId ? { publishedRelocationId } : {})
        });
        if (settled.held) console.warn(`[LimCode] ${settled.held}`);
        if (settled.undone) {
          // What the undo left may no longer be LimCode data (e.g. a directory the relocation created).
          const status = await loadCommittedGlobalStatus(context);
          if (normalizeStatusDataRootPath(context, status.dataRootPath)) await assertDataRootAvailable(getPaths().globalStoragePath, status.dataRootId);
        }
        await recordDataRootIdentity(context);
        const runtimePlacement = await resolveVscodeWorkspaceRuntimePlacement(
          getPaths(),
          resolveVscodeWorkspaceRuntimeScope({
            workspaceFileUri: vscode.workspace.workspaceFile?.toString(),
            workspaceFolderUris: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.toString())
          })
        );
        const authority = createVscodeRootAuthority(runtimePlacement);
        // This installation's own relocation away from here that never switched its pointer moved nothing for it.
        const pending = opened.pendingRelocation;
        const unswitched = pending && sameFsPath(pending.sourceRootPath, root) ? { unswitchedRelocationId: pending.relocationId } : {};
        // Work a relocation carried away from this old directory: the user decides before the Runtime
        // opens, and it is all settled before anything could run it (convergence and recovery are
        // held until then); otherwise the Runtime closes again and the open fails.
        const product = await openSettlingRelocatedWork(runtimePlacement, context.globalStorageUri.fsPath, (holdForRelocatedWork) =>
          // Root preparation and Runtime open share one short maintenance claim with the database
          // worker-ready + Host liveness registration, so a peer open or reset cannot interleave.
          withRuntimeMaintenance(authority.expectedPaths(), async () => {
            options.signal?.throwIfAborted();
            const rootPreparation = await new VscodeReliableKernelCutoverCoordinator(
              authority,
              runtimePlacement.runtimeScopeRootPath
            ).ensureCurrentRoot();
            if (rootPreparation.epochMigrationBackupPath) {
              console.info(
                `[LimCode] 已将第 ${rootPreparation.epochMigratedFrom} 代运行数据无损升级到第 ${RUNTIME_KERNEL_EPOCH} 代；`
                + `升级前 SQLite 备份：${rootPreparation.epochMigrationBackupPath}。`
              );
            }
            await completeVscodeRuntimeDataSetSelection(getPaths());
            const opened = await VscodeReliableKernelProductRuntime.open(context, {
              authority, runtimePlacement, holdForRelocatedWork,
              onConfigurationChanged: async () => {
                await facade?.commandRouter.refreshConfiguration();
                if (facade && !facade.disposed) {
                  facade.invalidateHistoryPageDedup();
                  facade.historyEmitter?.fire();
                }
              }
            });
            openedProduct = opened;
            // From its Host liveness on, other windows' maintenance sees this window as opening (busy)
            // until its participant starts answering (extension.ts), never as an older version.
            openingMaintenanceRegistration = await registerExclusiveMaintenanceParticipant(
              createRuntimeRootPaths(runtimePlacement.runtimeDataRootPath), opened.application.database.hostBootId, { opening: true }
            ).catch((error: unknown) => {
              console.warn('[LimCode] 无法登记本窗口正在打开。', error);
              return undefined;
            });
            return opened;
          }, wait), unswitched);
        facade = new VscodeReliableKernelApplicationFacade(
          context, product, pinnedDataRootPaths(context, runtimePlacement.configurationRootPath), runtimePlacement,
          { openingMaintenanceRegistration, onRuntimeFailure: options.onRuntimeFailure }
        );
        facade.trackActiveProjectFolder();
        return facade;
      }, undefined, wait);
    } catch (error) {
      if (facade) {
        await facade.dispose().catch(() => undefined);
      } else if (openedProduct) {
        await openingMaintenanceRegistration?.markLeaving().catch(() => undefined);
        let closed = false;
        try {
          await openedProduct.close();
          closed = true;
        } catch {
          // Keep the opening participant marked leaving if closing the Runtime failed; never
          // unregister while the Host may still be live.
        }
        if (closed) await openingMaintenanceRegistration?.unregister().catch(() => undefined);
      } else if (openingMaintenanceRegistration) {
        await openingMaintenanceRegistration.markLeaving().catch(() => undefined);
        await openingMaintenanceRegistration.unregister().catch(() => undefined);
      }
      throw error;
    }
  }

  /** Starts the history/watcher hydration after VS Code surfaces have been registered. */
  public startHydration(): Promise<void> {
    this.requireOpen();
    if (this.hydration) return this.hydration;
    const task = (async () => {
      // Baseline external writer state before the initial history snapshot. A racing commit is then
      // discovered by the watcher instead of being lost between initialization and polling.
      await this.externalHistoryWatcher.start();
      if (this.disposed) return;
      await this.refreshConversationHistory({ notifyListeners: false });
      if (this.disposed) return;
      await this.refreshInteractionAttention();
      if (this.disposed) return;
      // A window frozen for a data-directory operation creates nothing; it reloads afterwards.
      if (this.historyEntries.length === 0 && !this.writeGate.frozen) await this.createConversation();
    })();
    this.hydration = task;
    // Lazy callers may only need a scoped page and intentionally do not await the global cache
    // hydration. Keep a failure observed while preserving the rejecting Promise for commands that
    // require the complete history cache; clearing this.hydration lets later callers retry.
    void task.catch((error) => {
      if (this.hydration === task) this.hydration = undefined;
      if (!this.disposed) console.error('[LimCode] Conversation history hydration failed.', error);
    });
    return task;
  }

  public startRuntimeRecovery(): ReturnType<VscodeReliableKernelProductRuntime['startRecovery']> {
    this.requireOpen();
    return this.product.startRecovery();
  }

  public createConversation(options: { projectFolderUri?: string } = {}): Promise<string> {
    return this.write(() => this.createConversationNow(options));
  }

  private async createConversationNow(options: { projectFolderUri?: string }): Promise<string> {
    this.requireOpen();
    const conversationId = runtimeId('conversation');
    const agent = await this.product.configuration.resolveAgent({ agentType: 'main' });
    const now = new Date().toISOString();
    const projectFolder = this.resolveProjectFolderForNewConversation(options.projectFolderUri);
    // The new Conversation is owned only for this write; passive views do not keep the writer.
    // The owner idle-releases once the transaction and pending-work probe complete.
    await this.product.application.database.conversationOwners.run(conversationId, async () => {
      await this.product.application.database.transaction([
        DOMAIN_REPOSITORIES.domain('Conversation').insert({
          id: conversationId,
          title: DEFAULT_CONVERSATION_TITLE,
          status: 'active',
          created_at: now,
          updated_at: now
        }),
        emptyConversationContextHandleStateStep(conversationId, now),
        DOMAIN_REPOSITORIES.domain('AgentConversationLink').insert({
          id: runtimeId('agent_conversation_link'),
          conversation_id: conversationId,
          agent_id: agent.agentId,
          role: 'default',
          created_at: now,
          updated_at: now
        }),
        ...(projectFolder
          ? projectFolderAssignmentSteps({
              conversationId,
              folder: { uri: projectFolder.uri.toString(), name: projectFolder.name },
              now
            })
          : [])
      ]);
      const createdMs = timestampMs(now);
      this.upsertLightweightHistoryEntry({
        id: conversationId,
        title: DEFAULT_CONVERSATION_TITLE,
        preview: '',
        previewState: 'empty',
        messageCount: 0,
        status: 'empty',
        createdAt: createdMs,
        updatedAt: createdMs,
        ...(projectFolder ? {
          projectFolderUri: projectFolder.uri.toString(),
          projectName: projectFolder.name
        } : {}),
        isRunning: false
      });
      if (!this.disposed) this.historyEmitter?.fire();
    });
    this.historyRevealEmitter?.fire({
      conversationId,
      ...(projectFolder ? { projectFolderUri: projectFolder.uri.toString() } : {})
    });
    return conversationId;
  }

  public forkConversation(request: ConversationForkPayload): Promise<ConversationForkResult> {
    return this.write(() => this.forkConversationNow(request));
  }

  private async forkConversationNow(request: ConversationForkPayload): Promise<ConversationForkResult> {
    this.requireOpen();
    const result = await this.conversationLifecycle().fork({
      sourceConversationId: request.sourceConversationId,
      messageId: request.messageId,
      expectedRevisionId: request.expectedRevisionId,
      commandId: requireText(request.command?.commandId, 'Conversation fork commandId')
    });
    const forkedRow = await this.maybeRow('Conversation', result.conversationId);
    if (forkedRow) {
      const title = typeof forkedRow.title === 'string' ? forkedRow.title : '';
      const createdMs = timestampMs(forkedRow.created_at);
      const updatedMs = timestampMs(forkedRow.updated_at) || createdMs;
      this.upsertLightweightHistoryEntry({
        id: result.conversationId,
        title: displayConversationTitle({ id: result.conversationId, title }),
        preview: '',
        previewState: 'pending',
        messageCount: 0,
        status: 'empty',
        createdAt: createdMs,
        updatedAt: updatedMs,
        isRunning: false
      });
    }
    if (!this.disposed) this.historyEmitter?.fire();
    await this.revealConversationHistoryTop(result.conversationId);
    return result;
  }

  /**
   * Tells the sidebar this window just created, forked or refreshed a Conversation (which now heads
   * the history order), with its primary project for scoping.
   */
  private async revealConversationHistoryTop(conversationId: string): Promise<void> {
    try {
      const [link] = await this.list('ConversationProjectLink', { conversation_id: conversationId, role: 'primary' }, 1);
      const project = link ? await this.maybeRow('ProjectContext', requireText(link.project_context_id, 'ConversationProjectLink.project_context_id')) : null;
      if (this.disposed) return;
      this.historyRevealEmitter?.fire({
        conversationId,
        ...(project ? { projectFolderUri: requireText(project.uri, 'ProjectContext.uri') } : {})
      });
    } catch (error) {
      console.warn('[LimCode] Failed to reveal the acted-on Conversation in history.', error);
    }
  }

  /**
   * A sidebar command on one Conversation (rename, stop). When one of its commits refreshed the
   * Conversation's row, the sidebar is told to show the first history page before the command
   * resolves: the sidebar re-reads its page right after, and must not re-read the page it left.
   */
  private async revealingConversationRefresh<T>(conversationId: string, command: () => Promise<T>): Promise<T> {
    let revealed: Promise<void> | undefined;
    const stop = watchConversationRefresh(this.product.application.database, conversationId, () => {
      revealed = this.revealConversationHistoryTop(conversationId);
    });
    try {
      return await command();
    } finally {
      stop();
      await revealed;
    }
  }

  /** The stateless lifecycle service shared with model tools; it never posts to a webview. */
  private conversationLifecycle(): ReliableConversationLifecycle {
    return new ReliableConversationLifecycle(this.product);
  }

  public waitUntilHydrated(): Promise<void> {
    return this.startHydration();
  }

  public async conversationExists(conversationId: string): Promise<boolean> {
    this.requireOpen();
    return !!await this.maybeRow('Conversation', conversationId);
  }

  /** Passive views may recover a definitely dead owner, but never hold ownership themselves. */
  public recoverConversation(conversationId: string): Promise<ConversationRecoveryResult> {
    this.requireOpen();
    return this.product.recoverConversation(conversationId);
  }

  public getConversationDisplayTitle(conversationId: string | undefined): string {
    if (!conversationId) return DEFAULT_CONVERSATION_TITLE;
    const entry = this.historyEntries?.find((candidate) => candidate.id === conversationId);
    const title = entry?.title ?? this.conversationTitleById?.get(conversationId);
    return displayConversationTitle({ id: conversationId, title });
  }

  public async getConversationProjectFolderUri(conversationId: string): Promise<string | undefined> {
    const normalized = conversationId.trim();
    if (!normalized || this.isClosedOrFailed()) return undefined;
    const project = await projectFolderForConversation(this.product.application.database, normalized);
    return project?.uri;
  }

  public renameConversationTitle(conversationId: string, title: string): Promise<boolean> {
    return this.write(() => this.renameConversationTitleNow(conversationId, title));
  }

  private async renameConversationTitleNow(conversationId: string, title: string): Promise<boolean> {
    this.requireOpen();
    return this.revealingConversationRefresh(conversationId, async () => {
      const existing = await this.maybeRow('Conversation', conversationId);
      if (!existing) return false;
      const normalized = title.trim();
      if (!normalized) throw new TypeError('Conversation 标题不能为空。');
      const now = new Date().toISOString();
      await this.product.application.database.transaction([
        DOMAIN_REPOSITORIES.domain('Conversation').update(conversationId, {
          title: normalized,
          updated_at: now
        })
      ]);
      this.rememberConversationTitle(conversationId, normalized, timestampMs(now));
      if (!this.disposed) this.historyEmitter?.fire();
      return true;
    });
  }

  /**
   * Stops the work of the Conversation and its Subagent tree, then deletes it
   * (conversationDeleteCommand). While work is being stopped a progress notification is shown; work
   * that does not stop in time leaves the Conversation in place (ConversationDeleteIncompleteError).
   */
  public deleteConversation(conversationId: string): Promise<string[] | null> {
    return this.write(() => this.deleteConversationNow(conversationId));
  }

  private async deleteConversationNow(conversationId: string): Promise<string[] | null> {
    this.requireOpen();
    let finishProgress: (() => void) | undefined;
    const progressDone = new Promise<void>((resolve) => { finishProgress = resolve; });
    let report: ((message: string) => void) | undefined;
    let latestMessage = '';
    try {
      const application = this.product.application;
      const deleted = await stopAndDeleteConversation({
        application,
        conversations: this.product.conversations,
        childAgents: this.product.childAgents,
        // Beside the merge ledger of this data directory: no later merge of an older copy brings them back.
        recordDeleted: (conversationIds) => recordRuntimeDeletedConversations(
          this.runtimePlacement.configurationRootPath, application.database.binding, conversationIds
        )
      }, {
        conversationId,
        requestId: randomUUID(),
        // One notification while the command waits; its text follows what it waits for.
        onProgress: (progress) => {
          latestMessage = progress.message;
          if (report) {
            report(progress.message);
            return;
          }
          report = () => undefined;
          void vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: EXTENSION_BRAND
          }, (notification) => {
            report = (message) => notification.report({ message });
            notification.report({ message: latestMessage });
            return progressDone;
          });
        }
      });
      if (!deleted) return null;
      if (deleted.deletionRecordError) {
        void vscode.window.showWarningMessage(`${EXTENSION_BRAND}：对话已删除，但没能记下删除记录，以后合并旧拷贝时这些对话可能会回来。`
          + `（${deleted.deletionRecordError}）`);
      }
      for (const deletedId of deleted.deletedConversationIds) {
        this.forgetConversationCache(deletedId);
      }
      if (!this.disposed) this.historyEmitter?.fire();
      return deleted.deletedConversationIds;
    } finally {
      finishProgress?.();
    }
  }

  public abortConversation(
    conversationId: string,
    requestId: string,
    target: ConversationAbortTarget
  ): Promise<ConversationAbortResult> {
    return this.write(() => this.abortConversationNow(conversationId, requestId, target));
  }

  private async abortConversationNow(
    conversationId: string,
    requestId: string,
    target: ConversationAbortTarget
  ): Promise<ConversationAbortResult> {
    this.requireOpen();
    // A new stop request, or settling a Turn whose window exited, refreshes the Conversation.
    return this.revealingConversationRefresh(conversationId, () => this.abortConversationTurn(conversationId, requestId, target));
  }

  private async abortConversationTurn(
    conversationId: string,
    requestId: string,
    target: ConversationAbortTarget
  ): Promise<ConversationAbortResult> {
    // A stop is a fenced durable request, not a second writer for the peer-owned Turn.
    const turnId = requireText(target.turnId, 'abort target Turn.id');
    const expectedLeaseGeneration = requireDecimal(target.leaseGeneration, 'abort target lease generation');
    const turn = await this.maybeRow('Turn', turnId);
    if (!turn || turn.conversation_id !== conversationId) {
      return { status: 'stale', reason: 'target_turn_not_current', turnId };
    }
    if (turn.status === 'terminated') {
      return { status: 'already_satisfied', reason: 'target_turn_already_terminal', turnId };
    }
    if (turn.status !== 'active') return { status: 'stale', reason: 'target_turn_not_active', turnId };
    const leases = await this.list('ExecutionLease', { turn_id: turnId }, 2);
    if (leases.length !== 1 || requireBigInt(leases[0].generation, 'ExecutionLease.generation') !== BigInt(expectedLeaseGeneration)) {
      return { status: 'stale', reason: 'lease_generation_replaced', turnId };
    }
    try {
      const childMemberships = await this.list('ChildExecutionTurnLink', { turn_id: turnId }, 2);
      if (childMemberships.length > 1) throw new Error('Turn 存在多个 ChildExecution 调度归属。');
      if (childMemberships[0]) {
        const interrupted = await this.product.childAgents.interruptSubtree({
          sourceKey: `sidebar-child-interrupt:${requestId}`,
          childExecutionId: requireText(
            childMemberships[0].child_execution_id,
            'ChildExecutionTurnLink.child_execution_id'
          ),
          reason: '用户从侧栏请求递归终止当前子 Agent。'
        }, { userStop: true });
        if (interrupted?.executingWindowAlive) {
          void vscode.window.showInformationMessage(`${EXTENSION_BRAND}：${STOP_WAITS_FOR_EXECUTING_WINDOW_MESSAGE}`);
        }
      } else {
        const interrupted = await this.product.conversations.interrupt({
          commandId: requestId,
          conversationId,
          turnId,
          expectedLeaseGeneration,
          reason: '用户从侧栏请求终止当前 Conversation。'
        });
        if (interrupted?.executingWindowAlive) {
          void vscode.window.showInformationMessage(`${EXTENSION_BRAND}：${STOP_WAITS_FOR_EXECUTING_WINDOW_MESSAGE}`);
        }
      }
      return { status: 'committed', turnId };
    } catch (error) {
      const turn = await this.maybeRow('Turn', turnId);
      if (turn?.status === 'terminated') {
        return { status: 'already_satisfied', reason: 'target_turn_already_terminal', turnId };
      }
      throw error;
    }
  }

  public getConversationHistoryEntries(): SidebarConversationHistoryEntry[] {
    return (this.historyEntries ?? []).map((entry) => ({ ...entry }));
  }

  public async getConversationHistoryPage(input: {
    scopeKind: SidebarHistoryScopeKind;
    projectFolderUri?: string;
    cursor?: string;
    limit?: number;
  }): Promise<ConversationHistoryPageRecord> {
    // Start global cache/watcher hydration, but let the requested visible page take its own bounded
    // read path immediately. Waiting for the all-conversation page here serialized two projections
    // (and up to two batches of CAS preview reads) before the sidebar could paint its first page.
    void this.startHydration().catch(() => undefined);
    const scope = this.resolveHistoryScope(input.scopeKind, input.projectFolderUri);
    const limit = normalizePageSize(input.limit);
    const page = await this.queryConversationHistoryPage(scope, input.cursor, limit);
    this.mergeHistoryCache(page.entries, page.originLinks);
    return page;
  }

  public getCurrentProjectHistoryScope(): ConversationHistoryScope {
    const folder = this.currentWorkspaceFolder();
    return folder ? { kind: 'project', folderUri: folder.uri.toString() } : { kind: 'all' };
  }

  public getProjectFolderCandidates(): ProjectFolderCandidateRecord[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder, index) => ({
      uri: folder.uri.toString(),
      name: folder.name,
      index
    }));
  }

  public getStorageRootUri(): vscode.Uri {
    return resolveDataRootUri(this.context);
  }

  public async refreshGlobalSettings(section: GlobalSettingsSection): Promise<void> {
    this.requireOpen();
    await this.commandRouter.refreshGlobalSettings(section);
    if (section === 'common') this.warnIfDataRootMoved();
  }

  /**
   * Another window switched the data-root pointer while this one still runs on the old directory
   * (e.g. back to the old directory while this one was unreachable): configuration paths are pinned
   * and refuse (pinnedDataRootPaths), and the user is asked once to reload.
   */
  private warnIfDataRootMoved(): void {
    if (this.dataRootMovedWarned || this.disposed) return;
    const current = resolveDataRootUri(this.context).fsPath;
    if (sameFsPath(current, this.runtimePlacement.configurationRootPath)) return;
    this.dataRootMovedWarned = true;
    void vscode.window.showWarningMessage(
      `${EXTENSION_BRAND} 数据目录已在其它窗口切换到 ${current}。本窗口仍在使用原来的目录，设置暂时不能修改，请重载窗口。`,
      '重载窗口'
    ).then((choice) => {
      if (choice) void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  }

  public resetDevelopmentData(): Promise<StorageDataResetResult> {
    return this.write(() => this.resetDevelopmentDataNow());
  }

  private async resetDevelopmentDataNow(): Promise<StorageDataResetResult> {
    this.requireOpen();
    const storageRoot = this.runtimePlacement.runtimeScopeRootPath;

    const authority = createVscodeRootAuthority(this.runtimePlacement);
    const controlRootName = path.basename(path.dirname(authority.expectedPaths().rootPointerPath));
    // Lock order matches open: data-root admission first, scope maintenance inside. An opening
    // Host holds admission while waiting on the scope claim, so taking them in the same order
    // here cannot deadlock; reverse order could.
    return withRuntimeDataRootAdmission(this.runtimePlacement.configurationRootPath, () =>
      withRuntimeMaintenance(authority.expectedPaths(), async () => {
        // Peer windows on this data root must close before this Host stops its own writers. The
        // preflight exempts only this Host's own liveness record and never steals a live/unknown peer.
        await assertRuntimeHostsOffline(authority.expectedPaths(), this.product.application.database.hostBootId);
        this.unsubscribeCommit?.();
        this.unsubscribeCommit = undefined;
        this.unsubscribeSteering?.();
        this.unsubscribeSteering = undefined;
        const opening = await this.markOpeningRegistrationLeaving();
        await this.closeProduct();
        if (opening) await opening.unregister().catch(() => undefined);
        // The gated archive/reinitialize rechecks (without exemption) that every Host, including
        // this one, has deregistered before mutating the control root.
        const archive = await archiveCurrentRuntimeRootForReset(authority, storageRoot);
        await new VscodeReliableKernelCutoverCoordinator(authority, storageRoot).ensureCurrentRoot();
        return {
          dataRootPath: storageRoot,
          epoch: RUNTIME_KERNEL_EPOCH,
          archivedEntries: archive.archived ? [controlRootName] : [],
          ...(archive.backupPath ? { backupPath: archive.backupPath } : {})
        };
      })
    );
  }

  public async inspectReliability(conversationId?: string): Promise<unknown> {
    this.requireOpen();
    const database = await this.product.application.database.inspect();
    return {
      runtime: {
        dataSetId: this.product.application.database.binding.dataSetId,
        rootInstanceId: this.product.application.database.binding.rootInstanceId,
        rootGeneration: this.product.application.database.binding.rootGeneration,
        pointerRevision: this.product.application.database.binding.pointerRevision,
        runtimeKernelEpoch: this.product.application.database.binding.runtimeKernelEpoch
      },
      database,
      // Metadata only: ContentObject records per type from the worker's covering-index aggregate. A
      // failed aggregate is reported in its place; the rest of the diagnostics is still shown.
      contentUsage: await this.product.application.database.contentUsage().then(summarizeRuntimeContentUsage).catch((error: unknown) => ({
        unavailable: '按类型统计正文失败', detail: error instanceof Error ? error.message : String(error)
      })),
      recovery: this.product.recoveryState(),
      diagnostics: await this.product.diagnostics.inspect({ scopeId: conversationId, limit: 200 }),
      ...(conversationId ? {
        conversation: await this.maybeRow('Conversation', conversationId),
        activeLeases: await this.list('ExecutionLease', { conversation_id: conversationId }, 10),
        turns: await this.list('Turn', { conversation_id: conversationId }, 200)
      } : {})
    };
  }

  public attachWebview(webview: vscode.Webview, meta: WebviewClientMeta = { kind: 'unknown' }): BridgeClientId {
    this.requireOpen();
    const clientId = this.product.application.webviewFeed.attach(webview, meta);
    this.webviews.set(clientId, webview);
    if (meta.conversationId?.trim()) this.webviewConversationIds.set(clientId, meta.conversationId.trim());
    return clientId;
  }

  public setWebviewVisible(clientId: BridgeClientId, visible: boolean): void {
    this.product.application.webviewFeed.setVisible(clientId, visible);
  }

  public detachWebview(clientId: BridgeClientId): void {
    this.commandRouter.detachClient(clientId);
    this.webviews.delete(clientId);
    this.webviewConversationIds.delete(clientId);
    this.product.application.webviewFeed.detach(clientId);
  }

  public handleWebviewMessage(clientId: BridgeClientId, message: WebviewToExtensionMessage): void {
    const webview = this.webviews.get(clientId);
    if (!webview) return;
    if ((this.runtimeFailure || this.disposed || this.productClosing || this.productClosed)
      && message.type !== BridgeMessageType.Ping
      && message.type !== BridgeMessageType.GlobalSettingsActivity
      && message.type !== BridgeMessageType.GlobalSettingsFlushResult) {
      // Existing save-barrier acknowledgements may finish while the Runtime closes. Ready/resync
      // and business requests must not start new work, including configuration-only writers.
      if (this.runtimeFailure) {
        this.commandRouter.beginClose();
        this.broadcast({
          id: randomUUID(),
          type: BridgeMessageType.Error,
          channel: 'control',
          correlationId: message.id,
          payload: {
            code: 'runtime_unavailable',
            requestType: message.type,
            message: this.runtimeFailureMessage(this.runtimeFailure)
          }
        }, clientId);
        return;
      }
      this.commandRouter.rejectClosed(clientId, webview, message);
      return;
    }
    this.commandRouter.handle(clientId, webview, message);
  }

  public handleReliableKernelControl(clientId: BridgeClientId, message: unknown): Promise<boolean> {
    if (this.runtimeFailure) {
      if (this.webviews.has(clientId)) {
        this.broadcast({
          id: randomUUID(),
          type: BridgeMessageType.Error,
          channel: 'control',
          payload: {
            code: 'runtime_unavailable',
            message: this.runtimeFailureMessage(this.runtimeFailure)
          }
        }, clientId);
      }
      return Promise.resolve(false);
    }
    return this.product.application.webviewFeed.handleControl(clientId, message);
  }

  /** Root and Host identity used by cooperative exclusive maintenance on the selected data set. */
  public exclusiveMaintenanceTarget(): { paths: RuntimeRootPaths; hostBootId: string } {
    this.requireOpen();
    return {
      paths: createRuntimeRootPaths(this.runtimePlacement.runtimeDataRootPath),
      hostBootId: this.product.application.database.hostBootId
    };
  }

  /**
   * True while a reload of this window would interrupt work: a write command still running (the
   * write gate's, e.g. 清理备份 checking or deleting), an ExecutionLease of this Host, a command or
   * run in progress (an activity pin), or any durable pending work of a conversation it owns —
   * queued input, undelivered deliveries and wakes, a pending answer delivery, background
   * processes. The owner manager keeps a conversation exactly while that probe reports work.
   * Frozen (freezeNewWork): only work that existed before the freeze counts — a write command
   * still running from before (and, since its effects cannot be told apart, the whole freeze once
   * one was), and the conversations owned then (what a view does meanwhile is not work). Leases
   * always count: while frozen none can start, so one is work from before.
   */
  public async hasOwnedExecution(): Promise<boolean> {
    this.requireOpen();
    const database = this.product.application.database;
    const frozen = this.writeGate.frozenBaseline();
    if (this.writeGate.writesInFlight || frozen?.writesRunning) return true;
    if ((await listAllDomainRows(database, 'ExecutionLease', { host_boot_id: database.hostBootId })).length > 0) return true;
    for (const { conversationId, pinned } of database.conversationOwners.ownedActivity()) {
      if (frozen && !frozen.conversationIds.has(conversationId)) continue;
      if (pinned || await database.hasConversationRuntimeWork(conversationId)) return true;
    }
    return false;
  }

  /** The configuration root this window's Runtime was opened under (data-directory commands). */
  public dataRootPath(): string {
    return this.runtimePlacement.configurationRootPath;
  }

  /**
   * The locks of an offline data-directory change, in the order open and reset take them: the
   * configuration admission, then the selected root's maintenance claim. Cooperative exclusive
   * maintenance calls this only for its short locked round (withLocks).
   */
  public withDataRootLocks<R>(body: () => Promise<R>): Promise<R> {
    this.requireOpen();
    const { paths } = this.exclusiveMaintenanceTarget();
    return withRuntimeDataRootAdmission(this.runtimePlacement.configurationRootPath, () => withRuntimeMaintenance(paths, body));
  }

  /**
   * Freezes this window before an exclusive data-directory change closes its Runtime, until the
   * returned undo (idempotent): every command that writes the Runtime or its configuration is
   * refused at its entry with “正在<activity>，完成后再操作。” (new messages, retries, edit-and-run,
   * compression, plan approval, rename, delete, settings…); views and reads go on and unsent input
   * stays in the composer. No Conversation is claimed for execution anew
   * (VscodeReliableKernelProductRuntime.freezeNewExecution), and only work that existed before the
   * freeze counts as this window's work (hasOwnedExecution). Synchronous, so nothing slips in between.
   */
  public freezeNewWork(activity: string): () => void {
    this.requireOpen();
    const owned = this.product.application.database.conversationOwners.ownedActivity().map(({ conversationId }) => conversationId);
    const thawWrites = this.writeGate.freeze(activity, owned);
    const thawExecution = this.product.freezeNewExecution(owned);
    return () => {
      thawExecution();
      thawWrites();
    };
  }

  /**
   * A write command entering here (the sidebar, a panel, a command): refused while frozen, with
   * the reason shown, since those callers only log a failure.
   */
  private write<T>(operation: () => Promise<T>): Promise<T> {
    return this.writeGate.run(operation).catch((error: unknown) => {
      if (isRuntimeWritesFrozenError(error)) void vscode.window.showWarningMessage(`${EXTENSION_BRAND}：${error.message}`);
      throw error;
    });
  }

  /** Releases the temporary `{ opening: true }` registration handle once extension.ts starts the full participant. */
  public handoffOpeningMaintenanceRegistration(): void {
    this.openingMaintenanceRegistration = undefined;
  }

  public isClosedOrFailed(): boolean {
    return Boolean(this.runtimeFailure || this.disposed || this.productClosing || this.productClosed);
  }

  private async markOpeningRegistrationLeaving(): Promise<ExclusiveMaintenanceRegistration | undefined> {
    const opening = this.openingMaintenanceRegistration;
    this.openingMaintenanceRegistration = undefined;
    if (opening) await opening.markLeaving().catch(() => undefined);
    return opening;
  }

  /** Closes this window's Runtime before an offline data-directory change; the window reloads afterwards. */
  public async closeRuntime(): Promise<void> {
    await this.dispose();
  }

  /** One Webview client only (e.g. the confirmation of a data-directory command); false when it is gone. */
  public postToWebview(clientId: BridgeClientId, message: ExtensionToWebviewMessage): boolean {
    if (this.disposed || !this.webviews.has(clientId)) return false;
    this.broadcast(message, clientId);
    return true;
  }

  public async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      if (this.historyRefreshTimer !== undefined) clearTimeout(this.historyRefreshTimer);
      this.historyRefreshTimer = undefined;
      if (this.interactionAttentionRefreshTimer !== undefined) clearTimeout(this.interactionAttentionRefreshTimer);
      this.interactionAttentionRefreshTimer = undefined;
      this.interactionAttentionNotifier.clear();
      this.unsubscribeDatabaseClose?.();
      this.unsubscribeDatabaseClose = undefined;
      this.unsubscribeCommit?.();
      this.unsubscribeCommit = undefined;
      this.unsubscribeSteering?.();
      this.unsubscribeSteering = undefined;
      this.activeEditorSubscription?.dispose();
      this.activeEditorSubscription = undefined;
      this.externalHistoryWatcher.cancel();
      this.historyContentReader?.clear();
      this.historyContentReader = undefined;
      this.historyPageInFlight?.clear();
      this.conversationTitleById?.clear();
      this.historyPreviewByRevisionId.clear();
      this.historyTitleByRevisionId.clear();
      // Host handoff must not wait behind a projection read which the old Host no longer needs.
      // Closing the product below rejects/settles ordinary database work; keep rejection observed.
      void this.hydration?.catch(() => undefined);
      void this.historyRefresh?.catch(() => undefined);
      void this.historyRefreshPending?.promise.catch(() => undefined);
      void this.interactionAttentionRefresh?.catch(() => undefined);
      void this.interactionAttentionRefreshPending?.promise.catch(() => undefined);
      for (const clientId of [...this.webviews.keys()]) this.detachWebview(clientId);
      this.historyEmitter?.dispose();
      this.historyRevealEmitter?.dispose();
    }
    const opening = await this.markOpeningRegistrationLeaving();
    await this.closeProduct();
    if (opening) await opening.unregister().catch(() => undefined);
  }

  private closeProduct(): Promise<void> {
    this.productClosing = true;
    this.commandRouter.beginClose();
    if (this.productClosed) return Promise.resolve();
    if (this.productCloseAttempt) return this.productCloseAttempt;
    const attempt = this.product.close().then(() => { this.productClosed = true; });
    this.productCloseAttempt = attempt;
    void attempt.finally(() => {
      if (this.productCloseAttempt === attempt) this.productCloseAttempt = undefined;
    }).catch(() => undefined);
    return attempt;
  }

  private invalidateHistoryPageDedup(): void {
    this.historyMutationGeneration = (this.historyMutationGeneration ?? 0) + 1;
    this.historyPageInFlight?.clear();
  }

  private onRuntimeCommit(commit: RuntimeCommitResult): void {
    if (this.disposed) return;
    this.invalidateHistoryPageDedup();
    if (!commit.observedExternal && commit.changes.some(change => change.domain === 'TurnTermination')) {
      void completedMainTasks(this.product.application.database, commit).then(completed => {
        if (this.disposed || this.productClosing) return;
        for (const payload of completed) this.product.application.webviewFeed.postToConversation(payload.conversationId, {
          id: randomUUID(), type: BridgeMessageType.TaskCompleted, channel: 'control', payload
        });
      }).catch(error => console.warn('[LimCode] 任务完成提示音通知失败。', error));
    }
    const leaseAcquired = this.interactionLeaseEdges.observe(commit);
    if (leaseAcquired || runtimeCommitNeedsInteractionAttention(commit)) this.scheduleInteractionAttentionRefresh();
    this.applyConversationCommitChanges(commit);
    const historyLeaseChanged = this.observeHistoryLeaseChanges(commit);
    if (!historyLeaseChanged && !commit.changes.some((change) => [
      'Conversation',
      'Turn',
      'Message',
      'ConversationOriginLink',
      'AgentConversationLink',
      'ProjectContext',
      'ConversationProjectLink',
      'ChildExecution',
      'ChildExecutionActiveTurnLink',
      'AnswerBridge',
      'RuntimeInboxItem',
      'RuntimeDelivery',
      'RuntimeDeliveryWake',
      // markInputHandled() advances only these two domains. Observing both prevents the sidebar
      // from remaining on “等待主 Agent 接收” after the exact delivery input was consumed.
      'RuntimeDeliveryInputLink',
      'PendingTurnInput'
    ].includes(change.domain))) return;
    // Preserve the first deadline; sustained commits must not starve the sidebar.
    // Notify listeners directly so the visible sidebar fetches its own bounded page instead of
    // running a duplicate eager 50-conversation all-scope projection here every 25ms.
    if (this.historyRefreshTimer !== undefined) return;
    this.historyRefreshTimer = setTimeout(() => {
      this.historyRefreshTimer = undefined;
      if (!this.disposed) this.historyEmitter?.fire();
    }, 25);
  }

  private applyConversationCommitChanges(commit: Pick<RuntimeCommitResult, 'changes'>): void {
    for (const change of commit.changes) {
      if (change.domain !== 'Conversation') continue;
      if (change.kind === 'remove') {
        this.forgetConversationCache(change.id);
        continue;
      }
      const record = change.record;
      if (!record) continue;
      const title = typeof record.title === 'string' ? record.title : undefined;
      const updatedMs = timestampMs(record.updated_at);
      this.rememberConversationTitle(change.id, title, updatedMs || undefined);
    }
  }

  private rememberConversationTitle(conversationId: string, title: string | undefined, updatedAt?: number): void {
    const cache = (this.conversationTitleById ??= new Map<string, string>());
    if (title !== undefined) {
      if (!cache.has(conversationId) || hasExplicitConversationTitle(title, conversationId)) {
        cache.delete(conversationId);
        cache.set(conversationId, title);
        while (cache.size > HISTORY_CACHE_LIMIT * 2) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
    }
    if (!this.historyEntries?.length) return;
    const index = this.historyEntries.findIndex((entry) => entry.id === conversationId);
    if (index < 0) return;
    const current = this.historyEntries[index];
    const nextTitle = title !== undefined && hasExplicitConversationTitle(title, conversationId)
      ? displayConversationTitle({ id: conversationId, title })
      : current.title;
    const updated: SidebarConversationHistoryEntry = {
      ...current,
      title: nextTitle,
      ...(updatedAt && updatedAt > current.updatedAt ? { updatedAt } : {})
    };
    if (updatedAt && updatedAt > current.updatedAt && index > 0) {
      this.historyEntries.splice(index, 1);
      this.historyEntries.unshift(updated);
    } else {
      this.historyEntries[index] = updated;
    }
  }

  private upsertLightweightHistoryEntry(entry: SidebarConversationHistoryEntry): void {
    this.rememberConversationTitle(entry.id, entry.title, entry.updatedAt);
    this.historyEntries = [
      entry,
      ...(this.historyEntries ?? []).filter((candidate) => candidate.id !== entry.id)
    ].slice(0, HISTORY_CACHE_LIMIT);
  }

  private forgetConversationCache(conversationId: string): void {
    this.conversationTitleById?.delete(conversationId);
    if (this.historyEntries?.length) {
      this.historyEntries = this.historyEntries.filter((entry) => entry.id !== conversationId);
    }
    if (this.originLinks?.length) {
      this.originLinks = this.originLinks.filter((link) => link.conversationId !== conversationId);
    }
  }

  private observeHistoryLeaseChanges(commit: Pick<RuntimeCommitResult, 'changes'>): boolean {
    let changed = false;
    const nowMs = Date.now();
    for (const change of commit.changes) {
      if (change.domain !== 'ExecutionLease') continue;
      if (change.kind === 'remove') {
        if (this.historyLeaseSignatures.delete(change.id)) changed = true;
        else changed = true;
        continue;
      }
      const record = change.record;
      if (!record) {
        this.historyLeaseSignatures.delete(change.id);
        changed = true;
        continue;
      }
      const signature = `${String(record.host_boot_id)}\0${String(record.owner_id)}\0${String(record.generation)}`;
      const nextExpiresAtMs = Date.parse(String(record.expires_at ?? ''));
      const previous = this.historyLeaseSignatures.get(change.id);
      this.historyLeaseSignatures.set(change.id, {
        signature,
        expiresAtMs: Number.isFinite(nextExpiresAtMs) ? nextExpiresAtMs : 0
      });
      if (this.historyLeaseSignatures.size > HISTORY_CACHE_LIMIT) {
        const oldestKey = this.historyLeaseSignatures.keys().next().value;
        if (oldestKey !== undefined) this.historyLeaseSignatures.delete(oldestKey);
      }
      // Heartbeat renewals on an unexpired lease keep the same (host_boot_id, owner_id, generation)
      // and do not alter sidebar status.
      if (!previous || previous.signature !== signature || previous.expiresAtMs <= nowMs) {
        changed = true;
      }
    }
    return changed;
  }

  private scheduleInteractionAttentionRefresh(): void {
    if (this.disposed || this.interactionAttentionRefreshTimer !== undefined) return;
    this.interactionAttentionRefreshTimer = setTimeout(() => {
      this.interactionAttentionRefreshTimer = undefined;
      void this.refreshInteractionAttention().catch((error) => {
        console.warn('[LimCode] Pending user interaction refresh failed.', error);
      });
    }, INTERACTION_ATTENTION_REFRESH_DELAY_MS);
  }

  /** Only the Host holding the owner Turn's ExecutionLease announces a pending ASK/Plan. */
  private refreshInteractionAttention(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.interactionAttentionRefresh) {
      if (!this.interactionAttentionRefreshPending) {
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<void>((onResolve, onReject) => {
          resolve = onResolve;
          reject = onReject;
        });
        this.interactionAttentionRefreshPending = { promise, resolve, reject };
      }
      return this.interactionAttentionRefreshPending.promise;
    }
    this.interactionAttentionRefresh = this.readInteractionAttention().finally(() => {
      this.interactionAttentionRefresh = undefined;
      const pending = this.interactionAttentionRefreshPending;
      this.interactionAttentionRefreshPending = undefined;
      if (!pending) return;
      if (this.disposed) pending.resolve();
      // Hydration waits for this pass; ongoing ASK/Plan events keep refreshing independently.
      else void this.refreshInteractionAttention().then(pending.resolve, pending.reject);
    });
    return this.interactionAttentionRefresh;
  }

  private async readInteractionAttention(): Promise<void> {
    const database = this.product.application.database;
    const pending = await readPendingInteractionAttention(
      database,
      database.hostBootId,
      this.product.application.contentStore
    );
    if (this.disposed) return;
    this.interactionAttentionNotifier.synchronize(pending);
  }

  private refreshConversationHistory(options: { notifyListeners?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const notifyListeners = options.notifyListeners ?? true;
    if (this.historyRefresh) {
      // A commit may arrive while CAS-backed previews are still being read. Remember that edge so
      // the exact delivery/handled state cannot remain stuck at the older snapshot indefinitely.
      // These callers need the next read, not every later read caused by an ongoing event stream.
      if (!this.historyRefreshPending) {
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<void>((onResolve, onReject) => {
          resolve = onResolve;
          reject = onReject;
        });
        this.historyRefreshPending = { promise, resolve, reject, notifyListeners };
      } else if (notifyListeners) {
        this.historyRefreshPending.notifyListeners = true;
      }
      return this.historyRefreshPending.promise;
    }
    this.historyRefresh = this.readConversationHistory(notifyListeners).finally(() => {
      this.historyRefresh = undefined;
      const pending = this.historyRefreshPending;
      this.historyRefreshPending = undefined;
      if (!pending) return;
      if (this.disposed) pending.resolve();
      // Start the trailing read before releasing this pass, while allowing its caller to finish.
      else void this.refreshConversationHistory({ notifyListeners: pending.notifyListeners }).then(pending.resolve, pending.reject);
    });
    return this.historyRefresh;
  }

  private async readConversationHistory(notifyListeners = true): Promise<void> {
    const page = await this.queryConversationHistoryPage({ kind: 'all' }, undefined, DEFAULT_HISTORY_PAGE_SIZE);
    if (this.disposed) return;
    this.historyEntries = page.entries;
    this.originLinks = page.originLinks;
    const cache = (this.conversationTitleById ??= new Map<string, string>());
    for (const entry of page.entries) {
      cache.set(entry.id, entry.title);
    }
    if (notifyListeners) this.historyEmitter?.fire();
  }

  private async queryConversationHistoryPage(
    scope: ConversationHistoryScope,
    cursor: string | undefined,
    limit: number
  ): Promise<ConversationHistoryPageRecord> {
    const scopeKey = conversationHistoryScopeKey(scope);
    const dataSetKey = historyCursorDataSetKey(this.product.application.database.binding);
    const position = decodeHistoryPageCursor(cursor, scopeKey, limit, dataSetKey);
    const generation = this.historyMutationGeneration ?? 0;
    const flightKey = historyPageFlightKey(dataSetKey, scopeKey, limit, position);
    const inFlight = (this.historyPageInFlight ??= new Map());
    const existing = inFlight.get(flightKey);
    if (existing && existing.generation === generation) {
      return existing.promise.then(cloneConversationHistoryPage);
    }
    const promise = this.executeConversationHistoryPageQuery(scope, scopeKey, dataSetKey, limit, position)
      .finally(() => {
        if (inFlight.get(flightKey)?.promise === promise) inFlight.delete(flightKey);
      });
    inFlight.set(flightKey, { generation, promise });
    return promise.then(cloneConversationHistoryPage);
  }

  private async executeConversationHistoryPageQuery(
    scope: ConversationHistoryScope,
    scopeKey: string,
    dataSetKey: string,
    limit: number,
    position: HistoryPagePosition
  ): Promise<ConversationHistoryPageRecord> {
    // One bounded read: the worker positions the page by number against current facts and clamps
    // a page emptied by deletions to the current last page.
    const projection = await this.product.application.database.conversationHistoryProjection({
      scopeKind: scope.kind,
      ...(scope.kind === 'project' ? { projectFolderUri: scope.folderUri } : {}),
      limit,
      pageIndex: position.pageIndex,
      ...(position.boundary ? { boundary: position.boundary } : {})
    });
    const messageCounts = new Map(projection.messageSummaries.map((row) => [
      String(row.conversation_id),
      Number(row.message_count)
    ]));
    const explicitTitledConversationIds = new Set(
      projection.conversations
        .filter((row) => hasExplicitConversationTitle(String(row.title ?? ''), String(row.id)))
        .map((row) => String(row.id))
    );
    const neededTitleTargets = projection.titleTargets.filter(
      (target) => !explicitTitledConversationIds.has(target.conversationId)
    );
    const { titles: projectedTitles, previews } = await this.readConversationHistoryProjectionContent(
      neededTitleTargets, projection.previewTargets
    );
    const activeTurnByConversation = new Map(
      projection.turns.filter((row) => row.status === 'active').map((row) => [String(row.conversation_id), row])
    );
    const leaseByTurn = new Map(projection.leases.map((row) => [String(row.turn_id), row]));
    const agentNames = new Map((await this.product.configuration.agents()).map((agent) => [agent.id, agent.name]));
    const defaultAgentByConversation = new Map(projection.agentLinks
      .filter((row) => row.role === 'default')
      .map((row) => [String(row.conversation_id), String(row.agent_id)]));
    const projectContextById = new Map(projection.projectContexts.map((row) => [String(row.id), row]));
    const projectByConversation = new Map(projection.conversationProjectLinks
      .filter((row) => row.role === 'primary')
      .flatMap((row) => {
        const project = projectContextById.get(String(row.project_context_id));
        return project ? [[String(row.conversation_id), project] as const] : [];
      }));
    const entries = projection.conversations.map((row): SidebarConversationHistoryEntry => {
      const id = requireText(row.id, 'Conversation.id');
      const messageCount = messageCounts.get(id) ?? 0;
      const childProjection = projectChildConversationHistory(id, {
        turns: projection.turns,
        leases: projection.leases,
        childExecutions: projection.childExecutions,
        activeTurnLinks: projection.activeChildTurnLinks,
        answerBridges: projection.answerBridges,
        inboxItems: projection.inboxItems,
        deliveries: projection.deliveries,
        deliveryWakes: projection.deliveryWakes,
        deliveryInputLinks: projection.deliveryInputLinks
      });
      const activeTurn = activeTurnByConversation.get(id);
      const activeLease = activeTurn ? leaseByTurn.get(String(activeTurn.id)) : undefined;
      const running = childProjection?.isRunning ?? activeTurn !== undefined;
      const agentId = defaultAgentByConversation.get(id);
      const preview = previews.get(id);
      const projectedTitle = projectedTitles.get(id);
      const project = projectByConversation.get(id);
      return {
        id,
        title: displayConversationTitle({
          id,
          title: String(row.title),
          ...(projectedTitle ? {
            messages: [{
              role: 'user',
              content: { role: 'user', parts: [{ text: projectedTitle }] }
            }]
          } : {})
        }),
        preview: messageCount === 0 ? '' : preview ?? '消息内容暂不可用',
        ...(messageCount === 0
          ? { previewState: 'empty' as const }
          : preview === undefined ? { previewState: 'pending' as const } : {}),
        messageCount,
        status: messageCount > 0 ? 'final' : 'empty',
        createdAt: timestampMs(row.created_at),
        updatedAt: timestampMs(row.updated_at),
        ...(agentId && agentNames.get(agentId) ? { agentName: agentNames.get(agentId) } : {}),
        ...(project ? {
          projectFolderUri: requireText(project.uri, 'ProjectContext.uri'),
          projectName: requireText(project.name, 'ProjectContext.name')
        } : {}),
        isRunning: running,
        ...(running && activeTurn && activeLease ? {
          activeTurnId: requireText(activeTurn.id, 'Turn.id'),
          executionLeaseGeneration: requireBigInt(
            activeLease.generation,
            'ExecutionLease.generation'
          ).toString()
        } : {}),
        ...(childProjection ? { runState: childProjection.state } : running ? { runState: 'running' as const } : {}),
        ...(childProjection?.runStatusLabel
          ? { runStatusLabel: childProjection.runStatusLabel }
          : running ? { runStatusLabel: '执行中' } : {})
      };
    });
    const originLinks = projection.origins.map(conversationOriginLink);
    const pageIndex = projection.pageIndex;
    const firstSeed = projection.seedRows[0];
    const lastSeed = projection.seedRows.at(-1);
    const boundary = (kind: HistoryPageBoundary['kind'], row: DomainRow | undefined): HistoryPageBoundary | undefined =>
      row ? { kind, updatedAt: requireText(row.updated_at, 'Conversation.updated_at'), id: requireText(row.id, 'Conversation.id') } : undefined;
    const currentCursor = encodeHistoryPageCursor(scopeKey, limit, dataSetKey, {
      pageIndex,
      boundary: boundary('from', firstSeed)
    });
    const nextCursor = projection.hasMore
      ? encodeHistoryPageCursor(scopeKey, limit, dataSetKey, { pageIndex: pageIndex + 1, boundary: boundary('after', lastSeed) })
      : undefined;
    const previousCursor = pageIndex > 0
      ? encodeHistoryPageCursor(scopeKey, limit, dataSetKey, { pageIndex: pageIndex - 1, boundary: boundary('before', firstSeed) })
      : undefined;
    return {
      scope,
      entries,
      originLinks,
      pageInfo: {
        cursor: currentCursor,
        ...(nextCursor ? { nextCursor } : {}),
        ...(previousCursor ? { previousCursor } : {}),
        pageIndex,
        pageSize: limit,
        total: projection.total,
        hasNext: Boolean(nextCursor),
        hasPrevious: Boolean(previousCursor)
      }
    };
  }

  private async readConversationHistoryProjectionContent(
    titleTargets: Array<{ conversationId: string; revisionId: string; content: DomainRow }>,
    previewTargets: Array<{ conversationId: string; revisionId: string; content: DomainRow }>
  ): Promise<{ titles: Map<string, string>; previews: Map<string, string> }> {
    const titleIds = new Set(titleTargets.map(target => target.revisionId));
    const previewIds = new Set(previewTargets.map(target => target.revisionId));
    const targets = [...new Map([...titleTargets, ...previewTargets].map(target => [target.revisionId, target])).values()];
    const unresolved = targets.filter(target =>
      titleIds.has(target.revisionId) && !this.historyTitleByRevisionId.has(target.revisionId)
      || previewIds.has(target.revisionId) && !this.historyPreviewByRevisionId.has(target.revisionId)
    );
    const messageContents = this.historyContentReader ??= new ConversationHistoryContentReader(
      this.product.application.database, this.product.application.contentStore);
    const settled = await mapSettledWithBoundedConcurrency(
      unresolved,
      HISTORY_CONTENT_READ_CONCURRENCY,
      (target) => messageContents.read(target.content as ContentObjectMetadata)
    );
    settled.forEach((result, index) => {
      if (result.status !== 'fulfilled') return;
      const target = unresolved[index];
      if (!target) return;
      const presentation = result.value;
      if (presentation.preview !== undefined) this.historyPreviewByRevisionId.set(target.revisionId, presentation.preview);
      if (presentation.titleContent) this.historyTitleByRevisionId.set(target.revisionId, displayConversationTitle({
        id: target.conversationId,
        messages: [{ role: 'user', content: presentation.titleContent }]
      }));
    });
    while (this.historyPreviewByRevisionId.size > HISTORY_CACHE_LIMIT * 2) {
      const oldestRevisionId = this.historyPreviewByRevisionId.keys().next().value as string | undefined;
      if (!oldestRevisionId) break;
      this.historyPreviewByRevisionId.delete(oldestRevisionId);
    }
    while (this.historyTitleByRevisionId.size > HISTORY_CACHE_LIMIT * 2) {
      const oldestRevisionId = this.historyTitleByRevisionId.keys().next().value as string | undefined;
      if (!oldestRevisionId) break;
      this.historyTitleByRevisionId.delete(oldestRevisionId);
    }
    const project = (rows: typeof targets, cache: Map<string, string>): Map<string, string> => new Map(rows.flatMap(target => {
      const value = cache.get(target.revisionId);
      return value === undefined ? [] : [[target.conversationId, value] as const];
    }));
    return { titles: project(titleTargets, this.historyTitleByRevisionId), previews: project(previewTargets, this.historyPreviewByRevisionId) };
  }

  private mergeHistoryCache(
    entries: SidebarConversationHistoryEntry[],
    origins: ConversationOriginLinkRecord[]
  ): void {
    const cache = (this.conversationTitleById ??= new Map<string, string>());
    for (const entry of entries) {
      cache.delete(entry.id);
      cache.set(entry.id, entry.title);
    }
    while (cache.size > HISTORY_CACHE_LIMIT * 2) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    const entryIds = new Set(entries.map((entry) => entry.id));
    this.historyEntries = [
      ...entries.map((entry) => ({ ...entry })),
      ...(this.historyEntries ?? []).filter((entry) => !entryIds.has(entry.id))
    ].slice(0, HISTORY_CACHE_LIMIT);
    const originIds = new Set(origins.map((origin) => origin.id));
    this.originLinks = [
      ...origins.map((origin) => ({ ...origin })),
      ...(this.originLinks ?? []).filter((origin) => !originIds.has(origin.id))
    ].slice(0, HISTORY_CACHE_LIMIT * 2);
  }

  private resolveHistoryScope(kind: SidebarHistoryScopeKind, folderUri?: string): ConversationHistoryScope {
    if (kind === 'currentProject') return this.getCurrentProjectHistoryScope();
    if (kind === 'project' && folderUri?.trim()) {
      return { kind: 'project', folderUri: canonicalFolderUri(folderUri) };
    }
    if (kind === 'all') return { kind: 'all' };
    return { kind: 'unbound' };
  }

  private resolveProjectFolderForNewConversation(folderUriInput?: string): vscode.WorkspaceFolder | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folderUriInput?.trim()) {
      const folderUri = canonicalFolderUri(folderUriInput);
      const folder = folders.find((candidate) => candidate.uri.toString() === folderUri);
      if (!folder) throw new Error('新对话指定的项目不属于当前 VS Code 工作区。');
      return folder;
    }
    return this.currentWorkspaceFolder();
  }

  private currentWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
    const activeFolder = this.activeEditorWorkspaceFolder();
    if (activeFolder) return activeFolder;
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 1) return folders[0];
    // Multi-root with focus outside the editors (e.g. the chat panel): keep the folder the user
    // last edited in, instead of losing the current project and falling back to every conversation.
    const remembered = folders.find((folder) => folder.uri.toString() === this.lastActiveProjectFolderUri);
    if (remembered) return remembered;
    // Nothing edited yet in this window: fall back to the open text tabs, but only when they all
    // belong to one folder. Anything ambiguous keeps the every-conversation scope.
    return this.soleFolderAmongOpenTextTabs(folders);
  }

  /** Infers the folder from open text tabs; used when no editor was ever activated in this window. */
  private soleFolderAmongOpenTextTabs(folders: readonly vscode.WorkspaceFolder[]): vscode.WorkspaceFolder | undefined {
    const tabGroups = vscode.window.tabGroups as typeof vscode.window.tabGroups | undefined;
    const TabInputText = vscode.TabInputText as typeof vscode.TabInputText | undefined;
    if (!tabGroups || !TabInputText || folders.length === 0) return undefined;
    const folderUris = new Set<string>();
    for (const group of tabGroups.all) {
      for (const tab of group.tabs) {
        if (!(tab.input instanceof TabInputText)) continue;
        const folder = vscode.workspace.getWorkspaceFolder(tab.input.uri);
        if (folder) folderUris.add(folder.uri.toString());
      }
    }
    if (folderUris.size !== 1) return undefined;
    const [uri] = folderUris;
    return folders.find((folder) => folder.uri.toString() === uri);
  }

  /** Loads the remembered folder and follows the active editor; only the VS Code factory starts this. */
  private trackActiveProjectFolder(): void {
    this.lastActiveProjectFolderUri = this.context.workspaceState.get<string>(LAST_ACTIVE_PROJECT_FOLDER_URI_KEY);
    this.rememberActiveProjectFolder();
    this.activeEditorSubscription = vscode.window.onDidChangeActiveTextEditor(() => this.rememberActiveProjectFolder());
  }

  private activeEditorWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
    const activeDocument = vscode.window.activeTextEditor?.document.uri;
    return activeDocument ? vscode.workspace.getWorkspaceFolder(activeDocument) : undefined;
  }

  /** Remembers the active editor's folder so a multi-root window keeps a current project across sessions. */
  private rememberActiveProjectFolder(): void {
    const folder = this.activeEditorWorkspaceFolder();
    if (!folder) return;
    const uri = folder.uri.toString();
    if (uri === this.lastActiveProjectFolderUri) return;
    this.lastActiveProjectFolderUri = uri;
    void this.context.workspaceState.update(LAST_ACTIVE_PROJECT_FOLDER_URI_KEY, uri).then(undefined, (error) => {
      console.warn('[LimCode] Failed to remember the active project folder.', error);
    });
  }

  private async maybeRow(domain: string, id: string): Promise<DomainRow | null> {
    const snapshot = await this.product.application.database.snapshot([
      DOMAIN_REPOSITORIES.domain(domain).get(id)
    ]);
    const row = snapshot.snapshot[0];
    return row && !Array.isArray(row) ? row : null;
  }

  private async requireRow(domain: string, id: string): Promise<DomainRow> {
    const row = await this.maybeRow(domain, id);
    if (!row) throw new Error(`${domain} ${id} 不存在。`);
    return row;
  }

  private async list(domain: string, where: DomainRow, limit: number): Promise<DomainRow[]> {
    const snapshot = await this.product.application.database.snapshot([
      DOMAIN_REPOSITORIES.domain(domain).list({ where, limit })
    ]);
    return requireRows(snapshot.snapshot[0], `${domain} list`);
  }

  /** Every broadcast is a bridge message of the shared protocol, including its channel; `onlyClientId` narrows it to one client. */
  private broadcast(message: ExtensionToWebviewMessage, onlyClientId?: BridgeClientId): void {
    const plain = toStructuredClonePlainData(message, 'reliable configuration broadcast');
    for (const [clientId, webview] of this.webviews) {
      if (onlyClientId !== undefined && clientId !== onlyClientId) continue;
      void webview.postMessage(plain).then(undefined, (error) => {
        console.warn('[LimCode] Reliable configuration broadcast failed.', error);
      });
    }
  }

  private runtimeFailureMessage(error: Error): string {
    return `运行连接已停止：${error.message}。请重载窗口，未发送的输入会保留。`;
  }

  private onRuntimeFailure(error: Error): void {
    if (this.disposed || this.productClosing || this.runtimeFailure) return;
    this.runtimeFailure = error;
    this.commandRouter.beginClose();
    console.error('[LimCode] Runtime 已停止，首次故障：', error);
    this.externalHistoryWatcher.cancel();
    if (this.historyRefreshTimer) clearTimeout(this.historyRefreshTimer);
    if (this.interactionAttentionRefreshTimer) clearTimeout(this.interactionAttentionRefreshTimer);
    const message = this.runtimeFailureMessage(error);
    this.broadcast({ id: randomUUID(), type: BridgeMessageType.Error, channel: 'control',
      payload: { code: 'runtime_unavailable', message } });
    // Quiesce through the existing handoff. Mark maintenance participation leaving first and
    // unregister only after closeProduct() succeeds; failed cleanup stays leaving until reload.
    void (async () => {
      const opening = await this.markOpeningRegistrationLeaving();
      await Promise.resolve(this.runtimeFailureHooks?.beforeClose?.(error)).catch((hookError) => {
        console.warn('[LimCode] Runtime 故障前维护参与者退场失败。', hookError);
      });
      try {
        await this.closeProduct();
      } catch (closeError) {
        console.error('[LimCode] Runtime 故障收尾未完成。', closeError);
        return;
      }
      if (opening) await opening.unregister().catch(() => undefined);
      await Promise.resolve(this.runtimeFailureHooks?.afterClose?.(error)).catch((hookError) => {
        console.warn('[LimCode] Runtime 故障后维护参与者注销失败。', hookError);
      });
    })();
    void vscode.window.showErrorMessage(`${EXTENSION_BRAND}：${message}`, '重载窗口').then(async choice => {
      if (!choice) return;
      this.broadcast({ id: randomUUID(), type: BridgeMessageType.ComposerDraftSave, channel: 'control' });
      await new Promise(resolve => setTimeout(resolve, 250));
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  }

  private requireOpen(): void {
    if (this.runtimeFailure) throw this.runtimeFailure;
    if (this.disposed || this.productClosing || this.productClosed) throw new Error('可靠 ApplicationFacade 已关闭。');
  }
}

function runtimeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

function requireRows(value: DomainRow | DomainRow[] | null, label: string): DomainRow[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} 未返回数组。`);
  return value;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} 必须是非空字符串。`);
  return value.trim();
}

function requireBigInt(value: unknown, label: string): bigint {
  if (typeof value !== 'bigint') throw new TypeError(`${label} 必须保持 SQLite INTEGER。`);
  return value;
}

function requireDecimal(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError(`${label} 必须是正十进制整数。`);
  }
  return value;
}

function timestampMs(value: unknown): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizePageSize(value: number | undefined): number {
  if (!Number.isSafeInteger(value) || (value ?? 0) <= 0) return DEFAULT_HISTORY_PAGE_SIZE;
  return Math.min(200, value!);
}

function conversationHistoryScopeKey(scope: ConversationHistoryScope): string {
  return scope.kind === 'project' ? `project:${scope.folderUri}` : scope.kind;
}

function historyPageFlightKey(
  dataSetKey: string,
  scopeKey: string,
  limit: number,
  position: HistoryPagePosition
): string {
  if (position.pageIndex * limit <= HISTORY_EXACT_OFFSET_ROWS || !position.boundary) {
    return `${dataSetKey}\0${scopeKey}\0${limit}\0${position.pageIndex}`;
  }
  const { kind, updatedAt, id } = position.boundary;
  return `${dataSetKey}\0${scopeKey}\0${limit}\0${position.pageIndex}\0${kind}\0${updatedAt}\0${id}`;
}

function cloneConversationHistoryPage(page: ConversationHistoryPageRecord): ConversationHistoryPageRecord {
  return {
    scope: page.scope.kind === 'project' ? { ...page.scope } : page.scope,
    entries: page.entries.map((entry) => ({ ...entry })),
    originLinks: page.originLinks.map((link) => ({ ...link })),
    pageInfo: { ...page.pageInfo }
  };
}

interface HistoryPagePosition {
  pageIndex: number;
  boundary?: HistoryPageBoundary;
}

const FIRST_HISTORY_PAGE: HistoryPagePosition = { pageIndex: 0 };
const HISTORY_PAGE_BOUNDARY_KINDS: ReadonlySet<string> = new Set(['from', 'after', 'before']);

/**
 * History cursors name a page number plus the neighbouring (updated_at, id) key used only beyond
 * the exact page-number window. They are bound to the RootBinding identity: a cursor minted before a
 * data-set switch or root generation change starts again at the first page of the current data set.
 */
function historyCursorDataSetKey(binding: RootBinding): string {
  return `${binding.dataSetId}:${binding.rootInstanceId}:${binding.rootGeneration}`;
}

function encodeHistoryPageCursor(
  scopeKey: string,
  pageSize: number,
  dataSetKey: string,
  position: HistoryPagePosition
): string {
  return Buffer.from(JSON.stringify({
    kind: 'conversation-history-page',
    scopeKey,
    pageSize,
    dataSet: dataSetKey,
    pageIndex: position.pageIndex,
    ...(position.boundary ? { boundary: position.boundary } : {})
  }), 'utf8').toString('base64url');
}

function decodeHistoryPageCursor(
  cursor: string | undefined,
  scopeKey: string,
  pageSize: number,
  dataSetKey: string
): HistoryPagePosition {
  if (!cursor) return FIRST_HISTORY_PAGE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new TypeError('Conversation history cursor is malformed.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Conversation history cursor is malformed.');
  }
  const value = parsed as Record<string, unknown>;
  if (
    value.kind !== 'conversation-history-page'
    || value.scopeKey !== scopeKey
    || value.pageSize !== pageSize
    || typeof value.dataSet !== 'string'
    || !Number.isSafeInteger(value.pageIndex)
    || (value.pageIndex as number) < 0
  ) {
    throw new TypeError('Conversation history cursor does not match the requested tree page.');
  }
  if (value.dataSet !== dataSetKey) return FIRST_HISTORY_PAGE;
  return {
    pageIndex: value.pageIndex as number,
    ...(value.boundary === undefined ? {} : { boundary: decodeHistoryPageBoundary(value.boundary) })
  };
}

function decodeHistoryPageBoundary(value: unknown): HistoryPageBoundary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Conversation history cursor boundary is malformed.');
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.kind !== 'string' || !HISTORY_PAGE_BOUNDARY_KINDS.has(record.kind)
    || typeof record.updatedAt !== 'string' || !record.updatedAt
    || typeof record.id !== 'string' || !record.id
  ) {
    throw new TypeError('Conversation history cursor boundary is malformed.');
  }
  return { kind: record.kind as HistoryPageBoundary['kind'], updatedAt: record.updatedAt, id: record.id };
}

function conversationOriginLink(row: DomainRow): ConversationOriginLinkRecord {
  const createdAt = timestampMs(row.created_at);
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    originKind: row.source_tool_call_id ? 'agent' : 'user',
    ...(row.source_conversation_id ? { sourceConversationId: String(row.source_conversation_id) } : {}),
    ...(row.source_tool_call_id ? { sourceToolCallId: String(row.source_tool_call_id) } : {}),
    createdAt,
    updatedAt: createdAt
  };
}


function canonicalFolderUri(value: string): string {
  const text = requireText(value, 'projectFolderUri');
  try {
    return vscode.Uri.parse(text, true).toString();
  } catch {
    throw new TypeError('projectFolderUri 必须是有效的 URI。');
  }
}

/**
 * A custom data directory set by an earlier version has no recorded identity yet. Its first normal
 * open records one (under the configuration admission, right after the directory passed the
 * structure check), so from then on only this very directory is accepted (assertDataRootAvailable).
 * The pointer is only updated while it still names that directory.
 */
export async function recordDataRootIdentity(context: vscode.ExtensionContext): Promise<void> {
  const status = await loadCommittedGlobalStatus(context);
  if (!normalizeStatusDataRootPath(context, status.dataRootPath) || status.dataRootId) return;
  const dataRootId = await ensureDataRootIdentity(resolveDataRootUri(context, status.dataRootPath).fsPath);
  await updateGlobalStatusDataRoot(context, { dataRootId, expectedDataRootPath: status.dataRootPath });
}
