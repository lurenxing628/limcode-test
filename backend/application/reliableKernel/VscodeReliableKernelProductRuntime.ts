import { ExecutionHandoffError } from '../../reliableKernel/executionLeaseFence';
import { upgradeContextHandlesWithProgress } from './contextHandleUpgradeNotification';
import { createRuntimeDeliveryWakeHandler } from './runtimeDeliveryWakeHandler';
import * as vscode from 'vscode';
import { EXTENSION_USER_AGENT } from '../../../shared/extensionIdentity';
import type { GlobalSettingsRecord, NetworkSettingsRecord } from '../../../shared/protocol';
import { resolveDataRootUri, sameFsPath } from '../../capabilities/vscodeStorage/globalStatus';
import {
  createVscodeStoragePaths,
  type StoragePaths
} from '../../capabilities/vscodeStorage/paths';
import type {
  ReliableAgentLifecycleObserver,
  ReliableAgentTransientObserver
} from '../../reliableKernel/agentLoop';
import { ReliableChildAgentCoordinator } from '../../reliableKernel/childAgentCoordinator';
import { childConversationModelProfiles } from '../../reliableKernel/childThinkingInheritance';
import { recordRuntimeDeletedConversations } from '../../reliableKernel/runtimeMergeTombstones';
import { stopAndDeleteConversation } from './conversationDeleteCommand';
import { CollaborationToolDispatcher } from '../../reliableKernel/collaborationToolDispatcher';
import { ReliableDiagnosticJournal } from '../../reliableKernel/diagnosticJournal';
import { DebugCaptureService } from '../../reliableKernel/debugCapture/service';
import { debugCaptureSource } from '../../reliableKernel/debugCapture/source';
import { captureDebug } from '../../reliableKernel/debugCapture/observer';
import { FrozenAuthorityMcpPolicyGate } from '../../reliableKernel/frozenMcpPolicyGate';
import { ReliableLlmProviderRegistry } from '../../reliableKernel/llmCapabilityProviderRegistry';
import {
  ReliableKernelApplication,
  type ReliableKernelRecoveryReport
} from '../../reliableKernel/runtimeApplication';
import { RootAuthority } from '../../reliableKernel/rootAuthority';
import { ReliableToolDispatcher } from '../../reliableKernel/toolDispatcher';
import {
  createVscodeRootAuthority,
  resolveVscodeWorkspaceRuntimePlacement,
  resolveVscodeWorkspaceRuntimeScope,
  type VscodeWorkspaceRuntimePlacement
} from '../../reliableKernel/vscodeRootAuthority';
import { VscodeConfigurationAuthority } from '../../reliableKernel/vscodeConfigurationAuthority';
import {
  VscodeReliableToolHost,
  type VscodeReliableToolHostOptions
} from './VscodeReliableToolHost';
import { applyProxyEnvironment, normalizeProxySetting, proxyForShellAndMcp } from './proxyEnvironment';
import { VscodeReliableFileDiffEditor } from './VscodeReliableFileDiffEditor';
import { getRuntimeBuildInfo } from '../runtimeBuildInfo';
import { ReliableConversationRunner } from './ReliableConversationRunner';
import { ReliableConversationLifecycle } from './conversationLifecycle';
import { recoverServedConversation } from './conversationTakeover';
import { ExternalDataVersionWatcher } from './ExternalDataVersionWatcher';
import {
  conversationHostIneligibleMessage,
  createDiagnosedConversationHostEligibility,
  evaluateConversationEntryEligibility,
  evaluateConversationHostEligibility,
  viewConversationHostEligibility,
  type ConversationHostEligibilityDecision,
  type ConversationNextTurnOptions,
  type ConversationHostEligibilityView
} from './conversationHostEligibility';
import { isConversationRuntimeOwnerBusyError } from '../../reliableKernel/ConversationRuntimeOwnerManager';
import { listAllDomainRows } from '../../reliableKernel/repositoryPagination';
import { retryLocalExecution } from '../../reliableKernel/localExecutionRecovery';
import type { ConversationRecoveryResult } from '../../../vscode/ApplicationFacade';
import { SYSTEM_TEMPORARY_WORK_ENVIRONMENT_ID, systemTemporaryDirectory } from '../../reliableKernel/systemTemporaryWorkEnvironment';

export interface VscodeReliableKernelProductRuntimeOptions {
  /** Tests/candidate validation may supply an isolated authority. Production resolves it through getPaths(). */
  authority?: RootAuthority;
  /** Facade startup passes the immutable workspace placement used to construct authority. */
  runtimePlacement?: VscodeWorkspaceRuntimePlacement;
  transientObserver?: ReliableAgentTransientObserver;
  lifecycleObserver?: ReliableAgentLifecycleObserver;
  dispatchSpecial?: VscodeReliableToolHostOptions['dispatchSpecial'];
  onConfigurationChanged?: () => Promise<void> | void;
  /**
   * Work a relocation carried away from this old directory is settled right after the open: until
   * releaseRelocatedWorkHold nothing that could run it starts (convergence, recovery, takeovers).
   */
  holdForRelocatedWork?: boolean;
}

export type VscodeReliableKernelRecoveryState =
  | { status: 'not_started' | 'running' }
  | { status: 'complete'; report: ReliableKernelRecoveryReport }
  | { status: 'failed'; error: { name: string; message: string } };

/**
 * VS Code product composition for the reliable kernel.
 *
 * This class opens only an already activated fenced Runtime root. It never initializes, imports,
 * migrates or falls back to legacy Runtime data. Configuration remains in its independent settings
 * roots and is re-resolved through getPaths() for every authority operation.
 */
