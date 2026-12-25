import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { StorageDataResetResult } from '../../backend/capabilities/types';
import { MainPanel, type MainPanelOptions } from '../panels/MainPanel';
import type { ApplicationFacade } from '../ApplicationFacade';
import type { ApplicationStartup } from '../ApplicationStartup';
import type { ExclusiveMaintenanceParticipantHost } from '../runtimeExclusiveMaintenance';
import { EXTENSION_BRAND, EXTENSION_COMMAND_IDS } from '../../shared/extensionIdentity';

export function registerCommands(context: vscode.ExtensionContext, startup: ApplicationStartup): void {
  const runtimeDataSetsCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.manageRuntimeDataSets, async () => {
    try {
      const { manageRuntimeDataSets } = await import('./runtimeDataSetManagement');
      await manageRuntimeDataSets(context, startup);
    } catch (error) {
      await vscode.window.showErrorMessage(`历史与存储管理失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const mergeAllHistoryCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.mergeAllRuntimeHistory, async () => {
    try {
      const { mergeAllRuntimeHistory } = await import('./runtimeDataSetManagement');
      await mergeAllRuntimeHistory(context, startup);
    } catch (error) {
      await vscode.window.showErrorMessage(`合并旧数据失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const openPanelCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.openPanel, async (options?: unknown) => {
    const backendApp = await readyApplication(startup);
    if (!backendApp) return;
    // Claim-before-open resolves after the panel is shown, an existing one is focused, or a
    // peer-owned Conversation has reported its per-Conversation refusal.
    await MainPanel.createOrShow(context.extensionUri, backendApp, await resolveOpenPanelOptions(backendApp, options));
  });

  const revealGlobalStorageCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.revealGlobalStorage, async () => {
    try {
      const storageRootUri = await resolveStorageRootUriWithoutStartup(context, startup);
      const { sameFsPath } = await import('../../backend/capabilities/vscodeStorage/globalStatus');
      if (sameFsPath(storageRootUri.fsPath, context.globalStorageUri.fsPath)) {
        await vscode.workspace.fs.createDirectory(storageRootUri);
        await vscode.commands.executeCommand('revealFileInOS', storageRootUri);
        return;
      }
      let accessible = false;
      try {
        await vscode.workspace.fs.stat(storageRootUri);
        accessible = true;
      } catch {
        accessible = false;
      }
      if (accessible) {
        await vscode.commands.executeCommand('revealFileInOS', storageRootUri);
        return;
      }
      const existingParent = await findExistingParentDirectory(storageRootUri.fsPath);
      const actions: string[] = [];
      if (existingParent) actions.push('打开上级目录');
      actions.push('回到旧数据目录');
      const choice = await vscode.window.showWarningMessage(
        `${EXTENSION_BRAND} 自定义数据目录当前不存在或不可访问：${storageRootUri.fsPath}。为避免在未挂载路径上静默创建空目录，未自动新建。`,
        ...actions
      );
      if (choice === '打开上级目录' && existingParent) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(existingParent));
      } else if (choice === '回到旧数据目录') {
        await vscode.commands.executeCommand(EXTENSION_COMMAND_IDS.returnToPreviousDataRoot);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`${EXTENSION_BRAND} 打开数据目录失败：${message}`);
    }
  });

  const resetDevelopmentDataCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.resetDevelopmentData, async () => {
    const dataRoot = (await resolveStorageRootUriWithoutStartup(context, startup)).fsPath;
    const confirmed = await vscode.window.showWarningMessage(
      `归档并重置 ${EXTENSION_BRAND} 开发数据？`,
      {
        modal: true,
        detail: `当前历史挪到备份目录，打开一个空的新历史；挪走的历史在“未能合并的旧数据”里可以只读查看，也可以选择重新合并。备份仍占用磁盘空间。\n\n${dataRoot}`
      },
      '归档并重置'
    );
    if (confirmed !== '归档并重置') return;

    try {
      const backendApp = startup.current();
      const result = backendApp
        ? await backendApp.resetDevelopmentData()
        : await resetDevelopmentDataOffline(context, startup);
      const detail = result.backupPath
        ? `旧数据已归档到：${result.backupPath}`
        : '当前 data root 中没有需要归档的旧数据。';
      await vscode.window.showInformationMessage(`${EXTENSION_BRAND} 开发数据已重置。${detail}`);
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`${EXTENSION_BRAND} 数据重置失败：${message}`);
    }
  });

  const inspectReliabilityCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.inspectReliability, async (options?: unknown) => {
    if (context.extensionMode !== vscode.ExtensionMode.Development) {
      await vscode.window.showInformationMessage('可靠性 inspector 仅在 Extension Development Host 中开放。');
      return;
    }
    let conversationId = requestedConversationId(options);
    const backendApp = startup.current();
    if (!backendApp) {
      if (conversationId === '__storage__') {
        const { showRuntimeStorage } = await import('./runtimeDataSetManagement');
        await showRuntimeStorage(context, undefined, startup);
        return;
      }
      const selected = await vscode.window.showQuickPick([
        { label: '磁盘占用（按需统计）', description: '正文、SQLite、临时文件和历史备份（离线）', action: 'storage' as const },
        { label: '当前启动状态与失败诊断', description: '不等待运行时启动，输出当前启动门控状态与错误信息', action: 'diagnostics' as const }
      ], { placeHolder: '运行时尚未就绪，选择离线诊断范围' });
      if (!selected) return;
      if (selected.action === 'storage') {
        const { showRuntimeStorage } = await import('./runtimeDataSetManagement');
        await showRuntimeStorage(context, undefined, startup);
        return;
      }
      const storageRootUri = await resolveStorageRootUriWithoutStartup(context, startup);
      const startupError = startup.error?.();
      const snapshot = {
        startup: {
          state: startupError !== undefined ? 'failed' : (startup.pending?.() ? 'starting' : 'idle'),
          waiting: startup.waiting?.() ?? null,
          error: startupError !== undefined ? formatDiagnosticError(startupError) : null
        },
        storageRootPath: storageRootUri.fsPath
      };
      const document = await vscode.workspace.openTextDocument({
        language: 'json',
        content: `${JSON.stringify(snapshot, null, 2)}\n`
      });
      await vscode.window.showTextDocument(document, { preview: true });
      return;
    }
    if (conversationId === undefined) {
      const entries = backendApp.getConversationHistoryEntries();
      const selected = await vscode.window.showQuickPick([
        { label: '磁盘占用（按需统计）', description: '正文、SQLite、临时文件和历史备份', conversationId: '__storage__' },
        { label: 'Data root（全局）', description: 'writer、StorageHead、WAL、receipt 与全部 loaded Stable ID', conversationId: '' },
        ...entries.map((entry) => ({
          label: entry.title || entry.id,
          description: entry.id,
          conversationId: entry.id
        }))
      ], { placeHolder: '选择可靠性 inspector 范围' });
      if (!selected) return;
      conversationId = selected.conversationId;
    }
    if (conversationId === '__storage__') {
      const { showRuntimeStorage } = await import('./runtimeDataSetManagement');
      await showRuntimeStorage(context, undefined, startup);
      return;
    }
    const snapshot = await backendApp.inspectReliability(conversationId || undefined);
    const document = await vscode.workspace.openTextDocument({
      language: 'json',
      // The worker's SQLite pragma diagnostics are BigInt, which JSON cannot hold: decimal text.
      content: `${JSON.stringify(snapshot, (_key, value: unknown) => typeof value === 'bigint' ? value.toString() : value, 2)}\n`
    });
    await vscode.window.showTextDocument(document, { preview: true });
  });

  const dataRootCommands = [
    // `request` carries the settings page that asked ({ clientId }); its confirmations appear there.
    [EXTENSION_COMMAND_IDS.relocateDataRoot, '迁移数据目录失败', async (request?: unknown) => {
      const { relocateDataRoot } = await import('./dataRootRelocation');
      // Started from the settings page: from there until it ended (confirmation, a preparation of
      // possibly minutes, coordination, undo) no other window's maintenance reloads this window.
      const release = await holdRelocation(startup, request);
      try {
        await relocateDataRoot(context, startup, request);
      } finally {
        release();
      }
    }],
    [EXTENSION_COMMAND_IDS.returnToPreviousDataRoot, '回到旧数据目录失败', async (request?: unknown) => {
      const { returnToPreviousDataRoot } = await import('./dataRootRelocation');
      await returnToPreviousDataRoot(context, startup, request);
    }],
    [EXTENSION_COMMAND_IDS.deletePreviousDataRoot, '删除旧数据目录失败', async (request?: unknown) => {
      const { deletePreviousDataRoot } = await import('./dataRootRelocation');
      await deletePreviousDataRoot(context, startup, request);
    }],
    [EXTENSION_COMMAND_IDS.cleanupBackups, '清理备份失败', async (request?: unknown) => {
      const { cleanupBackups } = await import('./backupCleanup');
      await cleanupBackups(context, startup, request);
    }],
    [EXTENSION_COMMAND_IDS.lanMobileAccess, '远程访问失败', async (request?: unknown) => {
      const { lanMobileAccessCommand } = await import('../lanMobileAccess');
      await lanMobileAccessCommand(context, startup, request);
    }]
  ] as const;
  const dataRootCommandDisposables = dataRootCommands.map(([commandId, failure, run]) => vscode.commands.registerCommand(commandId, async (request?: unknown) => {
    try {
      await run(request);
    } catch (error) {
      await vscode.window.showErrorMessage(`${failure}：${error instanceof Error ? error.message : String(error)}`);
    }
  }));

  context.subscriptions.push(
    openPanelCommand, revealGlobalStorageCommand, resetDevelopmentDataCommand, inspectReliabilityCommand, runtimeDataSetsCommand, mergeAllHistoryCommand,
    ...dataRootCommandDisposables
  );
}

