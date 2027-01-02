import * as vscode from 'vscode';
import {
  BridgeMessageType,
  createMessageId,
  type BridgeClientId,
  type DataRootActionPayload,
  type ExtensionToWebviewMessage,
  type OpenConversationPanelRecord,
  type PlanProposalOpenPayload,
  type WebviewClientMeta,
  type WebviewToExtensionMessage
} from '../../shared/protocol';
import { displayConversationTitle, displayConversationTitleFromText } from '../../shared/conversationTitle';
import { EXTENSION_AGENT_NAME, EXTENSION_BRAND, EXTENSION_COMMAND_IDS, MAIN_PANEL_VIEW_TYPE, WEBVIEW_DEV_PORT } from '../../shared/extensionIdentity';
import {
  getInitializingWebviewHtml,
  getUnavailableWebviewHtml,
  getWebviewHtml,
  getWebviewLocalResourceRoots,
  getWebviewStaticResourceRoots,
  resolveLocalFileLinkTarget
} from '../webview/getWebviewHtml';
import type { LocalFileLineSelection } from '../../shared/localFileResources';
import { isReliableKernelControlMessage } from '../../shared/reliableKernelClientFeed';
import type { ApplicationFacade, ConversationRecoveryResult } from '../ApplicationFacade';
import type { ApplicationStartup, ApplicationStartupWaiting } from '../ApplicationStartup';
import { answerDataRootPrompt, cancelDataRootPrompts } from '../dataRootPrompts';
import { isConversationRuntimeOwnerBusyError } from '../../backend/reliableKernel/ConversationRuntimeOwnerManager';

export interface MainPanelOptions {
  conversationId?: string;
  title?: string;
  kind?: 'chat' | 'globalSettings' | 'workflowSettings' | 'agentSettings' | 'planDetail';
  toolCallId?: string;
  planProposalId?: string;
  reuse?: boolean;
}

type MainPanelKind = 'chat' | 'globalSettings' | 'workflowSettings' | 'agentSettings' | 'planDetail';

const PANEL_TAB_TITLE_MAX_DISPLAY_UNITS = 20;
const PANEL_TAB_TITLE_ELLIPSIS = '...';

export class MainPanel {
  public static readonly viewType = MAIN_PANEL_VIEW_TYPE;

  private static readonly panels = new Map<string, MainPanel>();
  /** In-flight open per Conversation view identity; simultaneous opens share it. */
  private static readonly pendingConversationOpens = new Map<string, Promise<void>>();
  /** Serializes local duplicate checks across command, restore and navigation opens. */
  private static readonly conversationOpenChains = new Map<string, Promise<void>>();
  private static readonly conversationPanelStateEmitter = new vscode.EventEmitter<void>();
  public static readonly onDidChangeConversationPanelState = MainPanel.conversationPanelStateEmitter.event;

  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private readonly backendApp: ApplicationFacade;
  private readonly panelId: string;
  private clientId?: BridgeClientId;
  private mounted = false;
  private lastReportedVisible?: boolean;
  private disposed = false;
  private readonly kind: MainPanelKind;
  private readonly conversationId?: string;
  private readonly toolCallId?: string;
  private readonly planProposalId?: string;
  private readonly disposables: vscode.Disposable[] = [];