export class VscodeReliableKernelProductRuntime {
  public readonly application: ReliableKernelApplication;
  public readonly configuration: VscodeConfigurationAuthority;
  public readonly toolHost: VscodeReliableToolHost;
  public readonly childAgents: ReliableChildAgentCoordinator;
  public readonly fileDiffs: VscodeReliableFileDiffEditor;
  public readonly conversations: ReliableConversationRunner;
  /** Fork/create writes shared with model tools; the facade adds navigation and sidebar refresh. */
  public readonly conversationLifecycle: ReliableConversationLifecycle;
  public readonly providerRegistry: ReliableLlmProviderRegistry;
  public readonly diagnostics: ReliableDiagnosticJournal;
  public readonly debugCapture: DebugCaptureService;

  private recoveryReport: ReliableKernelRecoveryReport | undefined;
  private recoveryError: unknown;
  private recoveryTask: Promise<ReliableKernelRecoveryReport> | undefined;
  private readonly recoveryController = new AbortController();
  private readonly conversationRecoveryTasks = new Map<string, Promise<void>>();
  private readonly conversationEligibility: (conversationId: string) => Promise<ConversationHostEligibilityDecision>;
  private readonly conversationEntryEligibilityProbe: (
    conversationId: string,
    options?: ConversationNextTurnOptions
  ) => Promise<ConversationHostEligibilityDecision>;
  private eligibilityRescan: Promise<void> = Promise.resolve();
  /** Carried-away work is settled before anything may run it (see releaseRelocatedWorkHold). */
  private readonly relocatedWorkSettled: Promise<void>;
  private releaseRelocatedWork: () => void = () => undefined;
  private workspaceSyncFailed = false;
  private readonly externalRuntimeWatcher: ExternalDataVersionWatcher;
  private closing = false;
  private readonly unsubscribeContextHandleUpgrades: () => void;
  private readonly initializeConfiguration: () => Promise<void>;
  private readonly workspaceFoldersSubscription: vscode.Disposable;
  private workspaceFoldersChangeTask: Promise<void> = Promise.resolve();
  /** While frozen (see freezeNewExecution) this window claims no Conversation but the ones it owned when it froze. */
  private readonly executionGate: ExecutionFreezeGate;

