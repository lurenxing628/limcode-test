import * as vscode from 'vscode';
import type { VscodeReliableKernelApplicationFacade } from '../backend/application/reliableKernel/VscodeReliableKernelApplicationFacade';
import type { DataRootUnavailableReason } from '../backend/reliableKernel/runtimeDataRootRelocation';
import { EXTENSION_BRAND, EXTENSION_COMMAND_IDS } from '../shared/extensionIdentity';
import { ApplicationStartup } from './ApplicationStartup';
import { registerCommands } from './commands/registerCommands';
import { MainPanel } from './panels/MainPanel';
import { stopRuntimeDataSetUpgrades } from './runtimeDataSetUpgradeLifetime';
import { registerSidebarEntryView } from './views/SidebarEntryView';

let backendApp: VscodeReliableKernelApplicationFacade | undefined;
let exclusiveMaintenanceParticipant: { dispose(): Promise<void>; unregister(): Promise<void> } | undefined;
let activeStartup: ApplicationStartup | undefined;
let activeContext: vscode.ExtensionContext | undefined;
let activeOpenController: AbortController | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const activationStartedAt = Date.now();
  const startup = new ApplicationStartup();
  activeStartup = startup;
  activeContext = context;

  // Register every VS Code-owned surface before loading the reliable Runtime graph. In particular,
  // onView activation can now resolve the sidebar and paint its lightweight shell immediately.
  MainPanel.registerSerializer(context, startup);
  registerCommands(context, startup);
  registerSidebarEntryView(context, startup);
  void import('./lanMobileAccess').then(({ restoreLanMobileAccess }) => restoreLanMobileAccess(context, startup));
  console.log(`${EXTENSION_BRAND} visible surfaces registered in ${Date.now() - activationStartedAt}ms.`);

  // Runtime evaluation is demand-started by the first command or Webview handshake. A sidebar
  // activation therefore gets to fetch and mount its small bundle before CommonJS evaluates the
  // much larger backend graph; no timing-based delay is involved.
  startup.setStarter(() => {
    if (activeStartup === startup) void startApplication(context, startup, activationStartedAt);
  });
}

