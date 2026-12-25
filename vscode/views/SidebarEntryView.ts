import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { MainPanel, type MainPanelOptions } from '../panels/MainPanel';
import { getUnavailableWebviewHtml, getWebviewHtml } from '../webview/getWebviewHtml';
import type { ApplicationFacade, ConversationHistoryRevealTarget } from '../ApplicationFacade';
import type { ApplicationStartup, ApplicationStartupWaiting } from '../ApplicationStartup';
import { EXTENSION_BRAND, EXTENSION_COMMAND_IDS, SIDEBAR_ENTRY_VIEW_ID } from '../../shared/extensionIdentity';
import { isConversationDeleteIncompleteError } from '../../backend/application/reliableKernel/conversationDeleteCommand';
import { toStructuredClonePlainData } from '../../shared/plainData';
import type {
  ConversationHistoryPageRecord,
  ConversationHistoryScope,
  OpenConversationPanelRecord,
  ProjectFolderCandidateRecord,
  SidebarHistoryScopeKind
} from '../../shared/protocol';

const OPEN_CONVERSATION_MESSAGE = 'openConversation';
const NEW_CONVERSATION_MESSAGE = 'newConversation';
const OPEN_GLOBAL_SETTINGS_MESSAGE = 'openGlobalSettings';
const OPEN_WORKFLOW_SETTINGS_MESSAGE = 'openWorkflowSettings';
const OPEN_AGENT_SETTINGS_MESSAGE = 'openAgentSettings';
const HISTORY_PAGE_GET_MESSAGE = 'sidebar.historyPage.get';
const SIDEBAR_STATE_MESSAGE = 'sidebar.state';
const SIDEBAR_READY_MESSAGE = 'sidebar.ready';
const SIDEBAR_WAITING_MESSAGE = 'sidebar.waiting';
const SIDEBAR_HISTORY_LOAD_ERROR_MESSAGE = 'sidebar.historyLoadError';
const SIDEBAR_RETRY_STARTUP_MESSAGE = 'sidebar.retryStartup';
const SIDEBAR_REVEAL_STORAGE_MESSAGE = 'sidebar.revealGlobalStorage';
const RENAME_CONVERSATION_MESSAGE = 'renameConversation';
const DELETE_CONVERSATION_MESSAGE = 'deleteConversation';
const ABORT_CONVERSATION_MESSAGE = 'abortConversation';
const CONVERSATION_OPERATION_RESULT_MESSAGE = 'sidebar.conversationOperation.result';

type SidebarConversationOperation = 'delete' | 'abort';

interface SidebarWebviewMessage {
  type?: string;
  conversationId?: string;
  title?: string;
  projectFolderUri?: string;
  scopeKind?: SidebarHistoryScopeKind;
  cursor?: string;
  limit?: number;
  requestId?: string;
  turnId?: string;
  leaseGeneration?: string;
}

interface SidebarStateMessage {
  type: typeof SIDEBAR_STATE_MESSAGE;
  history: ConversationHistoryPageRecord;
  activeScopeKind: SidebarHistoryScopeKind;
  activeProjectFolderUri?: string;
  currentProjectScope: ConversationHistoryScope;
  projectFolders: ProjectFolderCandidateRecord[];
  openConversations: OpenConversationPanelRecord[];
}

export function registerSidebarEntryView(context: vscode.ExtensionContext, startup: ApplicationStartup): void {
  const provider = new SidebarEntryViewProvider(context.extensionUri, startup);

  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(SIDEBAR_ENTRY_VIEW_ID, provider, {
      webviewOptions: {
        retainContextWhenHidden: true
      }
    })
  );
  context.subscriptions.push(MainPanel.onDidChangeConversationPanelState(() => provider.refreshOpenConversationPanelStates()));
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => provider.refreshWorkspaceContext()));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refreshWorkspaceContext()));
}

export function registerUnavailableSidebarEntryView(
  context: vscode.ExtensionContext,
  message: string
): void {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SIDEBAR_ENTRY_VIEW_ID, {
      resolveWebviewView(webviewView) {
        webviewView.webview.options = { enableScripts: false };
        webviewView.webview.html = getUnavailableWebviewHtml(message);
      }
    })
  );
}

class SidebarEntryViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private lastScopeKind: SidebarHistoryScopeKind = 'currentProject';
  private lastProjectFolderUri: string | undefined;
  private lastCursor: string | undefined;
  private activeWebview: vscode.Webview | undefined;
  private webviewVisible = false;
  private historyRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private historyRefreshDirty = false;
  private historyRefreshInFlight = false;
  private historyRequestSeq = 0;
  private sidebarInvalidationVersion = 0;
  private inFlightSidebarState: {
    webview: vscode.Webview;
    key: string;
    version: number;
    promise: Promise<void>;
  } | undefined;
  private lastStateMessage: SidebarStateMessage | undefined;
  private backendApp: ApplicationFacade | undefined;
  private historySubscription: vscode.Disposable | undefined;
  private historyRevealSubscription: vscode.Disposable | undefined;
  private readonly waitingSubscription: { dispose(): void } | undefined;
  private readonly resetSubscription: { dispose(): void } | undefined;
  private unavailableMessage: string | undefined;
  private disposed = false;

  public constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly startup: ApplicationStartup
  ) {
    this.waitingSubscription = this.startup.onDidChangeWaiting?.((status) => {
      this.postStartupWaiting(status);
    });
    this.resetSubscription = this.startup.onDidReset?.(() => {
      this.handleStartupReset();
    });
  }

  public attachApplication(backendApp: ApplicationFacade): void {
    if (this.disposed) return;
    this.backendApp = backendApp;
    this.historySubscription?.dispose();
    this.historySubscription = backendApp.onDidChangeConversationHistory(() => this.refreshConversationHistory());
    this.historyRevealSubscription?.dispose();
    this.historyRevealSubscription = backendApp.onDidRevealConversationHistoryTop(
      (target) => this.revealConversationHistoryTop(target)
    );
  }

  private async application(): Promise<ApplicationFacade> {
    try {
      const backendApp = await this.startup.wait();
      if (this.backendApp !== backendApp) this.attachApplication(backendApp);
      return backendApp;
    } catch (error) {
      this.renderUnavailable(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  public renderUnavailable(message: string): void {
    this.unavailableMessage = message;
    const target = this.activeWebview;
    if (!target) return;
    this.renderUnavailableWebview(target, message);
  }

  private renderUnavailableWebview(target: vscode.Webview, message: string): void {
    target.options = { enableScripts: true };
    target.html = getRecoverableSidebarUnavailableHtml(message);
  }

  private mountNormalWebview(target: vscode.Webview): void {
    target.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')
      ]
    };
    target.html = getWebviewHtml(target, this.extensionUri, {
      htmlFileName: 'sidebar.html',
      devEntry: '/src/sidebar/main.ts',
      title: `${EXTENSION_BRAND} Sidebar`,
      rootId: 'sidebar-app'
    });
  }

  private handleStartupReset(): void {
    if (this.disposed) return;
    const wasUnavailable = this.unavailableMessage !== undefined;
    this.unavailableMessage = undefined;
    this.backendApp = undefined;
    this.historySubscription?.dispose();
    this.historySubscription = undefined;
    this.historyRevealSubscription?.dispose();
    this.historyRevealSubscription = undefined;
    this.lastStateMessage = undefined;
    this.inFlightSidebarState = undefined;
    this.historyRequestSeq += 1;
    this.sidebarInvalidationVersion += 1;
    const target = this.activeWebview;
    if (!target) return;
    if (wasUnavailable) {
      this.mountNormalWebview(target);
      return;
    }
    this.postStartupWaiting(this.startup.waiting?.(), target);
    void this.postSidebarStateWhenReady(target, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
  }

  private postStartupWaiting(status: ApplicationStartupWaiting | undefined, target = this.activeWebview): void {
    if (this.disposed || !target || this.unavailableMessage) return;
    void postSidebarWebviewMessage(target, {
      type: SIDEBAR_WAITING_MESSAGE,
      waiting: status ?? null
    }).then(undefined, () => undefined);
  }

  public dispose(): void {
    this.disposed = true;
    this.historyRefreshDirty = false;
    this.historyRequestSeq += 1;
    this.sidebarInvalidationVersion += 1;
    this.inFlightSidebarState = undefined;
    if (this.historyRefreshTimer !== undefined) clearTimeout(this.historyRefreshTimer);
    this.historyRefreshTimer = undefined;
    this.waitingSubscription?.dispose();
    this.resetSubscription?.dispose();
    this.historySubscription?.dispose();
    this.historySubscription = undefined;
    this.historyRevealSubscription?.dispose();
    this.historyRevealSubscription = undefined;
    this.activeWebview = undefined;
    this.webviewVisible = false;
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.activeWebview = webviewView.webview;
    this.webviewVisible = webviewView.visible !== false;
    webviewView.onDidChangeVisibility?.(() => {
      if (this.activeWebview !== webviewView.webview) return;
      const visible = webviewView.visible !== false;
      if (this.webviewVisible === visible) return;
      this.webviewVisible = visible;
      if (!visible) {
        if (this.historyRefreshTimer !== undefined) {
          clearTimeout(this.historyRefreshTimer);
          this.historyRefreshTimer = undefined;
          this.historyRefreshDirty = true;
        }
        return;
      }
      if (this.historyRefreshDirty && !this.historyRefreshInFlight && !this.disposed) {
        this.historyRefreshDirty = false;
        this.historyRefreshInFlight = true;
        void this.postSidebarStateWhenReady(webviewView.webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri)
          .finally(() => {
            this.historyRefreshInFlight = false;
            if (this.historyRefreshDirty && this.webviewVisible) this.scheduleConversationHistoryRefresh();
          });
      }
    });
    webviewView.onDidDispose(() => {
      if (this.activeWebview !== webviewView.webview) return;
      this.activeWebview = undefined;
      this.webviewVisible = false;
      this.historyRequestSeq += 1;
      this.sidebarInvalidationVersion += 1;
      this.inFlightSidebarState = undefined;
      this.historyRefreshDirty = false;
      if (this.historyRefreshTimer !== undefined) clearTimeout(this.historyRefreshTimer);
      this.historyRefreshTimer = undefined;
    });

    webviewView.webview.onDidReceiveMessage((message: SidebarWebviewMessage) => {
      if (message.type === SIDEBAR_RETRY_STARTUP_MESSAGE) {
        void this.startup.retry?.();
        return;
      }

      if (message.type === SIDEBAR_REVEAL_STORAGE_MESSAGE) {
        const command = EXTENSION_COMMAND_IDS?.revealGlobalStorage;
        if (command) void vscode.commands?.executeCommand?.(command);
        return;
      }

      if (message.type === OPEN_CONVERSATION_MESSAGE && message.conversationId) {
        this.openConversationFromSidebar(webviewView.webview, message.conversationId, message.title);
        return;
      }

      if (message.type === NEW_CONVERSATION_MESSAGE) {
        this.createConversationFromSidebar(webviewView.webview, message.projectFolderUri);
        return;
      }

      if (message.type === OPEN_GLOBAL_SETTINGS_MESSAGE) {
        this.openPanelFromSidebar({ kind: 'globalSettings', reuse: true });
        return;
      }

      if (message.type === OPEN_WORKFLOW_SETTINGS_MESSAGE) {
        this.openPanelFromSidebar({ kind: 'workflowSettings', reuse: true });
        return;
      }

      if (message.type === OPEN_AGENT_SETTINGS_MESSAGE) {
        this.openPanelFromSidebar({ kind: 'agentSettings', reuse: true });
        return;
      }

      if (message.type === RENAME_CONVERSATION_MESSAGE && message.conversationId && typeof message.title === 'string') {
        this.renameConversationFromSidebar(webviewView.webview, message.conversationId, message.title);
        return;
      }

      if (message.type === DELETE_CONVERSATION_MESSAGE && message.conversationId) {
        this.deleteConversationFromSidebar(webviewView.webview, message.conversationId);
        return;
      }

      if (
        message.type === ABORT_CONVERSATION_MESSAGE
        && message.conversationId
        && message.requestId
        && message.turnId
        && message.leaseGeneration
      ) {
        this.abortConversationFromSidebar(
          webviewView.webview,
          message.conversationId,
          message.requestId,
          message.turnId,
          message.leaseGeneration
        );
        return;
      }

      if (message.type === SIDEBAR_READY_MESSAGE) {
        if (!this.startup.current?.()) {
          const waiting = this.startup.waiting?.();
          if (waiting) this.postStartupWaiting(waiting, webviewView.webview);
        }
        this.postSidebarStateWhenReady(webviewView.webview, 'currentProject');
        return;
      }

      if (message.type === HISTORY_PAGE_GET_MESSAGE) {
        this.postSidebarStateWhenReady(webviewView.webview, message.scopeKind ?? 'currentProject', message.cursor, message.limit, message.projectFolderUri);
      }
    });

    if (this.unavailableMessage) {
      this.renderUnavailableWebview(webviewView.webview, this.unavailableMessage);
      return;
    }

    this.mountNormalWebview(webviewView.webview);
  }

  public refreshConversationHistory(): void {
    this.sidebarInvalidationVersion += 1;
    this.scheduleConversationHistoryRefresh();
  }

  public refreshOpenConversationPanelStates(): void {
    const target = this.activeWebview;
    if (!target) return;
    if (!this.lastStateMessage) {
      this.scheduleConversationHistoryRefresh();
      return;
    }
    const message = this.withLivePanelState(this.lastStateMessage);
    this.lastStateMessage = message;
    void postSidebarWebviewMessage(target, message);
  }

  /**
   * This window just created, forked or refreshed a Conversation (see ConversationHistoryRevealTarget).
   * When it belongs to the shown scope, the next refresh reads the first page, where that
   * Conversation now sits. Other projects' activity leaves a project page untouched.
   */
  private revealConversationHistoryTop(target: ConversationHistoryRevealTarget): void {
    const scope = this.lastStateMessage?.history.scope;
    if (scope && !conversationHistoryScopeContains(scope, target.projectFolderUri)) return;
    this.lastCursor = undefined;
    // Discard an in-flight page read so it cannot restore the previous page's cursor.
    this.historyRequestSeq += 1;
    this.sidebarInvalidationVersion += 1;
    this.inFlightSidebarState = undefined;
    this.scheduleConversationHistoryRefresh();
  }

  public refreshWorkspaceContext(): void {
    if (
      this.lastStateMessage
      && this.backendApp
      && !this.historyRefreshInFlight
      && this.historyRefreshTimer === undefined
    ) {
      const nextScope = this.backendApp.getCurrentProjectHistoryScope();
      const nextFolders = this.backendApp.getProjectFolderCandidates();
      if (
        sameHistoryScope(this.lastStateMessage.currentProjectScope, nextScope)
        && sameProjectFolders(this.lastStateMessage.projectFolders, nextFolders)
      ) {
        return;
      }
    }
    // A current-project cursor is scoped to the previously active folder. Reset it before resolving
    // the new active editor/workspace folder so an opaque tree cursor cannot cross project scopes.
    if (this.lastScopeKind === 'currentProject') {
      this.lastCursor = undefined;
      this.lastProjectFolderUri = undefined;
    }
    this.historyRequestSeq += 1;
    this.sidebarInvalidationVersion += 1;
    this.inFlightSidebarState = undefined;
    this.scheduleConversationHistoryRefresh();
  }

  private postSidebarStateWhenReady(webview: vscode.Webview, scopeKind: SidebarHistoryScopeKind = 'currentProject', cursor?: string, limit?: number, projectFolderUri?: string): Promise<void> {
    if (this.disposed || this.activeWebview !== webview) return Promise.resolve();
    const requestKey = sidebarStateRequestKey(scopeKind, projectFolderUri, cursor, limit, this.backendApp);
    const version = this.sidebarInvalidationVersion;
    const inFlight = this.inFlightSidebarState;
    if (
      inFlight
      && inFlight.webview === webview
      && inFlight.key === requestKey
      && inFlight.version === version
    ) {
      return inFlight.promise;
    }
    if (this.historyRefreshTimer !== undefined) {
      clearTimeout(this.historyRefreshTimer);
      this.historyRefreshTimer = undefined;
    }
    this.historyRefreshDirty = false;
    const requestSeq = ++this.historyRequestSeq;
    const promise = this.postSidebarState(webview, scopeKind, cursor, limit, projectFolderUri, requestSeq)
      .catch((error) => {
        if (this.disposed || this.activeWebview !== webview || requestSeq !== this.historyRequestSeq) return;
        console.warn('[LimCode] Failed to read sidebar state.', error);
      })
      .finally(() => {
        if (this.inFlightSidebarState?.promise === promise) {
          this.inFlightSidebarState = undefined;
        }
      });
    this.inFlightSidebarState = { webview, key: requestKey, version, promise };
    return promise;
  }

  private scheduleConversationHistoryRefresh(): void {
    if (this.disposed || !this.activeWebview) return;
    this.historyRefreshDirty = true;
    // Pause background sidebar queries while the view is hidden; onDidChangeVisibility flushes on reveal.
    if (!this.webviewVisible) return;
    // Keep the first deadline: a continuous event stream must not postpone the visible refresh.
    // Serialize automatic reads too, so slow reads are not perpetually superseded by newer ones.
    if (this.historyRefreshTimer !== undefined || this.historyRefreshInFlight) return;
    this.historyRefreshTimer = setTimeout(() => {
      this.historyRefreshTimer = undefined;
      const target = this.activeWebview;
      if (this.disposed || !target || !this.webviewVisible) return;
      this.historyRefreshDirty = false;
      this.historyRefreshInFlight = true;
      void this.postSidebarStateWhenReady(target, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri)
        .finally(() => {
          this.historyRefreshInFlight = false;
          if (this.historyRefreshDirty && this.webviewVisible) this.scheduleConversationHistoryRefresh();
        });
    }, 180);
  }

  private openConversationFromSidebar(webview: vscode.Webview, conversationId: string, title?: string): void {
    void this.application().then(async (backendApp) => {
      if (!await backendApp.conversationExists(conversationId)) {
        this.sidebarInvalidationVersion += 1;
        this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
        void vscode.window.showWarningMessage(`${EXTENSION_BRAND}: 该对话已被删除或不再存在。`);
        return;
      }
      // A peer-owned Conversation reports its refusal inside createOrShow without affecting the
      // sidebar or any other Conversation.
      void MainPanel.createOrShow(this.extensionUri, backendApp, {
        conversationId,
        title,
        reuse: true
      });
    }).catch((error) => console.warn('[LimCode] Failed to open sidebar conversation.', error));
  }

  private openPanelFromSidebar(options: MainPanelOptions): void {
    void this.application().then(
      (backendApp) => void MainPanel.createOrShow(this.extensionUri, backendApp, options),
      (error) => console.warn('[LimCode] Failed to open sidebar panel.', error)
    );
  }

  private createConversationFromSidebar(webview: vscode.Webview, projectFolderUri?: string): void {
    void this.application()
      .then((backendApp) => backendApp.createConversation({ projectFolderUri }).then((conversationId) => ({ backendApp, conversationId })))
      .then(({ backendApp, conversationId }) => {
        void MainPanel.createOrShow(this.extensionUri, backendApp, { conversationId });
        this.sidebarInvalidationVersion += 1;
        this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
      })
      .catch((error) => console.warn('[LimCode] Failed to create sidebar conversation.', error));
  }

  private renameConversationFromSidebar(webview: vscode.Webview, conversationId: string, title: string): void {
    const nextTitle = title.trim();
    if (!nextTitle) return;

    void this.application()
      .then(async (backendApp) => {
        await backendApp.waitUntilHydrated();
        const renamed = await backendApp.renameConversationTitle(conversationId, nextTitle);
        if (!renamed) console.warn(`[LimCode] Sidebar rename target not found: ${conversationId}`);
        else MainPanel.refreshConversationTitle(conversationId);
        this.sidebarInvalidationVersion += 1;
        this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
      })
      .catch((error) => console.warn('[LimCode] Failed to rename sidebar conversation.', error));
  }

  private deleteConversationFromSidebar(webview: vscode.Webview, conversationId: string): void {
    void (async () => {
      try {
        const backendApp = await this.application();
        // Null: the conversation no longer exists (another window deleted it meanwhile), which is
        // what the user asked for.
        const deletedConversationIds = await backendApp.deleteConversation(conversationId) ?? [conversationId];
        for (const deletedConversationId of deletedConversationIds) {
          MainPanel.closePanelsByConversationId(deletedConversationId);
        }
        this.sidebarInvalidationVersion += 1;
        await this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
        await this.postConversationOperationResult(webview, 'delete', conversationId, true, undefined, { deletedConversationIds });
      } catch (error) {
        const message = error instanceof Error ? error.message : '删除对话失败。';
        console.warn('[LimCode] Failed to delete sidebar conversation.', error);
        this.sidebarInvalidationVersion += 1;
        await this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
        // Work that did not stop in time is not a refusal: the stop requests stay, deleting again completes.
        const incomplete = isConversationDeleteIncompleteError(error);
        await this.postConversationOperationResult(webview, 'delete', conversationId, false, message,
          incomplete ? { severity: 'warning' } : {});
        if (incomplete) void vscode.window.showWarningMessage(`${EXTENSION_BRAND}：${message}`);
        else void vscode.window.showErrorMessage(`${EXTENSION_BRAND}: ${message}`);
      }
    })();
  }

  private abortConversationFromSidebar(
    webview: vscode.Webview,
    conversationId: string,
    requestId: string,
    turnId: string,
    leaseGeneration: string
  ): void {
    void (async () => {
      try {
        const backendApp = await this.application();
        const outcome = await backendApp.abortConversation(conversationId, requestId, {
          turnId,
          leaseGeneration
        });
        this.sidebarInvalidationVersion += 1;
        await this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
        const ok = outcome.status !== 'stale';
        const message = outcome.status === 'already_satisfied'
          ? outcome.reason === 'target_turn_already_terminal'
            ? '目标回合已经结束；未影响后续排队任务。'
            : '当前对话没有正在执行的回合。'
          : outcome.status === 'stale'
            ? `中断目标状态已变化：${outcome.reason ?? 'turn_not_current'}`
            : undefined;
        await this.postConversationOperationResult(webview, 'abort', conversationId, ok, message, {
          requestId,
          status: outcome.status,
          ...(outcome.turnId ? { turnId: outcome.turnId } : {})
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '终止后台任务失败。';
        console.warn('[LimCode] Failed to abort sidebar conversation.', error);
        this.sidebarInvalidationVersion += 1;
        await this.postSidebarStateWhenReady(webview, this.lastScopeKind, this.lastCursor, undefined, this.lastProjectFolderUri);
        await this.postConversationOperationResult(webview, 'abort', conversationId, false, message, { requestId });
        void vscode.window.showErrorMessage(`${EXTENSION_BRAND}: ${message}`);
      }
    })();
  }

  private async postConversationOperationResult(
    webview: vscode.Webview,
    operation: SidebarConversationOperation,
    conversationId: string,
    ok: boolean,
    message?: string,
    details: {
      requestId?: string;
      status?: 'committed' | 'already_applied' | 'already_satisfied' | 'stale';
      runId?: string;
      deletedConversationIds?: string[];
      severity?: 'warning';
    } = {}
  ): Promise<void> {
    try {
      await postSidebarWebviewMessage(webview, {
        type: CONVERSATION_OPERATION_RESULT_MESSAGE,
        operation,
        conversationId,
        ok,
        ...details,
        ...(message ? { message } : {})
      });
    } catch (error) {
      console.warn('[LimCode] Failed to post sidebar operation result.', error);
    }
  }

  private async postSidebarState(webview: vscode.Webview, scopeKind: SidebarHistoryScopeKind, cursor?: string, limit?: number, projectFolderUri?: string, requestSeq = this.historyRequestSeq): Promise<void> {
    this.lastScopeKind = scopeKind;
    this.lastProjectFolderUri = projectFolderUri;
    this.lastCursor = cursor;
    const backendApp = await this.application();
    let history: ConversationHistoryPageRecord;
    try {
      history = await backendApp.getConversationHistoryPage({ scopeKind, projectFolderUri, cursor, limit });
    } catch (error) {
      if (this.disposed || this.activeWebview !== webview || requestSeq !== this.historyRequestSeq) {
        return;
      }
      console.warn('[LimCode] Failed to read sidebar conversation history page.', error);
      const message = `读取对话列表失败：${error instanceof Error ? error.message : String(error)}`;
      await postSidebarWebviewMessage(webview, {
        type: SIDEBAR_HISTORY_LOAD_ERROR_MESSAGE,
        message
      }).then(undefined, () => undefined);
      return;
    }
    if (this.disposed || this.activeWebview !== webview || requestSeq !== this.historyRequestSeq) {
      return;
    }
    // Later refreshes re-send the page the backend actually resolved (clamped or re-positioned).
    this.lastCursor = history.pageInfo.cursor;
    const activeProjectFolderUri = projectFolderUri
      ?? (history.scope.kind === 'project' ? history.scope.folderUri : undefined);
    const message: SidebarStateMessage = this.withLivePanelState({
      type: SIDEBAR_STATE_MESSAGE,
      history,
      activeScopeKind: scopeKind,
      ...(activeProjectFolderUri ? { activeProjectFolderUri } : {}),
      currentProjectScope: backendApp.getCurrentProjectHistoryScope(),
      projectFolders: backendApp.getProjectFolderCandidates(),
      openConversations: []
    }, backendApp);
    this.lastStateMessage = message;
    await postSidebarWebviewMessage(webview, message);
  }

  private withLivePanelState(message: SidebarStateMessage, backendApp = this.backendApp): SidebarStateMessage {
    if (!backendApp) return message;
    return {
      ...message,
      currentProjectScope: backendApp.getCurrentProjectHistoryScope(),
      projectFolders: backendApp.getProjectFolderCandidates(),
      openConversations: MainPanel.getOpenConversationPanelStates()
    };
  }
}

function sidebarStateRequestKey(
  scopeKind: SidebarHistoryScopeKind,
  projectFolderUri: string | undefined,
  cursor: string | undefined,
  limit: number | undefined,
  backendApp: ApplicationFacade | undefined
): string {
  let resolvedScope = `${scopeKind}:${projectFolderUri ?? ''}`;
  if (scopeKind === 'currentProject' && backendApp) {
    const current = backendApp.getCurrentProjectHistoryScope();
    resolvedScope = current.kind === 'project' ? `project:${current.folderUri}` : current.kind;
  } else if (scopeKind === 'all' || scopeKind === 'unbound') {
    resolvedScope = scopeKind;
  }
  return `${resolvedScope}\0${cursor ?? ''}\0${limit ?? ''}`;
}

function sameHistoryScope(left: ConversationHistoryScope, right: ConversationHistoryScope): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind !== 'project' || right.kind !== 'project' || left.folderUri === right.folderUri;
}

function sameProjectFolders(
  left: readonly ProjectFolderCandidateRecord[],
  right: readonly ProjectFolderCandidateRecord[]
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].uri !== right[i].uri || left[i].name !== right[i].name || left[i].index !== right[i].index) {
      return false;
    }
  }
  return true;
}