  private constructor(input: {
    application: ReliableKernelApplication;
    configuration: VscodeConfigurationAuthority;
    toolHost: VscodeReliableToolHost;
    childAgents: ReliableChildAgentCoordinator;
    fileDiffs: VscodeReliableFileDiffEditor;
    conversations: ReliableConversationRunner;
    conversationLifecycle: ReliableConversationLifecycle;
    providerRegistry: ReliableLlmProviderRegistry;
    diagnostics: ReliableDiagnosticJournal;
    debugCapture: DebugCaptureService;
    conversationEligibility: (conversationId: string) => Promise<ConversationHostEligibilityDecision>;
    conversationEntryEligibility: (
      conversationId: string,
      options?: ConversationNextTurnOptions
    ) => Promise<ConversationHostEligibilityDecision>;
    initializeConfiguration: () => Promise<void>;
    onConfigurationChanged?: () => Promise<void> | void;
    executionGate: ExecutionFreezeGate;
    holdForRelocatedWork?: boolean;
  }) {
    this.application = input.application;
    this.relocatedWorkSettled = input.holdForRelocatedWork
      ? new Promise<void>((resolve) => { this.releaseRelocatedWork = resolve; })
      : Promise.resolve();
    this.executionGate = input.executionGate;
    this.configuration = input.configuration;
    this.toolHost = input.toolHost;
    this.childAgents = input.childAgents;
    this.fileDiffs = input.fileDiffs;
    this.conversations = input.conversations;
    // A Turn no live Host holds any more is taken over with the same recovery as a view takeover.
    this.conversations.setConversationTakeover((conversationId) => this.recoverOwnedConversation(conversationId), {
      includeChildExecutions: true
    });
    this.childAgents.setConversationRecovery((conversationId) => this.recoverOwnedConversation(conversationId));
    this.conversationLifecycle = input.conversationLifecycle;
    this.providerRegistry = input.providerRegistry;
    this.diagnostics = input.diagnostics;
    this.debugCapture = input.debugCapture;
    this.conversationEligibility = input.conversationEligibility;
    this.conversationEntryEligibilityProbe = input.conversationEntryEligibility;
    this.initializeConfiguration = () => {
      const initialization = input.initializeConfiguration();
      void initialization.then(() => this.noteWorkspaceSyncSucceeded(), () => {
        this.workspaceSyncFailed = true;
      });
      return initialization;
    };
    this.workspaceFoldersSubscription = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this.closing) return;
      // Schedule synchronously: a Turn admitted after this event must queue behind the complete
      // folder snapshot. Existing Turns keep their frozen default identity.
      void this.initializeConfiguration().catch(() => undefined);
      this.workspaceFoldersChangeTask = this.configuration.synchronizeWorkspaceFolders(currentWorkspaceFolders())
        .then(async () => {
          if (this.closing) return;
          await input.onConfigurationChanged?.();
          // A folder opened or closed here changes which Conversations this window serves.
          this.workspaceSyncFailed = false;
          this.scheduleEligibilityRescan();
        });
      void this.workspaceFoldersChangeTask.catch(error => {
        this.workspaceSyncFailed = true;
        console.error('[LimCode] 工作目录同步失败。', error);
        if (!this.closing) void vscode.window.showErrorMessage(`LimCode 工作目录同步失败：${error instanceof Error ? error.message : String(error)}`);
      });
    });
    this.unsubscribeContextHandleUpgrades = this.application.database.onCommit(commit => {
      if (this.closing || !commit.internalChangedDomains?.includes('ConversationContextHandleState')) return;
      void this.relocatedWorkSettled.then(() => this.closing ? undefined
        : upgradeContextHandlesWithProgress(this.application, this.recoveryController.signal)).catch(error => {
          if (!this.closing) console.error('[LimCode] 对话引用目录升级暂停。', error);
        });
    });
    this.externalRuntimeWatcher = new ExternalDataVersionWatcher(
      () => this.application.database.externalDataVersion(),
      async () => {
        void upgradeContextHandlesWithProgress(this.application, this.recoveryController.signal).catch(error => {
          if (!this.closing) console.error('[LimCode] 对话引用目录升级暂停。', error);
        });
        await this.application.refreshExternalRuntimeWork();
        this.conversations.recoverUnheldTurns();
      },
      {
        ...(typeof this.application.database.subscribeExternalDataVersion === 'function'
          ? { subscribe: (listener, options) => this.application.database.subscribeExternalDataVersion(listener, options) }
          : {}),
        onError: (error) => console.error('[LimCode] 跨宿主 Runtime 同步失败。', error)
      }
    );
    this.application.database.onClose(failure => {
      if (!failure || this.closing) return;
      this.freezeNewExecution([]);
      this.externalRuntimeWatcher.cancel();
      this.conversations.dispose();
      this.recoveryController.abort(failure);
      void this.childAgents.quiesce(new ExecutionHandoffError(failure.message))
        .catch(error => console.error('[LimCode] 子任务故障收尾未完成。', error));
    });
  }

  public static async open(
    context: vscode.ExtensionContext,
    options: VscodeReliableKernelProductRuntimeOptions = {}
  ): Promise<VscodeReliableKernelProductRuntime> {
    const configurationRootPath = options.runtimePlacement?.configurationRootPath ?? resolveDataRootUri(context).fsPath;
    const getPaths = pinnedDataRootPaths(context, configurationRootPath);
    const workspaceFolders = currentWorkspaceFolders();
    const configuration = new VscodeConfigurationAuthority(
      getPaths,
      context,
      workspaceFolders
    );
    let configurationInitialization: Promise<void> | undefined;
    const initializeConfiguration = (): Promise<void> => {
      if (!configurationInitialization) {
        const pending = configuration.synchronizeWorkspaceFolders(currentWorkspaceFolders());
        configurationInitialization = pending;
        // A later folder event or command may retry a failed initialization. Keep successful and
        // in-flight work deduplicated, but never pin this Host to the first transient sync failure.
        void pending.catch(() => {
          if (configurationInitialization === pending) configurationInitialization = undefined;
        });
      }
      return configurationInitialization;
    };
    let authority = options.authority;
    if (!authority) {
      const runtimePlacement = options.runtimePlacement ?? await resolveVscodeWorkspaceRuntimePlacement(
        getPaths(),
        resolveVscodeWorkspaceRuntimeScope({
          workspaceFileUri: vscode.workspace.workspaceFile?.toString(),
          workspaceFolderUris: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.toString())
        })
      );
      authority = createVscodeRootAuthority(runtimePlacement);
    }
    const diagnostics = new ReliableDiagnosticJournal(authority, await authority.current());
    const debugCapture = new DebugCaptureService(authority, await authority.current(), debugCaptureSource(''));
    let application: ReliableKernelApplication | undefined;
    let childAgents: ReliableChildAgentCoordinator | undefined;
    let collaborationTools: CollaborationToolDispatcher | undefined;
    let fileDiffs: VscodeReliableFileDiffEditor | undefined;
    let conversations: ReliableConversationRunner | undefined;
    let conversationLifecycle: ReliableConversationLifecycle | undefined;
    const toolHost = new VscodeReliableToolHost(context, configuration, {
      dispatchSpecial: async (definition, input, frozenAuthority, signal, admission) => {
        const collaborationResult = await collaborationTools?.dispatch(input, signal, frozenAuthority);
        if (collaborationResult) return collaborationResult;
        const childResult = await childAgents?.dispatch(input, signal, frozenAuthority, admission);
        if (childResult) return childResult;
        return options.dispatchSpecial?.(definition, input, frozenAuthority, signal, admission);
      },
      cancelTurnWaits: async (input) => {
        await childAgents?.cancelParentWaits(input);
      },
      quiesce: async (reason) => {
        await childAgents?.quiesce(reason);
      },
      resolveAttachmentReference: async (attachmentId) => {
        if (!application) throw new Error('可靠 Runtime 尚未完成组合，无法读取附件。');
        return application.attachments.managedReference(attachmentId);
      },
      resolveAttachmentContent: async (attachmentId) => {
        if (!application) throw new Error('可靠 Runtime 尚未完成组合，无法读取附件正文。');
        return application.attachments.resolveInlineData(attachmentId);
      }
    });
    const providers = new ReliableLlmProviderRegistry({
      debugCapture,
      loadProviderConfig: (providerConfigId) => configuration.providerConfig(providerConfigId),
      proxy: async () => {
        const common = await configuration.loadGlobalSettings('common');
        const proxy = (common.settings as GlobalSettingsRecord).proxy;
        // 宽容解析：允许用户省略 http:// scheme；非法值视为未设置（直连），不让请求侧抛 URL 错误。
        return normalizeProxySetting(proxy);
      },
      headers: async () => {
        const network = await configuration.loadGlobalSettings('network');
        const userAgent = (network.settings as NetworkSettingsRecord).userAgent;
        return { 'User-Agent': userAgent || EXTENSION_USER_AGENT };
      },
      onTransportTrace: (trace) => {
        diagnostics.observe({
          eventKind: 'provider.transport.phase',
          scopeKind: 'model_request',
          scopeId: trace.requestId,
          correlationId: `${trace.connectionGeneration}:${trace.phase}`,
          observedAt: new Date(trace.observedAt).toISOString(),
          metadata: {
            conversationId: trace.conversationId,
            modelRequestId: trace.requestId,
            stage: trace.phase,
            connectionGeneration: trace.connectionGeneration,
            ...(trace.elapsedMs !== undefined ? { elapsedMs: trace.elapsedMs } : {}),
            ...(trace.connectionReused !== undefined ? { connectionReused: trace.connectionReused } : {}),
            ...(trace.connectionReason ? { connectionReason: trace.connectionReason } : {}),
            ...(trace.mode ? { mode: trace.mode } : {}),
            ...(trace.reason ? { reasonCode: trace.reason } : {}),
            ...(trace.timeoutPhase ? { timeoutPhase: trace.timeoutPhase } : {}),
            ...(trace.fullInputItemCount !== undefined ? { fullInputItemCount: trace.fullInputItemCount } : {}),
            ...(trace.sentInputItemCount !== undefined ? { sentInputItemCount: trace.sentInputItemCount } : {}),
            ...(trace.responseCreateFrameBytes !== undefined
              ? { responseCreateFrameBytes: trace.responseCreateFrameBytes }
              : {}),
            ...(trace.responseCreateSeq !== undefined
              ? { responseCreateSeq: trace.responseCreateSeq }
              : {})
          }
        });
      },
      resolveAttachment: async (input) => {
        if (!application) throw new Error('可靠 Runtime 尚未完成组合，无法解析附件。');
        return application.attachments.resolveProviderInlineData(input);
      }
    });
    const observedFirstTransient = new Set<string>();
    const transientObserver: ReliableAgentTransientObserver = {
      observe(event) {
        captureDebug(debugCapture, { conversationId: event.conversationId, modelRequestId: event.modelRequestId, attemptSeq: event.attemptSeq, socketGeneration: event.socketGeneration },
          () => ({ stage: 'runtime.transient', metadata: { streamSeq: String(event.event.streamSeq), kind: event.event.kind } }));
        application?.webviewFeed.broadcastTransient(event);
        const transientGeneration = `${event.modelRequestId}:${event.attemptSeq}:${event.socketGeneration}`;
        if (!observedFirstTransient.has(transientGeneration)) {
          observedFirstTransient.add(transientGeneration);
          while (observedFirstTransient.size > 2_048) {
            const oldest = observedFirstTransient.values().next().value as string | undefined;
            if (!oldest) break;
            observedFirstTransient.delete(oldest);
          }
          diagnostics.observe({
            eventKind: 'provider.transient.first_event',
            scopeKind: 'model_request',
            scopeId: event.modelRequestId,
            correlationId: String(event.event.streamSeq),
            observedAt: event.observedAt,
            metadata: {
              conversationId: event.conversationId,
              turnId: event.turnId,
              modelRequestId: event.modelRequestId,
              attemptSeq: event.attemptSeq,
              socketGeneration: event.socketGeneration,
              streamSeq: String(event.event.streamSeq),
              kind: event.event.kind
            }
          });
        }
        options.transientObserver?.observe(event);
      }
    };
    const lifecycleObserver: ReliableAgentLifecycleObserver = {
      observe(event) {
        diagnostics.observe({
          eventKind: 'agent.lifecycle',
          scopeKind: 'turn',
          scopeId: event.turnId,
          correlationId: event.modelRequestId ?? event.toolCallId,
          observedAt: event.observedAt,
          metadata: {
            turnId: event.turnId,
            stage: event.stage,
            ...(event.round !== undefined ? { round: event.round } : {}),
            ...(event.modelRequestId ? { modelRequestId: event.modelRequestId } : {}),
            ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
            ...(event.openTaskCount !== undefined ? { openTaskCount: event.openTaskCount } : {}),
            ...(event.taskCardSha256 ? { taskCardSha256: event.taskCardSha256 } : {}),
            ...(event.activeChildCount !== undefined ? { activeChildCount: event.activeChildCount } : {}),
            ...(event.runningProcessCount !== undefined ? { runningProcessCount: event.runningProcessCount } : {}),
            ...(event.errorName ? { errorName: event.errorName } : {})
          }
        });
        options.lifecycleObserver?.observe(event);
      }
    };
    try {
      application = await ReliableKernelApplication.open(authority, {
        holdRuntimeConvergence: options.holdForRelocatedWork === true,
        authorityCompiler: configuration,
        compressionSettingsAuthority: configuration,
        resolveWorkEnvironment: async (workEnvironmentId) => {
          if (workEnvironmentId === SYSTEM_TEMPORARY_WORK_ENVIRONMENT_ID) {
            return { id: workEnvironmentId, rootPath: systemTemporaryDirectory() };
          }
          const environment = await configuration.workEnvironment(workEnvironmentId);
          if (!environment.available || environment.kind !== 'localFolder' || !environment.rootPath) return undefined;
          return { id: environment.id, rootPath: environment.rootPath };
        },
        mcpConnections: toolHost.mcp,
        createMcpPolicyGate: ({ database, contentStore }) =>
          new FrozenAuthorityMcpPolicyGate(database, contentStore),
        attachmentSettings: configuration,
        providers,
        createToolDispatcher: ({
          database,
          contentStore,
          runtime,
          files,
          fileMutations,
          processes,
          mcp,
          interactions
        }) => new ReliableToolDispatcher({
          database,
          contentStore,
          effects: runtime.effects,
          files,
          fileMutations,
          processes,
          mcp,
          interactions,
          host: toolHost
        }),
        transientObserver,
        lifecycleObserver,
        diagnosticObserver: diagnostics,
        runtimeBuildInfo: getRuntimeBuildInfo
      });
      const runtimeDatabase = application.database;
      const executionGate: ExecutionFreezeGate = { frozen: 0 };
      const runtimeContent = application.contentStore;
      const runtimeTurns = application.turns;
      const frozenWorkEnvironmentCache = new Map<string, string | null>();
      const conversationEligibility = createDiagnosedConversationHostEligibility(
        (conversationId) => evaluateConversationHostEligibility({
          database: runtimeDatabase,
          contentStore: runtimeContent,
          workspaceFolderUris: () => currentWorkspaceFolders().map((folder) => folder.uri),
          workEnvironments: () => configuration.workEnvironments(),
          frozenWorkEnvironmentCache,
          // An idle Conversation whose project folder is not open here is served where its next
          // Turn could start (the work environment chosen for it), like new input.
          nextTurnWorkEnvironment: (id) => runtimeTurns.previewNextTurnWorkEnvironment(id)
        }, conversationId),
        diagnostics
      );
      // Only a window whose project folder and frozen work environment match executes a
      // Conversation (model, tools, Turn progress). Control commands work in every window and hand
      // the Conversation back right after; a probe failure never counts as eligible.
      // A frozen window (an exclusive maintenance is about to close its Runtime) takes up no new
      // Conversation; the ones it owns keep running (see freezeNewExecution).
      runtimeDatabase.conversationOwners.setClaimEligibilityProbe(freezableClaimProbe(
        executionGate, runtimeDatabase.conversationOwners, async (conversationId) => (await conversationEligibility(conversationId)).eligible
      ));
      // New input starts a Turn: an idle Conversation may start wherever the work environment its
      // next Turn would freeze is available, even after its project folder moved.
      const conversationEntryEligibility = (
        conversationId: string,
        options?: ConversationNextTurnOptions
      ) => evaluateConversationEntryEligibility({
        database: runtimeDatabase,
        contentStore: runtimeContent,
        workspaceFolderUris: () => currentWorkspaceFolders().map((folder) => folder.uri),
        workEnvironments: () => configuration.workEnvironments(),
        frozenWorkEnvironmentCache,
        nextTurnWorkEnvironment: (id, next) => runtimeTurns.previewNextTurnWorkEnvironment(id, next?.executorAgentId)
      }, conversationId, options);
      fileDiffs = new VscodeReliableFileDiffEditor(application.files, diagnostics);
      debugCapture.source.hostBootId = application.database.hostBootId;
      application.webviewFeed.setDebugCapture(debugCapture);
      conversations = new ReliableConversationRunner(
        application,
        `vscode-product:${application.database.hostBootId}`,
        undefined,
        undefined,
        diagnostics
      );
      conversations.setEntryEligibility(async (conversationId, options) => {
        try {
          return (await conversationEntryEligibility(conversationId, options)).eligible ? 'eligible' : 'ineligible';
        } catch {
          return 'unknown';
        }
      });
      application.processDeliveries.setWakeHandler(createRuntimeDeliveryWakeHandler({
        application: () => application,
        conversations: () => conversations,
        children: () => childAgents,
        ready: (conversationId) => Promise.all([toolHost.initialize(), initializeConfiguration(),
          upgradeContextHandlesWithProgress(application!, undefined, conversationId)]).then(() => undefined),
        notify: request => {
          if (request.sourceKind === 'child_failure') {
            void vscode.window.showErrorMessage('LimCode 子 Agent 执行失败；失败详情已保留在可靠 Runtime 中。');
          } else if (request.sourceKind === 'collaboration_message') {
            void vscode.window.showInformationMessage('LimCode 协作消息已保留；目标任务当前无法继续执行。');
          } else {
            void vscode.window.showInformationMessage(request.sourceKind === 'answer_submission'
              ? 'LimCode 子 Agent 已返回部分或最终结果；来源对话已结束，答案已保留在可靠 Runtime 中。'
              : `LimCode 后台进程 ${request.processId ?? request.sourceId} 已完成；来源对话已取消或关闭，结果已保留在可靠 Runtime 中。`);
          }
        }
      }));
      // The tool host's special-dispatch chain was built before the Runtime existed; these
      // services are bound into it late through the closure variables it reads per call.
      conversationLifecycle = new ReliableConversationLifecycle({ application, configuration });
      collaborationTools = new CollaborationToolDispatcher({
        database: application.database,
        contentStore: application.contentStore,
        effects: application.runtime.effects,
        collaboration: application.runtime.collaboration,
        board: application.runtime.collaborationBoard,
        conversations: conversationLifecycle
      });
      childAgents = new ReliableChildAgentCoordinator({
        database: application.database,
        effects: application.runtime.effects,
        children: application.runtime.children,
        answers: application.runtime.answers,
        deliveries: application.runtime.deliveries,
        collaboration: application.runtime.collaboration,
        interactions: application.interactions,
        modelProvider: application.modelProvider,
        turns: application.turns,
        agentLoop: application.agentLoop,
        agents: { resolve: (input) => configuration.resolveAgent(input) },
        modelProfiles: childConversationModelProfiles(configuration.mutations),
        skills: { loadSkillsWithinPolicy: (names, policy) => toolHost.loadSkillsWithinPolicy(names, policy) },
        deliveryWakeups: application.processDeliveries,
        ownedProcessCleanup: application.childOwnedProcessCleanup,
        deadHostEffects: application.phaseDRecovery,
        deleteConversation: (input) => {
          getPaths();
          return stopAndDeleteConversation({ application: application!, conversations: conversations!, childAgents: childAgents!,
            recordDeleted: (ids) => recordRuntimeDeletedConversations(configurationRootPath, application!.database.binding, ids)
          }, input);
        },
        cancelTurnExecution: async ({ turnId, reason }) => {
          await Promise.all([
            application!.modelProvider.cancelTurnDispatches(turnId, reason),
            Promise.resolve(application!.toolDispatcher.cancelActive?.({ turnId, reason }))
          ]);
        },
        quiesceTurnExecution: async ({ turnId, reason }) => {
          await Promise.allSettled([
            application!.modelProvider.quiesceTurnDispatches(turnId, reason),
            Promise.resolve(application!.toolDispatcher.quiesceTurn?.({ turnId, reason }))
          ]);
        },
        manualCompression: {
          admit: (input) => conversations!.admitManualCompression(input),
          inspect: (input) => conversations!.inspectManualCompression(input),
          driveIfPresent: (input) => conversations!.driveManualCompressionIfPresent(input)
        }
      });
      application.interactions.setPlanDelegator({
        preview: (input) => childAgents!.previewApprovedPlan(input),
        ensure: (input) => childAgents!.ensureApprovedPlan(input),
        mayEnsure: (input) => childAgents!.mayEnsureApprovedPlan(input)
      });
      // shell 覆盖是显式 opt-in；开启后把代理注入扩展宿主进程环境，子孙进程
      // （wrapper → PowerShell → curl/git）自动继承。这里必须在 open 返回前完成，
      // 否则启动读到的旧值可能在用户随后的保存之后落地，反向覆盖新设置。
      try {
        const stored = await configuration.loadGlobalSettings('common');
        applyProxyEnvironment(proxyForShellAndMcp(stored.settings as GlobalSettingsRecord));
      } catch {
        // 设置文件损坏不应阻止扩展打开；LLM 请求侧仍会读取并报告真实错误。
      }
      return new VscodeReliableKernelProductRuntime({
        application,
        configuration,
        toolHost,
        childAgents,
        fileDiffs,
        conversations,
        conversationLifecycle,
        providerRegistry: providers,
        diagnostics,
        debugCapture,
        conversationEligibility,
        conversationEntryEligibility,
        initializeConfiguration,
        onConfigurationChanged: options.onConfigurationChanged,
        executionGate,
        holdForRelocatedWork: options.holdForRelocatedWork === true
      });
    } catch (error) {
      await debugCapture.close().catch(() => undefined);
      if (application) {
        fileDiffs?.dispose();
        conversations?.dispose();
        await application.beginHandoff().catch(() => undefined);
        await conversations?.waitForIdle().catch(() => undefined);
        // Child tasks need the live SQLite/CAS composition while they abort and settle.
        await childAgents?.dispose().catch(() => undefined);
        await application.close().catch(() => undefined);
      } else {
        await toolHost.dispose().catch(() => undefined);
        providers.dispose();
      }
      await diagnostics.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Runs durable crash recovery after the VS Code surface has been registered. Recovery is
   * level-triggered and protected by the same SQLite CAS/lease fences as live work, so it must not
   * hold extension activation (and the entire sidebar) hostage while it scans a large data set.
   */
  /**
   * Stops this window from taking up new work, for an exclusive maintenance that is about to close
   * its Runtime: only the Conversations it owned when it froze (`ownedConversationIds`; without
   * them, the ones it owns at each claim) are claimed for execution here — a view opened meanwhile
   * that takes a Conversation over settles only its control plane and resumes nothing (new input
   * stays pending and runs after the reload); Conversations it owned are not interrupted. Nested
   * freezes keep the first one's Conversations. Returns the undo (idempotent).
   */
  public freezeNewExecution(ownedConversationIds?: Iterable<string>): () => void {
    if (this.executionGate.frozen === 0) {
      this.executionGate.owned = ownedConversationIds === undefined ? undefined : new Set(ownedConversationIds);
    }
    this.executionGate.frozen += 1;
    let thawed = false;
    return () => {
      if (thawed) return;
      thawed = true;
      this.executionGate.frozen -= 1;
      if (this.executionGate.frozen === 0) this.executionGate.owned = undefined;
    };
  }

  /**
   * The work a relocation carried away from this old directory is settled (or there is none):
   * convergence, startup recovery and takeovers may run from now on. Repeating it does nothing.
   */
  public releaseRelocatedWorkHold(): void {
    this.releaseRelocatedWork();
    this.application.releaseRuntimeConvergence();
  }

  public startRecovery(): Promise<ReliableKernelRecoveryReport> {
    if (this.recoveryTask) return this.recoveryTask;
    if (this.closing) return Promise.reject(new Error('Reliable Runtime is closing.'));
    const controller = this.recoveryController;
    const phase = <T>(operation: () => Promise<T>): Promise<T> => retryLocalExecution(async () => {
      controller.signal.throwIfAborted();
      if (this.closing) throw new Error('Reliable Runtime is closing.');
      const result = await operation();
      controller.signal.throwIfAborted();
      return result;
    }, { signal: controller.signal });
    const task = (async () => {
      await this.relocatedWorkSettled;
      await phase(() => this.externalRuntimeWatcher.start());
      void upgradeContextHandlesWithProgress(this.application, controller.signal).catch(error => {
        if (!this.closing) console.error('[LimCode] 对话引用目录升级暂停。', error);
      });
      // Join every initialization branch even on failure; close() must not close the database
      // beneath a sibling still preparing capabilities. Retry each idempotent phase separately.
      const initial = await Promise.allSettled([
        phase(() => this.application.recover(controller.signal)),
        phase(() => this.toolHost.initialize()),
        phase(() => this.initializeConfiguration())
      ] as const);
      const failed = initial.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
      const recovered = initial[0];
      if (recovered.status !== 'fulfilled') throw recovered.reason;
      await phase(() => this.childAgents.recoverStartup(controller.signal));
      await phase(() => this.conversations.recoverStartup(controller.signal));
      await phase(() => this.application.refreshExternalRuntimeWork());
      this.recoveryReport = recovered.value;
      this.recoveryError = undefined;
      return recovered.value;
    })().catch((error) => {
      if (!this.closing) {
        this.recoveryError = error;
        // Cancelling the visible upgrade preserves checkpoints. Explicit continuation may
        // finish it and re-enter the remaining startup recovery rather than pinning a failure.
        if (error instanceof Error && error.name === 'AbortError' && !controller.signal.aborted) this.recoveryTask = undefined;
      }
      throw error;
    });
    this.recoveryTask = task;
    return this.recoveryTask;
  }

  /** Commands that freeze a new execution authority wait for the post-activation catalogs. */
  public ensureCapabilitiesReady(conversationId?: string): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Reliable Runtime is closing.'));
    return Promise.all([
      this.toolHost.initialize(),
      this.initializeConfiguration(),
      ...(conversationId ? [upgradeContextHandlesWithProgress(this.application, undefined, conversationId)] : [])
    ]).then(() => undefined);
  }

  /** Whether new input may start a Turn of the Conversation in this window; a probe failure is reported. */
  public conversationEntryEligibility(
    conversationId: string,
    options?: ConversationNextTurnOptions
  ): Promise<ConversationHostEligibilityView> {
    return viewConversationHostEligibility((id) => this.conversationEntryEligibilityProbe(id, options), conversationId);
  }

  /** Whether this window executes the Conversation, and why not; a probe failure is reported, not thrown. */
  public conversationHostEligibility(conversationId: string): Promise<ConversationHostEligibilityView> {
    return viewConversationHostEligibility(this.conversationEligibility, conversationId);
  }

  /**
   * A view may take over a crashed peer after this host's startup recovery has already finished.
   * A window that does not serve the Conversation's project or frozen work environment only does
   * control-only settlement (an orphan Turn is closed, a recorded stop reaches its terminal state)
   * and reports why the remaining work waits for another window.
   */
  public async recoverConversation(conversationId: string): Promise<ConversationRecoveryResult> {
    if (this.closing) throw new Error('Reliable Runtime is closing.');
    const view = await this.conversationHostEligibility(conversationId);
    if (view.eligible) {
      await this.recoverOwnedConversation(conversationId);
      return { status: 'checked' };
    }
    await this.conversations.recoverStartup(this.recoveryController.signal, conversationId);
    if (!await this.application.database.hasConversationRuntimeWork(conversationId)) return { status: 'checked' };
    if (view.reason === 'project_not_open') return { status: 'waiting_for_project', projectName: view.projectName };
    if (view.reason === 'work_environment_unavailable') {
      return {
        status: 'waiting_for_work_environment',
        workEnvironmentId: view.workEnvironmentId,
        ...(view.workEnvironmentLabel ? { workEnvironmentLabel: view.workEnvironmentLabel } : {})
      };
    }
    return { status: 'eligibility_unknown', message: conversationHostIneligibleMessage(view) };
  }

  private recoverOwnedConversation(conversationId: string): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Reliable Runtime is closing.'));
    const existing = this.conversationRecoveryTasks.get(conversationId);
    if (existing) return existing;
    const signal = this.recoveryController.signal;
    const task = this.relocatedWorkSettled.then(() => recoverServedConversation({
      application: this.application,
      childAgents: this.childAgents,
      conversations: this.conversations,
      conversationId,
      signal,
      ready: () => this.ensureCapabilitiesReady(conversationId)
    })).finally(() => {
      if (this.conversationRecoveryTasks.get(conversationId) === task) {
        this.conversationRecoveryTasks.delete(conversationId);
      }
    });
    this.conversationRecoveryTasks.set(conversationId, task);
    return task;
  }

  private noteWorkspaceSyncSucceeded(): void {
    if (!this.workspaceSyncFailed) return;
    this.workspaceSyncFailed = false;
    // Eligibility read the stale folder/work-environment view while synchronization was failing.
    this.scheduleEligibilityRescan();
  }

  /**
   * Which Conversations this window serves changed (folders changed, or workspace synchronization
   * recovered). Conversations it now serves get the same per-Conversation recovery as a view
   * takeover; then every candidate is re-evaluated at once, and one a live peer owns goes back to
   * the Runner's level-triggered candidates instead of being dropped.
   */
  private scheduleEligibilityRescan(): void {
    const startup = this.recoveryTask;
    if (this.closing || !startup) return;
    const signal = this.recoveryController.signal;
    this.eligibilityRescan = this.eligibilityRescan
      .then(() => startup.then(() => undefined, () => undefined))
      .then(() => this.rescanEligibility(signal))
      .catch((error) => {
        if (!this.closing) console.warn('[LimCode] 工作目录变化后的任务重扫失败。', error);
      });
  }

  private async rescanEligibility(signal: AbortSignal): Promise<void> {
    if (this.closing) return;
    const database = this.application.database;
    const [activeTurns, queuedIntents] = await Promise.all([
      listAllDomainRows(database, 'Turn', { status: 'active' }),
      listAllDomainRows(database, 'TurnIntent', { state: 'queued', turn_id: null })
    ]);
    const candidates = [...new Set([...activeTurns, ...queuedIntents]
      .map((row) => String(row.conversation_id)))]
      .filter((conversationId) => !database.conversationOwners.owns(conversationId))
      .sort();
    for (const conversationId of candidates) {
      if (this.closing) return;
      if (await database.conversationOwners.executionEligibility(conversationId) !== 'eligible') continue;
      try {
        await this.recoverOwnedConversation(conversationId);
      } catch (error) {
        if (this.closing) return;
        // A live peer owner keeps it; the Runner rescan below leaves it as a deferred candidate.
        if (!isConversationRuntimeOwnerBusyError(error)) {
          console.warn('[LimCode] 工作目录变化后的对话恢复失败。', conversationId, error);
        }
      }
    }
    signal.throwIfAborted();
    await this.childAgents.recoverStartup(signal);
    signal.throwIfAborted();
    await this.conversations.rescan(signal);
    await this.application.refreshExternalRuntimeWork();
  }

  public recoveryState(): VscodeReliableKernelRecoveryState {
    if (this.recoveryReport) return { status: 'complete', report: this.recoveryReport };
    if (this.recoveryError) {
      return {
        status: 'failed',
        error: {
          name: this.recoveryError instanceof Error ? this.recoveryError.name : 'Error',
          message: this.recoveryError instanceof Error ? this.recoveryError.message : String(this.recoveryError)
        }
      };
    }
    return { status: this.recoveryTask ? 'running' : 'not_started' };
  }

  public async close(): Promise<void> {
    this.closing = true;
    this.workspaceFoldersSubscription.dispose();
    this.unsubscribeContextHandleUpgrades();
    const cancellation = new Error('Reliable Runtime recovery cancelled for Host handoff.');
    cancellation.name = 'AbortError';
    this.configuration.mutations.retireModelProfileAuthority();
    this.recoveryController.abort(cancellation);
    this.externalRuntimeWatcher.cancel();
    let firstError: unknown;
    const captureError = (error: unknown): void => {
      if (firstError === undefined) firstError = error;
    };
    try {
      try {
        await this.debugCapture.close().catch(() => undefined);
        this.fileDiffs.dispose();
        this.conversations.dispose();
        await this.workspaceFoldersChangeTask.catch(() => undefined);
        await this.application.beginHandoff().catch(captureError);
        // MCP discovery has its own AbortSignal generation. Dispose it with a bounded timeout
        // before awaiting recovery so an unresponsive external server cannot block Host shutdown.
        await disposeToolHostBounded(() => this.toolHost.dispose(), TOOL_HOST_DISPOSE_TIMEOUT_MS).catch(captureError);
        await this.recoveryTask?.catch(() => undefined);
        await this.eligibilityRescan.catch(() => undefined);
        await Promise.allSettled(this.conversationRecoveryTasks.values());
        await this.externalRuntimeWatcher.stop().catch(captureError);
        await this.conversations.waitForIdle().catch(captureError);
        // Never close the database underneath in-flight child Turn finalization.
        await this.childAgents.dispose().catch(captureError);
      } finally {
        await this.application.close();
      }
      if (firstError !== undefined) throw firstError;
    } finally {
      await this.diagnostics.close();
    }
  }
}