async function startApplication(
  context: vscode.ExtensionContext,
  startup: ApplicationStartup,
  activationStartedAt: number
): Promise<void> {
  activeOpenController?.abort();
  const openController = typeof AbortController === 'function' ? new AbortController() : undefined;
  activeOpenController = openController;
  let failingParticipant: { dispose(): Promise<void>; unregister(): Promise<void> } | undefined;
  try {
    const moduleStartedAt = Date.now();
    const { VscodeReliableKernelApplicationFacade } = await import(
      '../backend/application/reliableKernel/VscodeReliableKernelApplicationFacade'
    );
    const moduleLoadedAt = Date.now();
    const {
      mergeHistoricalDataSetsInBackground, openWithRuntimeDataSetSelection,
      upgradeHistoricalDataSetsOnStartup
    } = await import('./commands/runtimeDataSetManagement');
    const dataRootCommands = await import('./commands/dataRootRelocation');
    // Another window may hold the data directory (a migration, a large merge, or it is opening):
    // after a second the shell and a notification say why and for how long; never opens past it.
    const { createRuntimeOpeningWaitPresenter } = await import('./runtimeOpeningWait');
    const openingWait = createRuntimeOpeningWaitPresenter((status) => startup.reportWaiting(status));
    // A window that reloaded for a data-directory move waits on the old directory until the move
    // ends; it says so at once. A move whose process is gone is undone first.
    const waiting = await dataRootCommands.beforeDataRootOpen(context).catch((error) => {
      console.warn(`${EXTENSION_BRAND} data root relocation check failed.`, error);
      return undefined;
    });
    if (waiting) openingWait.announce(`${waiting}；未发送的输入已保留。`);
    let application: Awaited<ReturnType<typeof VscodeReliableKernelApplicationFacade.open>>;
    try {
      application = await openWithRuntimeDataSetSelection(context, () => VscodeReliableKernelApplicationFacade.open(context, {
        onRuntimeWait: (wait) => { if (activeStartup === startup) openingWait.onWait(wait); },
        // Taken: nothing stale stays on screen while the Runtime opens (or a library has to be picked).
        onRuntimeWaitOver: () => { if (activeStartup === startup) openingWait.settle(); },
        ...(openController ? { signal: openController.signal } : {}),
        onRuntimeFailure: {
          beforeClose: async () => {
            if (activeStartup !== startup || backendApp !== application) return;
            const participant = exclusiveMaintenanceParticipant;
            if (!participant) return;
            failingParticipant = participant;
            await participant.dispose().catch(() => undefined);
          },
          afterClose: async () => {
            const participant = failingParticipant
              ?? (activeStartup === startup && backendApp === application ? exclusiveMaintenanceParticipant : undefined);
            failingParticipant = undefined;
            if (!participant) return;
            if (exclusiveMaintenanceParticipant === participant) exclusiveMaintenanceParticipant = undefined;
            await participant.unregister().catch(() => undefined);
          }
        }
      }));
    } finally {
      openingWait.end();
      if (activeOpenController === openController) activeOpenController = undefined;
    }
    const applicationOpenedAt = Date.now();

    // Deactivation may race a slow filesystem/SQLite open. Publish the result so deactivate() can
    // close it, but never attach late watchers or recovery work to an obsolete activation.
    if (activeStartup !== startup) {
      startup.resolve(application);
      await application.dispose();
      return;
    }

    backendApp = application;
    startup.resolve(application);
    void dataRootCommands.afterDataRootOpened(context, application.dataRootPath(), startup)
      .catch((error) => console.warn(`${EXTENSION_BRAND} data root follow-up failed.`, error));

    console.log(
      `${EXTENSION_BRAND} reliable SQLite/CAS Runtime is active `
      + `(module ${moduleLoadedAt - moduleStartedAt}ms, open ${applicationOpenedAt - moduleLoadedAt}ms, `
      + `total ${applicationOpenedAt - activationStartedAt}ms).`
    );

    // These modules are not needed to paint or handshake with a Webview. Load them only after the
    // Runtime barrier opens so they cannot extend the synchronous activation path.
    void import('./watchers/GlobalSettingsWatcher').then(
      ({ registerGlobalSettingsWatcher }) => {
        if (activeStartup === startup && backendApp === application && !application.isClosedOrFailed?.()) {
          registerGlobalSettingsWatcher(context, application);
        }
      },
      (error) => console.error(`${EXTENSION_BRAND} settings watcher failed to load.`, error)
    );
    // Other windows may later ask for a short exclusive window (historical merge); take part.
    void import('./runtimeExclusiveMaintenance').then(
      ({ startExclusiveMaintenanceParticipant, takeNoticeKeptAcrossReload }) => {
        if (activeStartup !== startup || backendApp !== application || application.isClosedOrFailed?.()) return;
        exclusiveMaintenanceParticipant = startExclusiveMaintenanceParticipant(application, {
          isCurrent: () => activeStartup === startup && backendApp === application && !application.isClosedOrFailed?.(),
          windowState: context.workspaceState,
          // Unsent input typed within the composer's save delay is written before a reload.
          saveDrafts: () => MainPanel.saveComposerDrafts((clientId, message) => application.postToWebview(clientId, message)),
          onRegistered: () => {
            if (activeStartup === startup && backendApp === application && !application.isClosedOrFailed?.()) {
              application.handoffOpeningMaintenanceRegistration?.();
            }
          }
        });
        // The user's operation gave way to another window's maintenance, which then reloaded this one.
        // Valid by when this window reopened, not by how long it then waited for that maintenance.
        const kept = takeNoticeKeptAcrossReload(context.workspaceState, activationStartedAt);
        if (kept) void vscode.window.showWarningMessage(`${EXTENSION_BRAND} 重载前：${kept}`);
      },
      (error) => console.warn(`${EXTENSION_BRAND} exclusive maintenance participation failed to start.`, error)
    );
    void import('../backend/application/runtimeBuildInfo').then(
      ({ RUNTIME_BUILD_INFO }) => console.log(
        `${EXTENSION_BRAND} Runtime build information.`,
        JSON.stringify(RUNTIME_BUILD_INFO)
      ),
      (error) => console.warn(`${EXTENSION_BRAND} Runtime build information is unavailable.`, error)
    );

    // Promise continuations already waiting on ApplicationStartup (sidebar state or a restored
    // panel) run before this next-turn recovery kickoff and therefore enqueue their bounded visible
    // reads ahead of background scans on the single SQLite worker.
    setImmediate(() => {
      if (activeStartup !== startup || backendApp !== application || application.isClosedOrFailed?.()) return;
      const isCurrent = () => activeStartup === startup && backendApp === application && !application.isClosedOrFailed?.();
      // Old data sets are upgraded, then merged online into this Runtime, both in the background.
      void upgradeHistoricalDataSetsOnStartup(context, isCurrent)
        .catch(error => console.error(`${EXTENSION_BRAND} historical data upgrade failed.`, error))
        .then(() => mergeHistoricalDataSetsInBackground(context, application, isCurrent))
        .catch(error => console.error(`${EXTENSION_BRAND} historical data merge failed.`, error));
      const recoveryStartedAt = Date.now();
      void application.startRuntimeRecovery().then(
        () => console.log(`${EXTENSION_BRAND} reliable Runtime recovery converged in ${Date.now() - recoveryStartedAt}ms.`),
        (error) => {
          if (error instanceof Error && error.name === 'AbortError') return;
          console.error(`${EXTENSION_BRAND} reliable Runtime recovery failed.`, error);
          const message = error instanceof Error ? error.message : String(error);
          void vscode.window.showErrorMessage(`${EXTENSION_BRAND} 运行数据恢复失败：${message}`);
        }
      );
    });
  } catch (error) {
    if (activeOpenController === openController) activeOpenController = undefined;
    startup.reject(error);
    if (activeStartup !== startup) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${EXTENSION_BRAND} reliable Runtime failed to open.`, error);
    if ((error as { code?: unknown } | null)?.code === 'data-root-unavailable') {
      // Never an empty history in place of an unmounted drive: offer retry or the old directory.
      void import('./commands/dataRootRelocation')
        .then(({ offerDataRootRecovery }) => offerDataRootRecovery(context, startup, `${EXTENSION_BRAND} ${message}`,
          (error as { reason?: DataRootUnavailableReason }).reason, error))
        .catch((offerError) => console.error(`${EXTENSION_BRAND} data root recovery prompt failed.`, offerError));
      return;
    }
    void Promise.resolve(vscode.window.showErrorMessage(
      `${EXTENSION_BRAND} 运行时无法启动：${message}`,
      '重试启动',
      '打开数据目录'
    )).then((choice) => {
      if (activeStartup !== startup) return;
      if (choice === '重试启动') {
        void startup.retry();
      } else if (choice === '打开数据目录' && EXTENSION_COMMAND_IDS?.revealGlobalStorage) {
        void vscode.commands.executeCommand(EXTENSION_COMMAND_IDS.revealGlobalStorage);
      }
    }, () => undefined);
  }
}

export async function deactivate(): Promise<void> {
  const openController = activeOpenController;
  activeOpenController = undefined;
  openController?.abort();
  const startup = activeStartup;
  activeStartup = undefined;
  const app = backendApp;
  backendApp = undefined;
  const context = activeContext;
  activeContext = undefined;
  const participant = exclusiveMaintenanceParticipant;
  exclusiveMaintenanceParticipant = undefined;
  // Leaving, not gone: until the Runtime (and its Host liveness record) closed, other windows'
  // requests wait for this window instead of taking it for an older version.
  const participation = participant ? participant.dispose().catch(() => undefined) : Promise.resolve();
  // Stop the current application's work immediately while any in-flight historical upgrade
  // finishes its durable boundary, including history commands used without a running Runtime.
  const upgrades = context ? stopRuntimeDataSetUpgrades(context) : Promise.resolve();
  const pending = startup?.pending();
  const disposal = app ? app.dispose() : pending?.then(application => application.dispose(), () => undefined);
  const [disposed] = await Promise.allSettled([disposal, upgrades, participation]);
  if (disposed.status === 'rejected') throw disposed.reason;
  // Closed: the registration goes last. A Runtime that failed to close stays registered as leaving.
  await participant?.unregister().catch(() => undefined);
}