/** See the relocateDataRoot command: only a relocation started from a settings page (`{ clientId }`) runs here. */
async function holdRelocation(startup: ApplicationStartup, request: unknown): Promise<() => void> {
  const host = startup.current() as Partial<ExclusiveMaintenanceParticipantHost> | undefined;
  if (typeof (request as { clientId?: unknown } | undefined)?.clientId !== 'string' || typeof host?.exclusiveMaintenanceTarget !== 'function') {
    return () => undefined;
  }
  const { holdOwnExclusiveMaintenanceWork } = await import('../runtimeExclusiveMaintenance');
  return holdOwnExclusiveMaintenanceWork(host as ExclusiveMaintenanceParticipantHost, { operation: 'data-root-relocation', activity: '迁移数据目录' });
}

async function readyApplication(startup: ApplicationStartup): Promise<ApplicationFacade | undefined> {
  try {
    return await startup.wait();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await vscode.window.showErrorMessage(`${EXTENSION_BRAND} 运行时无法启动：${message}`);
    return undefined;
  }
}

export function registerUnavailableCommands(context: vscode.ExtensionContext, message: string): void {
  const displayMessage = `${EXTENSION_BRAND} 运行时无法启动：${message}`;
  const openPanelCommand = vscode.commands.registerCommand(EXTENSION_COMMAND_IDS.openPanel, () => {
    MainPanel.createUnavailable(message);
  });
  const unavailableCommands = [
    EXTENSION_COMMAND_IDS.revealGlobalStorage,
    EXTENSION_COMMAND_IDS.resetDevelopmentData,
    EXTENSION_COMMAND_IDS.inspectReliability
  ].map((commandId) => vscode.commands.registerCommand(commandId, async () => {
    await vscode.window.showErrorMessage(displayMessage);
  }));
  context.subscriptions.push(openPanelCommand, ...unavailableCommands);
}