  public static registerSerializer(context: vscode.ExtensionContext, startup: ApplicationStartup): void {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(MainPanel.viewType, {
        async deserializeWebviewPanel(webviewPanel, state) {
          const serialized = optionsFromSerializedState(state, webviewPanel.title);
          let disposed = false;
          let restored = false;
          let attemptVersion = 0;
          let pendingUnavailableRender: vscode.Disposable | undefined;
          let activeWaitingListener: vscode.Disposable | undefined;
          let activeViewStateListener: vscode.Disposable | undefined;
          let resetListener: vscode.Disposable | undefined;
          let disposeListener: vscode.Disposable | undefined;

          const cancelPendingUnavailable = () => {
            pendingUnavailableRender?.dispose();
            pendingUnavailableRender = undefined;
          };
          const clearAttemptListeners = () => {
            activeWaitingListener?.dispose();
            activeWaitingListener = undefined;
            activeViewStateListener?.dispose();
            activeViewStateListener = undefined;
          };
          const disposeAll = () => {
            cancelPendingUnavailable();
            clearAttemptListeners();
            resetListener?.dispose();
            resetListener = undefined;
            disposeListener?.dispose();
            disposeListener = undefined;
          };

          const runRestoreAttempt = async (): Promise<void> => {
            if (disposed || restored) return;
            const version = ++attemptVersion;
            // Cancel any deferred error rendering from a previous failed attempt immediately so
            // focusing a background tab after startup.retry() never paints a stale error page.
            cancelPendingUnavailable();
            clearAttemptListeners();
            let attemptFinished = false;
            const unrendered = Symbol('unrendered');
            let lastRenderedWaiting: ApplicationStartupWaiting | undefined | typeof unrendered = unrendered;
            const renderInitializingIfVisible = (status: ApplicationStartupWaiting | undefined) => {
              if (disposed || restored || attemptFinished || attemptVersion !== version || !webviewPanel.visible) return;
              if (lastRenderedWaiting === status) return;
              lastRenderedWaiting = status;
              MainPanel.renderInitializing(webviewPanel, serialized, status);
            };
            // While another window holds the data directory, the shell says why (the stage, no seconds).
            activeWaitingListener = startup.onDidChangeWaiting((status) => {
              renderInitializingIfVisible(status);
            });
            activeViewStateListener = webviewPanel.onDidChangeViewState(() => {
              if (webviewPanel.visible) renderInitializingIfVisible(startup.waiting());
            });
            renderInitializingIfVisible(startup.waiting());
            let backendApp: ApplicationFacade;
            try {
              backendApp = await startup.wait();
            } catch (error) {
              attemptFinished = true;
              if (attemptVersion === version) clearAttemptListeners();
              if (disposed || restored || attemptVersion !== version) return;
              pendingUnavailableRender = MainPanel.renderUnavailableWhenVisible(
                webviewPanel,
                error instanceof Error ? error.message : String(error)
              );
              return;
            } finally {
              if (attemptVersion === version) {
                activeWaitingListener?.dispose();
                activeWaitingListener = undefined;
              }
            }
            if (disposed || restored || attemptVersion !== version) return;
            try {
              const options = await resolveRestoredPanelOptions(backendApp, serialized);
              attemptFinished = true;
              if (disposed || restored || attemptVersion !== version) return;
              clearAttemptListeners();
              cancelPendingUnavailable();
              await MainPanel.restoreConversationPanel(
                webviewPanel,
                context.extensionUri,
                backendApp,
                options,
                () => disposed
              );
              restored = true;
              disposeAll();
            } catch (error) {
              attemptFinished = true;
              if (attemptVersion === version) clearAttemptListeners();
              if (disposed || restored || attemptVersion !== version) return;
              console.warn('[LimCode] Failed to restore panel after Runtime startup.', error);
              const message = error instanceof Error ? error.message : String(error);
              pendingUnavailableRender = MainPanel.renderRestoreNoticeWhenVisible(webviewPanel, message);
              resetListener?.dispose();
              resetListener = undefined;
            }
          };

          disposeListener = webviewPanel.onDidDispose(() => {
            disposed = true;
            disposeAll();
          });
          resetListener = startup.onDidReset?.(() => {
            if (disposed || restored) return;
            void runRestoreAttempt();
          });

          await runRestoreAttempt();
        }
      })
    );
  }

  /**
   * Restored views join the same local open section as live opens. Views only observe committed
   * facts: a different Host driving this Conversation must never make its panel unavailable.
   */
  private static async restoreConversationPanel(
    webviewPanel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    backendApp: ApplicationFacade,
    options: MainPanelOptions,
    isDisposed: () => boolean
  ): Promise<void> {
    const kind = panelKind(options);
    const conversationId = kind === 'chat' || kind === 'planDetail'
      ? stringValue(options.conversationId)
      : undefined;
    if (!conversationId) {
      if (isDisposed()) return;
      MainPanel.revive(webviewPanel, extensionUri, backendApp, options, { deferMountUntilVisible: true });
      return;
    }
    await MainPanel.enqueueConversationOpen(conversationId, async () => {
      if (isDisposed()) return;
      const existing = MainPanel.existingConversationPanel(kind, options, conversationId);
      if (existing && (kind === 'chat' || options.reuse)) {
        existing.refreshTitle(options.title);
        existing.reveal(webviewPanel.viewColumn ?? vscode.ViewColumn.One);
        MainPanel.notifyConversationPanelStateChanged();
        webviewPanel.dispose();
        return;
      }
      // A restore blocked behind a queued open may already have been closed by the user.
      if (isDisposed()) return;
      MainPanel.revive(webviewPanel, extensionUri, backendApp, options, { deferMountUntilVisible: true });
      if (options.conversationId) {
        MainPanel.scheduleRestoredTitleRefresh(backendApp, options.conversationId);
      }
    });
  }

  private static scheduleRestoredTitleRefresh(backendApp: ApplicationFacade, conversationId: string): void {
    // A serialized conversation identity is sufficient to restore and handshake. Refresh its
    // display title after lazy history hydration instead of blocking the whole view.
    void backendApp.waitUntilHydrated().then(
      () => MainPanel.refreshConversationTitle(conversationId),
      () => undefined
    );
  }

  public static registerUnavailableSerializer(context: vscode.ExtensionContext, message: string): void {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(MainPanel.viewType, {
        async deserializeWebviewPanel(webviewPanel) {
          MainPanel.renderUnavailableWhenVisible(webviewPanel, message);
        }
      })
    );
  }

  public static createUnavailable(message: string): void {
    const panel = vscode.window.createWebviewPanel(
      MainPanel.viewType,
      `${EXTENSION_BRAND} 无法启动`,
      vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One,
      { enableScripts: false, retainContextWhenHidden: true }
    );
    MainPanel.renderUnavailable(panel, message);
  }

  /**
   * Opens or focuses a passive view. The main chat view is unique per Conversation in this Host;
   * peer-owned Conversations remain viewable, and commands acquire ownership separately.
   */
  public static createOrShow(
    extensionUri: vscode.Uri,
    backendApp: ApplicationFacade,
    options: MainPanelOptions = {}
  ): Promise<void> {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
    const kind = panelKind(options);
    const conversationId = kind === 'chat' || kind === 'planDetail'
      ? stringValue(options.conversationId)
      : undefined;

    if (!conversationId) {
      if (options.reuse) {
        const existing = [...MainPanel.panels.values()].find((candidate) => candidate.matches(options));
        if (existing) {
          existing.refreshTitle(options.title);
          existing.reveal(column);
          MainPanel.notifyConversationPanelStateChanged();
          return Promise.resolve();
        }
      }
      const panel = vscode.window.createWebviewPanel(
        MainPanel.viewType,
        panelTitle(options, backendApp),
        column,
        MainPanel.webviewPanelOptions(extensionUri, kind)
      );
      MainPanel.revive(panel, extensionUri, backendApp, options);
      return Promise.resolve();
    }

    const existing = MainPanel.existingConversationPanel(kind, options, conversationId);
    if (existing && (kind === 'chat' || options.reuse)) {
      existing.refreshTitle(options.title);
      existing.reveal(column);
      MainPanel.notifyConversationPanelStateChanged();
      return Promise.resolve();
    }

    const flightKey = kind === 'chat'
      ? `chat:${conversationId}`
      : `${kind}:${conversationId}:${options.toolCallId ?? ''}:${options.planProposalId ?? ''}`;
    const pending = MainPanel.pendingConversationOpens.get(flightKey);
    if (pending) return pending;
    const open = MainPanel.enqueueConversationOpen(conversationId, () =>
      MainPanel.openConversationPanel(extensionUri, backendApp, options, conversationId, column)
    );
    MainPanel.pendingConversationOpens.set(flightKey, open);
    const cleanup = () => {
      if (MainPanel.pendingConversationOpens.get(flightKey) === open) {
        MainPanel.pendingConversationOpens.delete(flightKey);
      }
    };
    void open.then(cleanup, cleanup);
    return open;
  }

  private static existingConversationPanel(
    kind: MainPanelKind,
    options: MainPanelOptions,
    conversationId: string
  ): MainPanel | undefined {
    for (const panel of MainPanel.panels.values()) {
      if (kind === 'chat') {
        if (panel.kind === 'chat' && panel.conversationId === conversationId) return panel;
      } else if (panel.matches(options)) {
        return panel;
      }
    }
    return undefined;
  }

  private static enqueueConversationOpen(conversationId: string, operation: () => Promise<void>): Promise<void> {
    const previous = MainPanel.conversationOpenChains.get(conversationId) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    MainPanel.conversationOpenChains.set(conversationId, current);
    const cleanup = () => {
      if (MainPanel.conversationOpenChains.get(conversationId) === current) {
        MainPanel.conversationOpenChains.delete(conversationId);
      }
    };
    void current.then(cleanup, cleanup);
    return current;
  }

  private static async openConversationPanel(
    extensionUri: vscode.Uri,
    backendApp: ApplicationFacade,
    options: MainPanelOptions,
    conversationId: string,
    column: vscode.ViewColumn
  ): Promise<void> {
    const kind = panelKind(options);
    // A restore or a differently-keyed opener may have adopted this Conversation while queued.
    const existing = MainPanel.existingConversationPanel(kind, options, conversationId);
    if (existing && (kind === 'chat' || options.reuse)) {
      existing.refreshTitle(options.title);
      existing.reveal(column);
      MainPanel.notifyConversationPanelStateChanged();
      return;
    }
    let panel: vscode.WebviewPanel | undefined;
    try {
      panel = vscode.window.createWebviewPanel(
        MainPanel.viewType,
        panelTitle(options, backendApp),
        column,
        MainPanel.webviewPanelOptions(extensionUri, kind)
      );
      MainPanel.revive(panel, extensionUri, backendApp, options);
    } catch (error) {
      panel?.dispose();
      void vscode.window.showWarningMessage(`${EXTENSION_BRAND}: ${MainPanel.conversationOpenFailureMessage(error)}`);
    }
  }

  private static conversationOpenFailureMessage(error: unknown): string {
    console.error('[LimCode] Failed to open conversation panel.', error);
    return `无法打开对话：${error instanceof Error ? error.message : String(error)}`;
  }

  private static revive(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    backendApp: ApplicationFacade,
    options: MainPanelOptions = {},
    reviveOptions?: { deferMountUntilVisible?: boolean }
  ): void {
    const instance = new MainPanel(panel, extensionUri, backendApp, options, reviveOptions);
    MainPanel.panels.set(instance.panelId, instance);
    MainPanel.notifyConversationPanelStateChanged();
    // Recovery is optional and never blocks a peer-owned view. A dead Host may have exited after
    // startup recovery, so opening a view also attempts scoped takeover in the background.
    const conversationId = instance.conversationId;
    if (conversationId) {
      void Promise.resolve().then(() => backendApp.recoverConversation(conversationId)).then((result) => {
        const message = conversationRecoveryWaitingMessage(result);
        if (message) void vscode.window.showInformationMessage(message);
      }).catch((error: unknown) => {
        if (!isConversationRuntimeOwnerBusyError(error)) {
          console.warn('[LimCode] Scoped Conversation recovery after opening a view failed.', error);
        }
      });
    }
  }

  private static webviewPanelOptions(
    extensionUri: vscode.Uri,
    kind: MainPanelKind
  ): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: supportsLocalFileResources(kind)
        ? getWebviewLocalResourceRoots(extensionUri)
        : getWebviewStaticResourceRoots(extensionUri),
      portMapping: [{ webviewPort: WEBVIEW_DEV_PORT, extensionHostPort: WEBVIEW_DEV_PORT }]
    };
  }

  private static renderUnavailable(panel: vscode.WebviewPanel, message: string): void {
    panel.webview.options = { enableScripts: false };
    panel.webview.html = getUnavailableWebviewHtml(message);
  }

  private static renderUnavailableWhenVisible(panel: vscode.WebviewPanel, message: string): vscode.Disposable {
    return MainPanel.renderWhenVisible(panel, () => MainPanel.renderUnavailable(panel, message));
  }

  private static renderRestoreNoticeWhenVisible(panel: vscode.WebviewPanel, message: string): vscode.Disposable {
    return MainPanel.renderWhenVisible(panel, () => {
      panel.webview.options = { enableScripts: false };
      panel.webview.html = getRestoredTabNoticeHtml(message);
    });
  }

  private static renderWhenVisible(panel: vscode.WebviewPanel, render: () => void): vscode.Disposable {
    if (panel.visible) {
      render();
      return { dispose: () => undefined };
    }
    let settled = false;
    let viewStateListener: vscode.Disposable | undefined;
    let disposeListener: vscode.Disposable | undefined;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      viewStateListener?.dispose();
      disposeListener?.dispose();
    };
    disposeListener = panel.onDidDispose(cleanup);
    viewStateListener = panel.onDidChangeViewState(() => {
      if (settled || !panel.visible) return;
      cleanup();
      render();
    });
    return { dispose: cleanup };
  }

  private static renderInitializing(
    panel: vscode.WebviewPanel,
    options: MainPanelOptions,
    waiting?: { title: string; description: string }
  ): void {
    panel.webview.options = { enableScripts: false };
    if (waiting) {
      panel.webview.html = getInitializingWebviewHtml(waiting.title, waiting.description);
      return;
    }
    const kind = panelKind(options);
    const target = kind === 'globalSettings'
      ? '设置'
      : kind === 'workflowSettings'
        ? '工作流编辑器'
        : kind === 'agentSettings'
          ? 'Agent 设置'
          : kind === 'planDetail'
            ? 'Plan 详情'
            : '对话标签页';
    panel.webview.html = getInitializingWebviewHtml(
      `正在恢复${target}`,
      '界面已就绪，正在连接本地运行时。'
    );
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    backendApp: ApplicationFacade,
    options: MainPanelOptions,
    reviveOptions?: { deferMountUntilVisible?: boolean }
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.backendApp = backendApp;
    this.panelId = createMessageId();
    this.kind = panelKind(options);
    this.conversationId = options.conversationId;
    this.toolCallId = options.toolCallId;
    this.planProposalId = options.planProposalId;

    this.refreshTitle(options.title);
    const shouldDeferMount = Boolean(reviveOptions?.deferMountUntilVisible && !this.panel.visible);
    if (!shouldDeferMount) {
      this.mountWebview({ rethrowOnError: true });
    }

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.onDidChangeViewState(() => {
      this.handleViewStateChanged();
    }, null, this.disposables);
  }

  private reveal(column?: vscode.ViewColumn): void {
    const wasMounted = this.mounted;
    this.panel.reveal(column);
    this.mountIfVisible();
    if (
      wasMounted
      && !this.disposed
      && this.mounted
      && this.clientId !== undefined
      && this.panel.visible
      && this.lastReportedVisible !== true
    ) {
      this.lastReportedVisible = true;
      this.backendApp.setWebviewVisible(this.clientId, true);
    }
  }

  private mountIfVisible(): void {
    if (this.disposed || this.mounted || !this.panel.visible) return;
    this.mountWebview({ rethrowOnError: false });
  }

  private handleViewStateChanged(): void {
    if (this.disposed) return;
    if (!this.mounted) {
      if (this.panel.visible) {
        this.mountWebview({ rethrowOnError: false });
      }
    } else if (this.clientId !== undefined && this.lastReportedVisible !== this.panel.visible) {
      this.lastReportedVisible = this.panel.visible;
      this.backendApp.setWebviewVisible(this.clientId, this.panel.visible);
    }
    MainPanel.notifyConversationPanelStateChanged();
  }

  private mountWebview(options: { rethrowOnError: boolean }): void {
    if (this.mounted || this.disposed) return;
    let clientId: BridgeClientId | undefined;
    try {
      this.panel.webview.options = MainPanel.webviewPanelOptions(this.extensionUri, this.kind);
      clientId = this.backendApp.attachWebview(this.panel.webview, this.panelWebviewMeta());
      this.clientId = clientId;
      this.mounted = true;
      this.lastReportedVisible = this.panel.visible;
      this.backendApp.setWebviewVisible(clientId, this.panel.visible);
      this.panel.webview.html = getWebviewHtml(this.panel.webview, this.extensionUri, {
        enableLocalFileResources: supportsLocalFileResources(this.kind)
      });
      this.bindMessageListener(clientId);
    } catch (error) {
      this.mounted = false;
      this.lastReportedVisible = undefined;
      this.clientId = undefined;
      if (clientId !== undefined) {
        this.backendApp.detachWebview(clientId);
      }
      if (options.rethrowOnError) {
        throw error;
      }
      console.error('[LimCode] Failed to mount deferred webview panel.', error);
      void vscode.window.showWarningMessage?.(
        `${EXTENSION_BRAND}: 无法加载视图：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private bindMessageListener(clientId: BridgeClientId): void {
    this.panel.webview.onDidReceiveMessage(
      (raw: unknown) => {
        if (this.disposed || this.clientId !== clientId) return;
        if (isReliableKernelControlMessage(raw)) {
          const handled = this.backendApp.handleReliableKernelControl?.(clientId, raw);
          if (handled instanceof Promise) {
            void handled.catch((error) => console.warn('[LimCode] Reliable client feed control failed.', error));
          }
          return;
        }
        const message = raw as WebviewToExtensionMessage;
        if (message.type === BridgeMessageType.ConversationOpen && message.payload?.conversationId) {
          this.openConversationFromPanel(message.payload.conversationId, message.payload.title);
          return;
        }
        if (message.type === BridgeMessageType.ConversationCreate) {
          this.createConversationFromPanel(message.payload?.projectFolderUri);
          return;
        }
        if (message.type === BridgeMessageType.PlanProposalOpen && message.payload) {
          this.openPlanProposalFromPanel(message.payload);
          return;
        }
        if (message.type === BridgeMessageType.LocalFileOpen && message.payload?.source) {
          this.openLocalFileFromPanel(message.payload.source);
          return;
        }
        if (message.type === BridgeMessageType.AgentSettingsOpen) {
          void MainPanel.createOrShow(this.extensionUri, this.backendApp, { kind: 'agentSettings', reuse: true });
          return;
        }
        if (message.type === BridgeMessageType.DataRootAction && message.payload?.action) {
          this.runDataRootActionFromPanel(clientId, message.payload);
          return;
        }
        if (message.type === BridgeMessageType.LanMobileAccessRequest) {
          void vscode.commands.executeCommand(EXTENSION_COMMAND_IDS.lanMobileAccess, { clientId, ...message.payload });
          return;
        }
        this.backendApp.handleWebviewMessage(clientId, message);
        this.refreshTitleFromOutgoingMessage(message);
      },
      null,
      this.disposables
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const clientId = this.clientId;
    this.clientId = undefined;
    this.mounted = false;
    this.lastReportedVisible = undefined;
    if (clientId !== undefined) {
      cancelDataRootPrompts(clientId);
    }
    MainPanel.panels.delete(this.panelId);
    MainPanel.notifyConversationPanelStateChanged();
    if (clientId !== undefined) {
      this.backendApp.detachWebview(clientId);
    }
    while (this.disposables.length) {
      const disposable = this.disposables.pop();
      disposable?.dispose();
    }
  }

  /**
   * Settings-page data-directory buttons run the commands for this page (their confirmations come
   * back here as ConfirmPanels); an answer resolves the command's open prompt.
   */
  private runDataRootActionFromPanel(clientId: BridgeClientId, payload: DataRootActionPayload): void {
    const action = payload.action;
    if (action === 'answer') {
      answerDataRootPrompt(clientId, payload);
      return;
    }
    // Each of these writes the data directory: refused at once while this window is frozen for a
    // data-directory operation, with the reason (“正在迁移数据目录，完成后再操作。”).
    try {
      this.backendApp.writeGate?.admit();
    } catch (error) {
      void vscode.window.showWarningMessage(`${EXTENSION_BRAND}：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const command = action === 'relocate' ? EXTENSION_COMMAND_IDS.relocateDataRoot
      : action === 'returnToPrevious' ? EXTENSION_COMMAND_IDS.returnToPreviousDataRoot
        : action === 'deletePrevious' ? EXTENSION_COMMAND_IDS.deletePreviousDataRoot
          : action === 'cleanupBackups' ? EXTENSION_COMMAND_IDS.cleanupBackups : undefined;
    if (!command) return;
    void vscode.commands.executeCommand(command, { clientId }).then(undefined, (error) => {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`数据目录操作失败：${message}`);
    });
  }

  private openLocalFileFromPanel(source: string): void {
    if (!supportsLocalFileResources(this.kind)) return;
    void this.openLocalFileFromPanelAsync(source);
  }

  private async openLocalFileFromPanelAsync(source: string): Promise<void> {
    try {
      const target = await resolveLocalFileLinkTarget(source, this.extensionUri, {
        getBaseUris: () => this.localFileBaseUris()
      });
      if (this.disposed) return;
      if (!target) {
        void vscode.window.showWarningMessage(`无法解析本地文件路径：${source}`);
        return;
      }
      const openOptions = target.selection
        ? { selection: toVscodeLineSelectionRange(target.selection) }
        : undefined;
      await (openOptions
        ? vscode.commands.executeCommand('vscode.open', target.uri, openOptions)
        : vscode.commands.executeCommand('vscode.open', target.uri));
    } catch (error) {
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showWarningMessage(`无法打开本地文件：${message}`);
    }
  }

  private async localFileBaseUris(): Promise<vscode.Uri[]> {
    const baseUris: vscode.Uri[] = [];
    if (this.conversationId && typeof this.backendApp.getConversationProjectFolderUri === 'function') {
      try {
        const projectFolderUri = await this.backendApp.getConversationProjectFolderUri(this.conversationId);
        if (projectFolderUri) {
          const parsed = vscode.Uri.parse(projectFolderUri, true);
          if (parsed.scheme) baseUris.push(parsed);
        }
      } catch (error) {
        console.warn('[LimCode] Failed to resolve conversation project folder for local file link.', error);
      }
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      baseUris.push(folder.uri);
    }
    return baseUris;
  }

  private createConversationFromPanel(projectFolderUri?: string): void {
    const options = projectFolderUri?.trim() ? { projectFolderUri: projectFolderUri.trim() } : {};
    void this.backendApp
      .createConversation(options)
      .then((conversationId) => {
        void MainPanel.createOrShow(this.extensionUri, this.backendApp, { conversationId });
      })
      .catch((error) => console.warn('[LimCode] Failed to create panel conversation.', error));
  }

  private openConversationFromPanel(conversationIdInput: string, title?: string): void {
    const conversationId = conversationIdInput.trim();
    if (!conversationId) return;
    void this.backendApp.conversationExists(conversationId).then((exists) => {
      if (!exists) {
        void vscode.window.showWarningMessage(`${EXTENSION_BRAND}: 该对话已被删除或不再存在。`);
        return;
      }
      void MainPanel.createOrShow(this.extensionUri, this.backendApp, {
        conversationId,
        ...(title?.trim() ? { title: title.trim() } : {}),
        reuse: true
      });
    }).catch((error) => console.warn('[LimCode] Failed to open panel conversation.', error));
  }

  private openPlanProposalFromPanel(payload: PlanProposalOpenPayload): void {
    const conversationId = payload.conversationId?.trim() || this.conversationId;
    void MainPanel.createOrShow(this.extensionUri, this.backendApp, {
      kind: 'planDetail',
      ...(conversationId ? { conversationId } : {}),
      ...(payload.toolCallId?.trim() ? { toolCallId: payload.toolCallId.trim() } : {}),
      ...(payload.planProposalId?.trim() ? { planProposalId: payload.planProposalId.trim() } : {}),
      ...(payload.title?.trim() ? { title: payload.title.trim() } : {}),
      reuse: true
    });
  }

  private matches(options: MainPanelOptions): boolean {
    const kind = panelKind(options);
    if (kind !== this.kind) return false;
    if (kind === 'globalSettings' || kind === 'workflowSettings' || kind === 'agentSettings') return true;
    if (kind === 'planDetail') {
      return (options.conversationId ?? '') === (this.conversationId ?? '')
        && (options.toolCallId ?? '') === (this.toolCallId ?? '')
        && (options.planProposalId ?? '') === (this.planProposalId ?? '');
    }
    return (options.conversationId ?? '') === (this.conversationId ?? '');
  }

  private refreshTitle(title?: string): void {
    this.panel.title = panelTitle({ kind: this.kind, conversationId: this.conversationId, title }, this.backendApp);
  }

  private panelWebviewMeta(): WebviewClientMeta {
    return {
      kind: this.kind === 'globalSettings' ? 'globalSettings' : this.kind === 'workflowSettings' ? 'workflowSettings' : this.kind === 'agentSettings' ? 'agentSettings' : this.kind === 'planDetail' ? 'planDetail' : 'mainPanel',
      panelId: this.panelId,
      title: this.kind === 'chat' && this.conversationId
        ? this.backendApp.getConversationDisplayTitle(this.conversationId)
        : this.panel.title,
      conversationId: this.conversationId,
      ...(this.toolCallId ? { toolCallId: this.toolCallId } : {}),
      ...(this.planProposalId ? { planProposalId: this.planProposalId } : {})
    };
  }

  private refreshTitleFromOutgoingMessage(message: WebviewToExtensionMessage): void {
    if (message.type !== BridgeMessageType.TurnStart) return;
    const payload = message.payload;
    if (!this.conversationId || !payload || payload.conversationId !== this.conversationId) return;
    if (!isDefaultConversationTitle(this.panel.title)) return;
    this.panel.title = panelTabTitle(displayConversationTitleFromText(payload.text ?? payload.content?.parts.map((part) => 'text' in part ? part.text : '').join('\n') ?? ''));
  }

  /**
   * Asks the Webview of every panel to write its unsent composer input into its state at once (the
   * composer otherwise saves a moment after the last change), e.g. right before another window's
   * maintenance reloads this one. `post` is the Facade's plain-data boundary (postToWebview);
   * returns how many panels were asked.
   */
  public static saveComposerDrafts(post: (clientId: BridgeClientId, message: ExtensionToWebviewMessage) => boolean): number {
    let asked = 0;
    for (const panel of MainPanel.panels.values()) {
      if (!panel.mounted || panel.clientId === undefined) continue;
      if (post(panel.clientId, { id: createMessageId(), type: BridgeMessageType.ComposerDraftSave, channel: 'control' })) asked += 1;
    }
    return asked;
  }

  public static refreshConversationTitle(conversationId: string): void {
    for (const panel of MainPanel.panels.values()) {
      if (panel.conversationId === conversationId) panel.refreshTitle();
    }
  }

  public static closePanelsByConversationId(conversationId: string): void {
    for (const panel of [...MainPanel.panels.values()]) {
      if (panel.conversationId === conversationId) panel.panel.dispose();
    }
  }

  public static getOpenConversationPanelStates(): OpenConversationPanelRecord[] {
    const byConversation = new Map<string, OpenConversationPanelRecord>();
    for (const item of MainPanel.panels.values()) {
      if (item.kind !== 'chat' || !item.conversationId) continue;
      const existing = byConversation.get(item.conversationId);
      byConversation.set(item.conversationId, {
        conversationId: item.conversationId,
        visible: (existing?.visible ?? false) || item.panel.visible,
        active: (existing?.active ?? false) || item.panel.active
      });
    }
    return [...byConversation.values()].sort((left, right) => left.conversationId.localeCompare(right.conversationId));
  }

  private static notifyConversationPanelStateChanged(): void {
    MainPanel.conversationPanelStateEmitter.fire();
  }
}