function conversationHistoryScopeContains(scope: ConversationHistoryScope, projectFolderUri: string | undefined): boolean {
  if (scope.kind === 'all') return true;
  if (scope.kind === 'unbound') return projectFolderUri === undefined;
  return scope.folderUri === projectFolderUri;
}

function postSidebarWebviewMessage(webview: vscode.Webview, message: unknown): Thenable<boolean> {
  return webview.postMessage(toStructuredClonePlainData(message, 'sidebar webview message'));
}

function getRecoverableSidebarUnavailableHtml(message: string): string {
  const nonce = randomUUID().replace(/-/g, '');
  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(EXTENSION_BRAND)} 无法启动</title>
  <style>
    html, body {
      min-height: 100%;
      margin: 0;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-sideBar-background, var(--vscode-editor-background, #1e1e1e));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    }
    main { box-sizing: border-box; padding: 18px 14px; }
    .eyebrow {
      color: var(--vscode-errorForeground, #f48771);
      font-size: 11px;
      font-weight: 650;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1 { margin: 8px 0 8px; font-size: 16px; line-height: 1.35; }
    p { margin: 0; color: var(--vscode-descriptionForeground, #a0a0a0); font-size: 12px; line-height: 1.55; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
    button {
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 4px;
      padding: 6px 12px;
      font-size: 12px;
      font-family: inherit;
    }
    button.primary {
      color: var(--vscode-button-foreground, #fff);
      background: var(--vscode-button-background, #0e639c);
    }
    button.primary:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
    button.secondary {
      color: var(--vscode-button-secondaryForeground, #d4d4d4);
      background: var(--vscode-button-secondaryBackground, #3a3d41);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
    pre {
      margin: 14px 0 0;
      padding: 10px;
      overflow-wrap: anywhere;
      white-space: pre-wrap;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-textCodeBlock-background, #181818);
      border: 1px solid var(--vscode-panel-border, #454545);
      border-radius: 5px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main role="alert">
    <div class="eyebrow">${escapeHtml(EXTENSION_BRAND)}</div>
    <h1>运行时无法启动</h1>
    <p>扩展已停止写入。排除问题后可直接点击下方按钮重试启动，或打开数据目录检查。</p>
    <div class="actions">
      <button type="button" class="primary" id="retry-startup">重试启动</button>
      <button type="button" class="secondary" id="reveal-storage">打开数据目录</button>
    </div>
    <pre>${escapeHtml(message)}</pre>
  </main>
  <script nonce="${nonce}">
    const vscodeApi = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
    document.getElementById('retry-startup')?.addEventListener('click', () => {
      vscodeApi?.postMessage({ type: '${SIDEBAR_RETRY_STARTUP_MESSAGE}' });
    });
    document.getElementById('reveal-storage')?.addEventListener('click', () => {
      vscodeApi?.postMessage({ type: '${SIDEBAR_REVEAL_STORAGE_MESSAGE}' });
    });
  </script>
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