function requestedConversationId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const conversationId = (value as { conversationId?: unknown }).conversationId;
  return typeof conversationId === 'string' ? conversationId.trim() : undefined;
}

async function resolveOpenPanelOptions(backendApp: ApplicationFacade, value: unknown): Promise<MainPanelOptions> {
  const options = openPanelOptions(value);
  if (options.kind !== undefined && options.kind !== 'chat') return options;
  await backendApp.waitUntilHydrated();
  if (options.conversationId) {
    return {
      ...options,
      title: options.title ?? backendApp.getConversationDisplayTitle(options.conversationId)
    };
  }
  const existing = backendApp.getConversationHistoryEntries()[0];
  const conversationId = existing?.id ?? await backendApp.createConversation();
  return {
    ...options,
    conversationId,
    title: options.title ?? existing?.title ?? backendApp.getConversationDisplayTitle(conversationId),
    reuse: options.reuse ?? true
  };
}

function openPanelOptions(value: unknown): MainPanelOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const options: MainPanelOptions = {};
  if (typeof record.conversationId === 'string' && record.conversationId.trim()) options.conversationId = record.conversationId.trim();
  if (typeof record.title === 'string' && record.title.trim()) options.title = record.title.trim();
  if (record.kind === 'chat' || record.kind === 'globalSettings' || record.kind === 'workflowSettings' || record.kind === 'agentSettings' || record.kind === 'planDetail') options.kind = record.kind;
  if (typeof record.toolCallId === 'string' && record.toolCallId.trim()) options.toolCallId = record.toolCallId.trim();
  if (typeof record.planProposalId === 'string' && record.planProposalId.trim()) options.planProposalId = record.planProposalId.trim();
  if (typeof record.reuse === 'boolean') options.reuse = record.reuse;
  return options;
}