function panelKind(options: MainPanelOptions): MainPanelKind {
  if (options.kind === 'planDetail') return 'planDetail';
  if (options.kind === 'agentSettings') return 'agentSettings';
  if (options.kind === 'workflowSettings') return 'workflowSettings';
  return options.kind === 'globalSettings' ? 'globalSettings' : 'chat';
}

function panelTitle(options: MainPanelOptions, backendApp: ApplicationFacade): string {
  if (options.kind === 'globalSettings') return `${EXTENSION_BRAND} 设置`;
  if (options.kind === 'workflowSettings') return `${EXTENSION_BRAND} 工作流编辑`;
  if (options.kind === 'agentSettings') return `${EXTENSION_AGENT_NAME} 设置`;
  if (options.kind === 'planDetail') return panelTabTitle(options.title?.trim() || 'Plan 详情');
  if (!options.conversationId) return panelTabTitle(EXTENSION_BRAND);
  const title = options.title
    ? displayConversationTitle({ id: options.conversationId, title: options.title })
    : backendApp.getConversationDisplayTitle(options.conversationId);
  return panelTabTitle(title);
}

async function resolveRestoredPanelOptions(
  backendApp: ApplicationFacade,
  options: MainPanelOptions
): Promise<MainPanelOptions> {
  if (panelKind(options) !== 'chat') return options;
  await backendApp.waitUntilHydrated();
  if (options.conversationId && await backendApp.conversationExists(options.conversationId)) {
    return {
      ...options,
      title: backendApp.getConversationDisplayTitle(options.conversationId)
    };
  }
  if (options.conversationId) {
    console.info(`[LimCode] Restored conversation ${options.conversationId} no longer exists; falling back to default conversation.`);
  }
  const existing = backendApp.getConversationHistoryEntries()[0];
  const conversationId = existing?.id ?? await backendApp.createConversation();
  return {
    ...options,
    conversationId,
    title: existing?.title ?? backendApp.getConversationDisplayTitle(conversationId),
    reuse: true
  };
}