const TOOL_HOST_DISPOSE_TIMEOUT_MS = 2_000;

async function disposeToolHostBounded(dispose: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const task = Promise.resolve().then(dispose);
  // Keep a late rejection observed if shutdown already moved on after timeout.
  void task.catch((error) => {
    if (timedOut) console.warn('[LimCode] ToolHost/MCP dispose failed after timeout.', error);
  });
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      console.warn(`[LimCode] ToolHost/MCP dispose timed out after ${timeoutMs}ms; continuing Runtime close.`);
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([task, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function currentWorkspaceFolders(): Array<{ uri: string; name: string; rootPath: string; index: number }> {
  return (vscode.workspace.workspaceFolders ?? []).map((folder, index) => ({
    uri: folder.uri.toString(), name: folder.name, rootPath: folder.uri.fsPath, index
  }));
}

/**
 * Configuration paths pinned to the data directory this window's Runtime opened. When another
 * window switched the data-root pointer meanwhile, configuration is refused instead of being read
 * from or written into a directory this window's Runtime does not use; the window has to reload.
 */
export function pinnedDataRootPaths(context: vscode.ExtensionContext, configurationRootPath: string): () => StoragePaths {
  const uri = resolveDataRootUri(context);
  const pinned = createVscodeStoragePaths(sameFsPath(uri.fsPath, configurationRootPath) ? uri : vscode.Uri.file(configurationRootPath));
  return () => {
    const current = resolveDataRootUri(context).fsPath;
    if (!sameFsPath(current, configurationRootPath)) {
      throw new Error(`数据目录已在其它窗口切换到 ${current}，本窗口仍在使用 ${configurationRootPath}；请重载窗口后再操作。`);
    }
    return pinned;
  };
}

/** A window's execution freeze (see VscodeReliableKernelProductRuntime.freezeNewExecution). */
export interface ExecutionFreezeGate {
  frozen: number;
  /** While frozen: the Conversations this window owned when it froze. */
  owned?: ReadonlySet<string>;
}

/**
 * The claim probe of a window: while frozen (see VscodeReliableKernelProductRuntime.freezeNewExecution)
 * it claims only the Conversations it owned when it froze — not one a view took over meanwhile,
 * which owns it by then (without that set: the ones it owns); otherwise its host eligibility decides.
 */
export function freezableClaimProbe(
  executionGate: ExecutionFreezeGate,
  owners: { owns(conversationId: string): boolean },
  eligible: (conversationId: string) => Promise<boolean>
): (conversationId: string) => Promise<boolean> {
  return async (conversationId) => (
    executionGate.frozen === 0 || (executionGate.owned ? executionGate.owned.has(conversationId) : owners.owns(conversationId))
  ) && await eligible(conversationId);
}