async function resolveStorageRootUriWithoutStartup(
  context: vscode.ExtensionContext,
  startup: ApplicationStartup
): Promise<vscode.Uri> {
  const current = startup.current?.();
  if (current) return current.getStorageRootUri();
  const { loadCommittedGlobalStatus, loadGlobalStatus, resolveDataRootUri } = await import(
    '../../backend/capabilities/vscodeStorage/globalStatus'
  );
  try {
    const status = await loadCommittedGlobalStatus(context);
    return resolveDataRootUri(context, status.dataRootPath);
  } catch {
    try {
      return resolveDataRootUri(context, loadGlobalStatus(context).dataRootPath);
    } catch {
      return context.globalStorageUri;
    }
  }
}

/**
 * Independent offline archive-and-reset path when Runtime startup failed closed (e.g. pending
 * pointer, schema drift, corrupt root, corrupt selection). Uses openUnderCurrentDataRootAdmission
 * to stay on the current committed data root, refuses unfinished/unpublished data-root relocations,
 * validates symlinks before creating any maintenance lock directory, verifies Runtime hosts are
 * offline, archives the unusable root (and corrupt selection raw bytes if needed) into
 * `<scope>/.limcode-runtime-reset-backups/<timestamp>-<id8>`, initializes a clean current-epoch
 * root, and ensures a valid selection pointer is published.
 */