function isDefaultConversationTitle(title: string): boolean {
  return title === '新对话' || title === '默认对话' || title === EXTENSION_BRAND || title.startsWith(`${EXTENSION_BRAND}: `);
}

function supportsLocalFileResources(kind: MainPanelKind): boolean {
  return kind === 'chat' || kind === 'planDetail';
}

function toVscodeLineSelectionRange(selection: LocalFileLineSelection): vscode.Range {
  const startLine = selection.startLine - 1;
  const startColumn = (selection.startColumn ?? 1) - 1;
  const endLine = (selection.endLine ?? selection.startLine) - 1;
  const endColumn = selection.endColumn !== undefined
    ? selection.endColumn - 1
    : selection.endLine !== undefined
      ? Number.MAX_SAFE_INTEGER
      : startColumn;
  return new vscode.Range(startLine, startColumn, endLine, endColumn);
}

function optionsFromSerializedState(state: unknown, fallbackTitle: string): MainPanelOptions {
  const record = asRecord(state);
  const meta = record ? metaFromState(record.meta) : undefined;
  const serializedKind = record ? stringValue(record.kind) : undefined;
  const isGlobalSettings =
    serializedKind === 'globalSettings' ||
    meta?.kind === 'globalSettings' ||
    fallbackTitle === `${EXTENSION_BRAND} 设置`;
  const isWorkflowSettings =
    serializedKind === 'workflowSettings' ||
    meta?.kind === 'workflowSettings' ||
    fallbackTitle === `${EXTENSION_BRAND} 工作流编辑`;
  const isAgentSettings =
    serializedKind === 'agentSettings' ||
    meta?.kind === 'agentSettings' ||
    fallbackTitle === `${EXTENSION_AGENT_NAME} 设置`;
  const isPlanDetail = serializedKind === 'planDetail' || meta?.kind === 'planDetail';

  if (isGlobalSettings) {
    return { kind: 'globalSettings', reuse: true };
  }
  if (isWorkflowSettings) {
    return { kind: 'workflowSettings', reuse: true };
  }
  if (isAgentSettings) {
    return { kind: 'agentSettings', reuse: true };
  }
  if (isPlanDetail) {
    return {
      kind: 'planDetail',
      conversationId: meta?.conversationId,
      toolCallId: meta?.toolCallId,
      planProposalId: meta?.planProposalId,
      title: meta?.title,
      reuse: true
    };
  }

  const conversationId =
    (record ? stringValue(record.conversationId) : undefined) ??
    meta?.conversationId ??
    conversationIdFromPanelTitle(fallbackTitle);

  return { kind: 'chat', conversationId, reuse: true };
}