async function resetDevelopmentDataOffline(
  context: vscode.ExtensionContext,
  startup: ApplicationStartup
): Promise<StorageDataResetResult> {
  const [
    { loadCommittedGlobalStatus, normalizeStatusDataRootPath, resolveDataRootUri, sameFsPath },
    {
      assertDataRootAvailable,
      DATA_ROOT_RELOCATION_MARKER_FILE,
      dataRootRelocationOwnerState
    },
    { RUNTIME_KERNEL_EPOCH },
    {
      assertRuntimeHostsOffline,
      openUnderCurrentDataRootAdmission,
      runtimeHostLivenessDirectory,
      runtimeMaintenanceClaimPath,
      withRuntimeMaintenance
    },
    {
      assertConfigurationRootRuntimesOffline,
      completeVscodeRuntimeDataSetSelection,
      createVscodeRootAuthority,
      inspectVscodeRuntimeDataSetSelection,
      publishDefaultSelectionAfterOfflineReset,
      resolveVscodeRuntimeDataRoot,
      VSCODE_RUNTIME_RESET_BACKUPS_DIRECTORY,
      VSCODE_RUNTIME_SELECTION_FILE
    },
    {
      archiveCurrentRuntimeRootForReset,
      VscodeReliableKernelCutoverCoordinator
    },
    { runRuntimeDataSetUpgrade }
  ] = await Promise.all([
    import('../../backend/capabilities/vscodeStorage/globalStatus'),
    import('../../backend/reliableKernel/runtimeDataRootRelocation'),
    import('../../backend/reliableKernel/contracts'),
    import('../../backend/reliableKernel/runtimeHostControl'),
    import('../../backend/reliableKernel/vscodeRootAuthority'),
    import('../../backend/application/reliableKernel/VscodeReliableKernelCutoverCoordinator'),
    import('../runtimeDataSetUpgradeLifetime')
  ]);

  const readCurrentConfigurationRoot = async (): Promise<string> => {
    const status = await loadCommittedGlobalStatus(context);
    const root = path.resolve(resolveDataRootUri(context, status.dataRootPath).fsPath);
    if (normalizeStatusDataRootPath(context, status.dataRootPath)) {
      await assertDataRootAvailable(root, status.dataRootId);
    }
    return root;
  };

  const outcome = await runRuntimeDataSetUpgrade(context, (signal) => openUnderCurrentDataRootAdmission<
    { delegated: true } | { delegated: false; result: StorageDataResetResult }
  >(readCurrentConfigurationRoot, async () => {
    if (startup.current?.()) return { delegated: true };
    const status = await loadCommittedGlobalStatus(context);
    const configurationRootPath = path.resolve(resolveDataRootUri(context, status.dataRootPath).fsPath);
    await assertNoSymbolicPathOrMissing(configurationRootPath, configurationRootPath);
    await assertNoUnfinishedDataRootRelocation(
      configurationRootPath,
      DATA_ROOT_RELOCATION_MARKER_FILE,
      status.pendingRelocation,
      sameFsPath,
      dataRootRelocationOwnerState
    );

    const selectionInspection = await inspectVscodeRuntimeDataSetSelection(configurationRootPath);
    const runtimeScopeRootPath = selectionInspection.state === 'valid'
      ? selectionInspection.runtimeScopeRootPath
      : configurationRootPath;
    const runtimeDataRootPath = resolveVscodeRuntimeDataRoot({ globalStoragePath: runtimeScopeRootPath });
    const authority = createVscodeRootAuthority({ configurationRootPath, runtimeDataRootPath });
    const paths = authority.expectedPaths();
    const controlRootPath = path.dirname(paths.rootPointerPath);
    const controlRootName = path.basename(controlRootPath);
    const backupRootPath = path.join(runtimeScopeRootPath, VSCODE_RUNTIME_RESET_BACKUPS_DIRECTORY);
    const maintenanceClaimPath = runtimeMaintenanceClaimPath(paths);

    // Check every target path (including scope root and maintenance claim) BEFORE acquiring
    // maintenance so acquireMaintenanceClaim's mkdir can never traverse a symlink outside root.
    const symlinkTargets = [
      runtimeScopeRootPath,
      maintenanceClaimPath,
      controlRootPath,
      paths.dataRootPath,
      runtimeHostLivenessDirectory(paths),
      backupRootPath,
      ...(selectionInspection.state === 'corrupt' ? [selectionInspection.selectionPath] : [])
    ];
    for (const target of symlinkTargets) {
      await assertNoSymbolicPathOrMissing(configurationRootPath, target);
    }
    if (selectionInspection.state !== 'valid') {
      await assertConfigurationRootRuntimesOffline(configurationRootPath);
    }

    const result = await withRuntimeMaintenance(paths, async (): Promise<StorageDataResetResult> => {
      for (const target of symlinkTargets) {
        await assertNoSymbolicPathOrMissing(configurationRootPath, target);
      }
      if (selectionInspection.state === 'valid') {
        await assertRuntimeHostsOffline(paths);
        const archive = await archiveCurrentRuntimeRootForReset(authority, runtimeScopeRootPath, configurationRootPath);
        await new VscodeReliableKernelCutoverCoordinator(authority, runtimeScopeRootPath).ensureCurrentRoot();
        if (!selectionInspection.selection.initialized) {
          await completeVscodeRuntimeDataSetSelection({ globalStoragePath: configurationRootPath });
        }
        return {
          dataRootPath: runtimeScopeRootPath,
          epoch: RUNTIME_KERNEL_EPOCH,
          archivedEntries: archive.archived ? [controlRootName] : [],
          ...(archive.backupPath ? { backupPath: archive.backupPath } : {})
        };
      }

      await assertConfigurationRootRuntimesOffline(configurationRootPath);
      const archive = await archiveCurrentRuntimeRootForReset(authority, runtimeScopeRootPath, configurationRootPath);
      await new VscodeReliableKernelCutoverCoordinator(authority, runtimeScopeRootPath).ensureCurrentRoot();
      const published = await publishDefaultSelectionAfterOfflineReset(
        configurationRootPath,
        selectionInspection.state === 'corrupt'
          ? { archiveCorruptSelection: { selectionPath: selectionInspection.selectionPath, backupRootPath } }
          : {}
      );
      const archivedEntries: string[] = [];
      if (archive.archived) archivedEntries.push(controlRootName);
      if (published.selectionBackupPath) archivedEntries.push(VSCODE_RUNTIME_SELECTION_FILE);
      const backupPath = archive.backupPath ?? published.selectionBackupPath;
      return {
        dataRootPath: runtimeScopeRootPath,
        epoch: RUNTIME_KERNEL_EPOCH,
        archivedEntries,
        ...(backupPath ? { backupPath } : {})
      };
    }, { signal });
    return { delegated: false, result };
  }, undefined, { signal }));

  if (outcome.delegated) {
    const running = startup.current?.();
    if (running) return running.resetDevelopmentData();
    throw new Error('运行时状态已变化，请重试归档并重置。');
  }
  return outcome.result;
}

async function assertNoUnfinishedDataRootRelocation(
  configurationRootPath: string,
  markerFileName: string,
  pendingRelocation: {
    sourceRootPath: string;
    targetRootPath: string;
    processId: number;
    processStartIdentity?: string;
  } | undefined,
  sameFsPath: (left: string, right: string) => boolean,
  dataRootRelocationOwnerState: (owner: { processId: number; processStartIdentity?: string }) => Promise<'alive' | 'dead' | 'unknown'>
): Promise<void> {
  const markerPath = path.join(configurationRootPath, markerFileName);
  await assertNoSymbolicPathOrMissing(configurationRootPath, markerPath);
  let raw: string | undefined;
  try {
    const info = await fs.lstat(markerPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`数据目录迁移标记不是普通文件或包含符号链接，无法离线重置：${markerPath}`);
    }
    raw = await fs.readFile(markerPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
    if (
      record?.kind === 'limcode-data-root-relocation'
      && typeof record.targetRootPath === 'string'
      && sameFsPath(path.resolve(record.targetRootPath), configurationRootPath)
    ) {
      const state = record.state;
      const unfinished = state === 'staging'
        || state === 'undoing'
        || (state === 'complete' && record.invalidatedAt === undefined);
      if (unfinished) {
        throw new Error(
          '当前数据目录存在未完成、正在撤销或尚未确认的数据目录迁移记录，已阻止离线归档并重置以保护迁移现场；请先重试启动或通过数据目录迁移恢复流程处理。'
        );
      }
    }
  }
  if (
    pendingRelocation
    && (sameFsPath(pendingRelocation.targetRootPath, configurationRootPath)
      || sameFsPath(pendingRelocation.sourceRootPath, configurationRootPath))
  ) {
    const owner = await dataRootRelocationOwnerState({
      processId: pendingRelocation.processId,
      ...(pendingRelocation.processStartIdentity !== undefined
        ? { processStartIdentity: pendingRelocation.processStartIdentity }
        : {})
    });
    throw new Error(
      owner === 'dead'
        ? '检测到上次中断的数据目录迁移尚未完成撤销，已阻止离线归档并重置；请先重试启动以自动撤销未完成的迁移。'
        : '当前数据目录正在进行数据目录迁移，无法离线归档并重置；请等待迁移完成或关闭迁移窗口后再试。'
    );
  }
}

async function findExistingParentDirectory(targetPath: string): Promise<string | undefined> {
  let current = path.resolve(targetPath);
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(current));
      if ((stat.type & vscode.FileType.Directory) !== 0) return current;
    } catch {
      // Keep walking up until an existing parent directory is found or filesystem root is reached.
    }
  }
}

async function assertNoSymbolicPathOrMissing(rootPath: string, targetPath: string): Promise<void> {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`运行数据集路径越过配置根：${targetPath}`);
  }
  try {
    const rootInfo = await fs.lstat(resolvedRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error(`拒绝跟随符号链接或无效目录：${resolvedRoot}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  const segments = relative.split(path.sep).filter(Boolean);
  let current = resolvedRoot;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let info;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    if (info.isSymbolicLink() || (index < segments.length - 1 && !info.isDirectory())) {
      throw new Error(`拒绝跟随符号链接或无效目录：${current}`);
    }
  }
}

function formatDiagnosticError(error: unknown): { name?: string; code?: string; message: string } {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return {
      name: error.name,
      ...(typeof code === 'string' ? { code } : {}),
      message: error.message
    };
  }
  return { message: String(error) };
}