function conversationIdFromPanelTitle(title: string): string | undefined {
  const prefix = `${EXTENSION_BRAND}: `;
  return title.startsWith(prefix) ? title.slice(prefix.length).trim() || undefined : undefined;
}

function metaFromState(value: unknown): WebviewClientMeta | undefined {
  const record = asRecord(value);
  if (!record) return undefined;

  const kind = stringValue(record.kind);
  if (kind !== 'mainPanel' && kind !== 'globalSettings' && kind !== 'workflowSettings' && kind !== 'agentSettings' && kind !== 'planDetail' && kind !== 'sidebar' && kind !== 'unknown') {
    return undefined;
  }

  const meta: WebviewClientMeta = { kind };
  const panelId = stringValue(record.panelId);
  const title = stringValue(record.title);
  const conversationId = stringValue(record.conversationId);
  const toolCallId = stringValue(record.toolCallId);
  const planProposalId = stringValue(record.planProposalId);
  if (panelId) meta.panelId = panelId;
  if (title) meta.title = title;
  if (conversationId) meta.conversationId = conversationId;
  if (toolCallId) meta.toolCallId = toolCallId;
  if (planProposalId) meta.planProposalId = planProposalId;
  return meta;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function panelTabTitle(title: string): string {
  return ellipsizeDisplayText(
    title,
    PANEL_TAB_TITLE_MAX_DISPLAY_UNITS,
    PANEL_TAB_TITLE_ELLIPSIS
  );
}

function ellipsizeDisplayText(title: string, maxDisplayUnits: number, ellipsis: string): string {
  const normalized = title.replace(/\s+/g, ' ').trim();
  if (!normalized) return title;
  if (displayUnits(normalized) <= maxDisplayUnits) return normalized;

  const ellipsisUnits = displayUnits(ellipsis);
  const contentMaxUnits = Math.max(1, maxDisplayUnits - ellipsisUnits);
  let currentUnits = 0;
  let result = '';

  for (const char of normalized) {
    const nextUnits = currentUnits + displayUnits(char);
    if (nextUnits > contentMaxUnits) break;
    currentUnits = nextUnits;
    result += char;
  }

  return `${result.trimEnd()}${ellipsis}`;
}

function displayUnits(text: string): number {
  let units = 0;
  for (const char of text) units += isWideCharacter(char) ? 2 : 1;
  return units;
}

function isWideCharacter(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return codePoint >= 0x1f300 || /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(char);
}

/** Explains why a window left another project's unfinished task untouched; undefined when nothing waits. */
export function conversationRecoveryWaitingMessage(result: ConversationRecoveryResult | undefined): string | undefined {
  if (result?.status === 'waiting_for_project') {
    return `${EXTENSION_BRAND}：该对话属于项目“${result.projectName}”，未完成的任务会在打开该项目的窗口中继续执行。`;
  }
  if (result?.status === 'waiting_for_work_environment') {
    // The work environment's name and path from this window's catalog; never its internal id.
    return result.workEnvironmentLabel
      ? `${EXTENSION_BRAND}：该对话冻结的工作环境“${result.workEnvironmentLabel}”在当前窗口不可用，未完成的任务会在有该工作环境的窗口中继续执行。`
      : `${EXTENSION_BRAND}：该对话冻结的工作环境在当前窗口不可用，未完成的任务会在打开该工作环境的窗口中继续执行。`;
  }
  if (result?.status === 'eligibility_unknown') return `${EXTENSION_BRAND}：${result.message}`;
  return undefined;
}

function getRestoredTabNoticeHtml(message: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(EXTENSION_BRAND)}</title>
  <style>
    html, body {
      min-height: 100%;
      margin: 0;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-editor-background, #1e1e1e);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    }
    main { box-sizing: border-box; max-width: 680px; margin: 0 auto; padding: 28px 22px; }
    .eyebrow {
      color: var(--vscode-descriptionForeground, #a0a0a0);
      font-size: 11px;
      font-weight: 650;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1 { margin: 8px 0 10px; font-size: 18px; line-height: 1.35; }
    p { color: var(--vscode-descriptionForeground, #a0a0a0); line-height: 1.55; }
    pre {
      margin: 16px 0 0;
      padding: 12px;
      overflow-wrap: anywhere;
      white-space: pre-wrap;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-textCodeBlock-background, #181818);
      border: 1px solid var(--vscode-panel-border, #454545);
      border-radius: 5px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main role="status">
    <div class="eyebrow">${escapeHtml(EXTENSION_BRAND)}</div>
    <h1>标签页未能恢复</h1>
    <p>运行时已启动，但此旧标签页未能恢复。你可以关闭此标签页，并从侧边栏重新打开或新建对话。</p>
    <pre>${escapeHtml(message)}</pre>
  </main>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

