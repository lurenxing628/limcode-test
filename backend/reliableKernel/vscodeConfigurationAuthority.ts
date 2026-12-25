import { normalizeHistoryImageSettings } from '../../shared/historyImages';
import { canonicalModelProfile, loadScopedModelProfiles } from './scopedModelProfiles';
import { hasThinkingBodyConflict } from '../../shared/sessionThinkingBody';
import { applySessionThinkingOverride, resolveSavedSessionThinkingOverride } from '../../shared/sessionThinking';
import type { RequestGenerationSettings } from './requestCompressionSettings';
import { DEFAULT_RUNTIME_CONTEXT, PROMPT_PLACEHOLDERS } from '../../shared/promptTemplateCatalog';

import type * as vscode from 'vscode';
import { resolveSummaryOutputBudget } from '../../shared/summaryOutputBudget';
import type {
  AgentRecord,
  BuiltinToolPolicyRecord,
  ChatModelOverrideRecord,
  CheckpointPolicyRecord,
  CheckpointPolicyScopeLinkRecord,
  ClientState,
  ConfigScopeKind,
  ConversationWorkflowSelectionRecord,
  ConversationWorkEnvironmentLinkRecord,
  GlobalSettingsRecord,
  GlobalSettingsSection,
  GlobalSettingsSectionValue,
  LlmCompressionConfigsRecord,
  LlmCompressionConfigRecord,
  LlmCompressionSettingsRecord,
  LlmGenerationConfigRecord,
  LlmProviderConfigRecord,
  LlmProviderConfigsRecord,
  LlmSettingsRecord,
  McpServersSettingsRecord,
  ModelProfileRecord,
  ModelProfileScopeLinkRecord,
  PlanReviewPolicyRecord,
  PlanReviewPolicyScopeLinkRecord,
  RuleFileRecord,
  RuntimeContextRecord,
  RuntimeContextScopeLinkRecord,
  SkillPolicyRecord,
  SkillPolicyScopeLinkRecord,
  SystemPromptRecord,
  SystemPromptScopeLinkRecord,
  ToolPolicyRecord,
  ToolPolicyScopeLinkRecord,
  WorkEnvironmentPolicyRecord,
  WorkEnvironmentPolicyScopeLinkRecord,
  WorkEnvironmentRecord,
  WorkflowRecord
} from '../../shared/protocol';
import { normalizePlainJson } from './plainJson';
import type { RequestCompressionSettings } from './requestCompressionSettings';
import {
  DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS,
  defaultMaxOutputTokensForProvider,
  DEFAULT_LLM_COMPRESSION_SUMMARY_TARGET_TOKENS,
  MAX_LLM_RETRY_DELAY_SECONDS,
  MAX_RELIABLE_PROVIDER_RETRY_ATTEMPTS,
  canonicalLlmProviderKind
} from '../../shared/protocol';
import { createEmptyClientState } from '../../shared/clientStateSchema';
import { normalizeOpenAIResponsesNativeSettings } from '../../shared/openAIResponsesCapabilities';
import {
  assertSummaryReasoningPlan,
  resolveCompressionExecutionPlan,
  resolveProviderModelCapabilities,
  resolveSummaryReasoning
} from '../../shared/modelCapabilities';
import { resolveToolPolicyLayers, toolPolicyScopeLayer, type ToolPolicyLayer } from '../../shared/toolPolicyResolution';
import { boundChildSkillPolicy, boundChildToolPolicy, type BoundSkillPolicy, type BoundToolPolicy } from './childExecutionBoundary';
import { requireSkillSourceConfigs } from '../world/modules/skill/policy';
import {
  createLocalFolderWorkEnvironmentRecord,
  isLocalFolderWorkEnvironment,
  workEnvironmentIdFromUri
} from '../../shared/workEnvironmentCatalog';
import { resolveWorkEnvironmentSelection } from '../../shared/workEnvironmentSelection';
import {
  DEFAULT_INTEGRATED_SYSTEM_PROMPT,
  DEFAULT_INTEGRATED_SYSTEM_PROMPT_ID,
  DEFAULT_INTEGRATED_SYSTEM_PROMPT_NAME
} from '../../shared/defaultSystemPrompt';
import { ensureGlobalSettingsFile, loadGlobalSettingsFile, writeGlobalSettingsFile } from '../capabilities/vscodeStorage/globalSettings';
import {
  loadLlmCompressionConfigs,
  loadLlmCompressionConfigsSettings,
  normalizeLlmCompressionSettings,
  saveLlmCompressionConfigsSettings
} from '../capabilities/vscodeStorage/llmCompressionConfigs';
import {
  loadLlmProviderConfigs,
  loadLlmProviderConfigsSettings,
  saveLlmProviderConfigsSettings
} from '../capabilities/vscodeStorage/llmProviderConfigs';
import { loadMcpServersSettings, saveMcpServersSettings } from '../capabilities/vscodeStorage/mcpServers';
import {
  createGlobalSettingsRecord,
  globalStatusFileUri,
  globalStatusRevision,
  LIMCODE_GLOBAL_STATUS_LABEL,
  loadCommittedGlobalStatus,
  saveGlobalStatusExpected,
  resolveDataRootUri
} from '../capabilities/vscodeStorage/globalStatus';
import type { StoragePaths } from '../capabilities/vscodeStorage/paths';
import { readRuleFiles } from '../capabilities/rulesCatalog';
import {
  composeRuntimeContextRuleParts,
  renderReliableRuntimeContextTemplate,
  renderReliableSystemPromptTemplate,
  type ReliablePromptRenderContext
} from './runtimeContextRendering';
import { loadRecordStore, loadRecordStoreByIds, loadRecordStoreMatchingIndexIds } from '../capabilities/vscodeStorage/recordStore';
import {
  createDefaultAgentBlueprints
} from '../world/modules/agent/blueprints';
import { composeSystemInstruction, type SystemPromptTextPart } from '../world/modules/chat/systemPromptText';
import { VscodeConfigurationMutations } from './vscodeConfigurationMutations';
import { builtinDefaultToolNames } from './builtinToolCatalog';
import type { AttachmentSettingsAuthority } from './attachmentIngest';
import type {
  CompiledTurnAuthority,
  TurnAuthorityCompilationRequest,
  TurnFrozenModelAuthority,
  TurnWorkEnvironmentPreview,
  TurnWorkEnvironmentPreviewRequest,
  TurnAuthorityCompiler
} from './turnControlPlane';

const BUILTIN_BLUEPRINTS = createDefaultAgentBlueprints();
const BUILTIN_AGENT_DEFINITIONS = BUILTIN_BLUEPRINTS.agents;
const BUILTIN_WORKFLOW_DEFINITIONS = BUILTIN_BLUEPRINTS.workflows;

interface ConfigurationRecords {
  agents: AgentRecord[];
  workflows: WorkflowRecord[];
  modelProfiles: ModelProfileRecord[];
  modelProfileScopeLinks: ModelProfileScopeLinkRecord[];
  planReviewPolicies: PlanReviewPolicyRecord[];
  planReviewPolicyScopeLinks: PlanReviewPolicyScopeLinkRecord[];
  toolPolicies: ToolPolicyRecord[];
  toolPolicyScopeLinks: ToolPolicyScopeLinkRecord[];
  skillPolicies: SkillPolicyRecord[];
  skillPolicyScopeLinks: SkillPolicyScopeLinkRecord[];
  systemPrompts: SystemPromptRecord[];
  systemPromptScopeLinks: SystemPromptScopeLinkRecord[];
  runtimeContexts: RuntimeContextRecord[];
  runtimeContextScopeLinks: RuntimeContextScopeLinkRecord[];
  workEnvironments: WorkEnvironmentRecord[];
  workEnvironmentPolicies: WorkEnvironmentPolicyRecord[];
  workEnvironmentPolicyScopeLinks: WorkEnvironmentPolicyScopeLinkRecord[];
  checkpointPolicies: CheckpointPolicyRecord[];
  checkpointPolicyScopeLinks: CheckpointPolicyScopeLinkRecord[];
  conversationWorkflowSelections: ConversationWorkflowSelectionRecord[];
  conversationWorkEnvironmentLinks: ConversationWorkEnvironmentLinkRecord[];
  providerConfigs: LlmProviderConfigRecord[];
  activeProviderConfigId: string;
  compressionConfigs: LlmCompressionConfigRecord[];
  compressionSettings: LlmCompressionSettingsRecord;
}

type ConfigurationClientRecords = Omit<ConfigurationRecords,
  'providerConfigs' | 'activeProviderConfigId' | 'compressionConfigs' | 'compressionSettings'>;

interface CurrentWorkspaceFolder {
  uri: string;
  name: string;
  rootPath: string;
  index: number;
}

const WORKSPACE_SYNCHRONIZATION_RETRY_COOLDOWN_MS = 1_500;

/** 每次 operation 重新经 getPaths 解析 settings authority；不读取或写入 Runtime SQLite。 */
export class VscodeConfigurationAuthority implements TurnAuthorityCompiler, AttachmentSettingsAuthority {
  public readonly mutations: VscodeConfigurationMutations;
  /** Host-local workspace presence; shared WorkEnvironment records must not encode another Host's view. */
  private readonly effectiveModelReads = new Map<string, Promise<ChatModelOverrideRecord>>();
  private currentWorkspaceFolderIds = new Set<string>();
  private currentWorkspaceFolderRecords = new Map<string, WorkEnvironmentRecord>();
  private lastWorkspaceFolders: CurrentWorkspaceFolder[] = [];
  private workspaceOperations: Promise<unknown> = Promise.resolve();
  private workspaceSynchronizationError: unknown;
  private workspaceSynchronizationRetryAfterMs = 0;

  public constructor(
    private readonly getPaths: () => StoragePaths,
    private readonly context?: vscode.ExtensionContext,
    currentWorkspaceFolders: readonly CurrentWorkspaceFolder[] = []
  ) {
    this.mutations = new VscodeConfigurationMutations(getPaths);
    this.setCurrentWorkspaceFolders(currentWorkspaceFolders);
  }

  /** Model-only observation. Never render prompts or compile/freeze a synthetic Turn. */
  public effectiveConversationModel(conversationId: string, executorAgentId: string): Promise<ChatModelOverrideRecord> {
    const capture = this.mutations.captureModelProfileRoot();
    const readKey = JSON.stringify([capture.authorityId, conversationId, executorAgentId]);
    const existing = this.effectiveModelReads.get(readKey);
    if (existing) return existing;
    const pending = (async () => {
      // Fresh source reads preserve peer-Host and inherited-scope invalidation. Only concurrent
      // reads share IO; no timestamp/TTL can hide a provider or model authority revision.
      const records = await this.loadModelSelectionRecords(capture.paths, conversationId, executorAgentId);
      const { provider, modelId } = resolveModelSelection(records, {
        conversationId, executorAgentId, turnId: `model-profile-observation:${conversationId}`, intentKind: 'input'
      });
      this.mutations.captureModelProfileRoot(capture.authorityId);
      return { providerConfigId: provider.id, provider: provider.provider, model: modelId };
    })();
    this.effectiveModelReads.set(readKey, pending);
    void pending.finally(() => { if (this.effectiveModelReads.get(readKey) === pending) this.effectiveModelReads.delete(readKey); }).catch(() => undefined);
    return pending;
  }

  private async loadModelSelectionRecords(paths: StoragePaths, conversationId: string, executorAgentId: string, turnId?: string): Promise<ModelSelectionRecords> {
    const [agents, workflows, conversationWorkflowSelections, providerConfigs, selection] = await Promise.all([
      loadRecordStore<AgentRecord, 'agent'>(paths.agentsRootUri, paths.agentsIndexUri, 'agent'),
      loadRecordStore<WorkflowRecord, 'workflow'>(paths.workflowsRootUri, paths.workflowsIndexUri, 'workflow'),
      loadRecordStoreMatchingIndexIds<ConversationWorkflowSelectionRecord, 'selection'>(
        paths.conversationWorkflowSelectionsRootUri,
        paths.conversationWorkflowSelectionsIndexUri,
        'selection',
        (id) => conversationWorkflowSelectionIdMatches(id, conversationId)
      ),
      loadLlmProviderConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llm')
    ]);
    const selectedWorkflow = latestScopedSelection(conversationWorkflowSelections.filter(record =>
      record.conversationId === conversationId && record.role === 'active'
    ));
    const scoped = await loadScopedModelProfiles(paths, [
      { scopeKind: 'global' }, { scopeKind: 'agent', scopeId: executorAgentId },
      ...(selectedWorkflow?.scopeKind === 'workflow' ? [{ scopeKind: 'workflow' as const, scopeId: selectedWorkflow.workflowId }] : []),
      { scopeKind: 'conversation', scopeId: conversationId },
      ...(turnId ? [{ scopeKind: 'run' as const, scopeId: turnId }] : [])
    ]);
    return { agents: mergeAgentsWithBuiltins(agents ?? []), workflows: mergeWorkflowsWithBuiltins(workflows ?? []),
      ...scoped,
      conversationWorkflowSelections, providerConfigs,
      activeProviderConfigId: (selection.settings as LlmSettingsRecord).activeProviderConfigId };
  }

  public compile(request: TurnAuthorityCompilationRequest): Promise<CompiledTurnAuthority> {
    return this.enqueueWorkspaceOperation(async () => {
      await this.retryWorkspaceSynchronizationLocked();
      return this.compileWithCurrentWorkspace(request);
    });
  }

  /** The model members compile() would freeze for this request, without reading prompts, tools or folders. */
  public async compileModel(request: TurnAuthorityCompilationRequest): Promise<TurnFrozenModelAuthority> {
    const paths = this.getPaths();
    const [modelRecords, compressionConfigs, compressionSelection] = await Promise.all([
      this.loadModelSelectionRecords(paths, request.conversationId, request.executorAgentId, request.turnId),
      loadLlmCompressionConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llmCompression')
    ]);
    const records = {
      ...modelRecords,
      compressionConfigs,
      compressionSettings: normalizeLlmCompressionSettings(
        compressionSelection.settings as Partial<LlmCompressionSettingsRecord> | undefined,
        compressionConfigs
      )
    };
    return frozenModelAuthority(records, request, resolveModelSelection(records, request));
  }

  /**
   * The default work environment compile() would freeze for a new Turn, resolved the same way
   * (explicit choice, inherited boundary, project, scoped policy default) against this window's
   * catalog. An idle Conversation accepts new input in a window exactly when this has no error.
   */
  public previewWorkEnvironment(request: TurnWorkEnvironmentPreviewRequest): Promise<TurnWorkEnvironmentPreview> {
    return this.enqueueWorkspaceOperation(async () => {
      await this.retryWorkspaceSynchronizationLocked();
      // Eligibility only observes directory selection. Do not load model, prompt, tool or
      // compression catalogs here; compile() still reads and freezes the full fresh authority.
      // Every preview uses current paths and source records, including peer-window changes.
      const paths = this.getPaths();
      const [workEnvironments, workflowSelections, environmentLinks, policyLinks] = await Promise.all([
        this.loadWorkEnvironments(paths),
        loadRecordStoreMatchingIndexIds<ConversationWorkflowSelectionRecord, 'selection'>(
          paths.conversationWorkflowSelectionsRootUri,
          paths.conversationWorkflowSelectionsIndexUri,
          'selection',
          (id) => conversationWorkflowSelectionIdMatches(id, request.conversationId)
        ),
        loadRecordStoreMatchingIndexIds<ConversationWorkEnvironmentLinkRecord, 'link'>(
          paths.conversationWorkEnvironmentLinksRootUri,
          paths.conversationWorkEnvironmentLinksIndexUri,
          'link',
          (id) => conversationWorkEnvironmentLinkIdMatches(id, request.conversationId)
        ),
        loadRecordStoreMatchingIndexIds<WorkEnvironmentPolicyScopeLinkRecord, 'link'>(
          paths.workEnvironmentPolicyScopeLinksRootUri,
          paths.workEnvironmentPolicyScopeLinksIndexUri,
          'link',
          (id) => workEnvironmentPolicyLinkIdMatches(id, request.conversationId, request.executorAgentId)
        )
      ]);
      const workflowSelection = latestScopedSelection(workflowSelections.filter((selection) =>
        selection.conversationId === request.conversationId && selection.role === 'active'
      ));
      const scopesHighToLow: ScopeReference[] = [
        { scopeKind: 'conversation', scopeId: request.conversationId },
        ...(workflowSelection?.scopeKind === 'workflow'
          ? [{ scopeKind: 'workflow' as const, scopeId: workflowSelection.workflowId }]
          : []),
        { scopeKind: 'agent', scopeId: request.executorAgentId },
        { scopeKind: 'global' }
      ];
      const selectedEnvironment = latestScopedSelection(environmentLinks.filter((link) =>
        link.conversationId === request.conversationId && link.role === 'active'
      ));
      const scopedPolicyLinks = policyLinks.filter(link => link.role === 'active' && scopesHighToLow.some(scope =>
        link.scopeKind === scope.scopeKind
        && (scope.scopeKind === 'global' ? link.scopeId === undefined : link.scopeId === scope.scopeId)
      ));
      const policies = scopedPolicyLinks.length
        ? await loadRecordStoreByIds<WorkEnvironmentPolicyRecord, 'policy'>(
          paths.workEnvironmentPoliciesRootUri, paths.workEnvironmentPoliciesIndexUri, 'policy',
          scopedPolicyLinks.map(link => link.workEnvironmentPolicyId))
        : [];
      const policy = resolveScopedRecord(
        scopedPolicyLinks,
        policies,
        scopesHighToLow,
        (link) => link.workEnvironmentPolicyId
      );
      const selection = resolveWorkEnvironmentSelection({
        environments: workEnvironments,
        policy,
        inheritedPolicy: request.inheritedWorkEnvironmentPolicy,
        explicitWorkEnvironmentId: selectedEnvironment?.workEnvironmentId,
        project: request.workspace
      });
      if (selection.error) {
        return { ...(selection.active ? { workEnvironmentId: selection.active.id } : {}), error: selection.error };
      }
      return {
        ...(selection.active ? { workEnvironmentId: selection.active.id } : {}),
        // The same frozen policy compileWithCurrentWorkspace writes into the authority snapshot.
        policy: {
          id: request.inheritedWorkEnvironmentPolicy ? null : policy?.id ?? null,
          enabled: request.inheritedWorkEnvironmentPolicy?.enabled ?? policy?.enabled ?? false,
          allowedWorkEnvironmentIds: request.inheritedWorkEnvironmentPolicy
            ? [...request.inheritedWorkEnvironmentPolicy.allowedWorkEnvironmentIds]
            : selection.allowed.map((environment) => environment.id).sort(),
          defaultWorkEnvironmentId: selection.active?.id ?? null
        }
      };
    });
  }

  private async compileWithCurrentWorkspace(request: TurnAuthorityCompilationRequest): Promise<CompiledTurnAuthority> {
    const records = await this.loadRecords();
    const { agentId, agent, workflowId, workflow, builtinAgent, builtinWorkflow,
      scopesLowToHigh, scopesHighToLow, modelProfile, provider, modelId } = resolveModelSelection(records, request);
    const frozenModel = frozenModelAuthority(records, request, { modelProfile, provider, modelId });

    const planReviewPolicy = resolveScopedRecord(
      records.planReviewPolicyScopeLinks,
      records.planReviewPolicies,
      scopesHighToLow,
      (link) => link.planReviewPolicyId
    );
    const builtinPlanReviewPolicy = builtinWorkflow?.planReviewPolicy;
    const toolPolicyLayers: ToolPolicyLayer[] = scopesLowToHigh.flatMap((scope) => {
      const configured = resolveRecordAtScope(
        records.toolPolicyScopeLinks,
        records.toolPolicies,
        scope,
        (link) => link.toolPolicyId
      );
      const builtin = scope.scopeKind === 'agent'
        ? builtinAgent?.toolPolicy
        : scope.scopeKind === 'workflow'
          ? builtinWorkflow?.toolPolicy
          : undefined;
      const layer = toolPolicyScopeLayer(scope.scopeKind, configured, builtin);
      return layer ? [layer] : [];
    });
    // Same rule as the settings view: with no list anywhere on the chain the default tool set applies.
    const ownToolPolicy = resolveToolPolicyLayers(toolPolicyLayers, builtinDefaultToolNames());
    // A child Turn keeps only what its parent Turn also allows (tools, MCP sources, permissions).
    const toolPolicy: BoundToolPolicy = request.inheritedToolPolicy
      ? boundChildToolPolicy(ownToolPolicy, request.inheritedToolPolicy)
      : ownToolPolicy;
    const skillPolicy = resolveScopedRecord(
      records.skillPolicyScopeLinks,
      records.skillPolicies,
      scopesHighToLow,
      (link) => link.skillPolicyId
    );
    const systemPrompts = resolveScopedRecords(
      records.systemPromptScopeLinks,
      records.systemPrompts,
      scopesLowToHigh,
      (link) => link.systemPromptId
    );
    const agentPrompt = resolveRecordAtScope(
      records.systemPromptScopeLinks,
      records.systemPrompts,
      { scopeKind: 'agent', scopeId: agentId },
      (link) => link.systemPromptId
    );
    const workflowPrompt = workflowId ? resolveRecordAtScope(
      records.systemPromptScopeLinks,
      records.systemPrompts,
      { scopeKind: 'workflow', scopeId: workflowId },
      (link) => link.systemPromptId
    ) : undefined;
    const globalPrompt = resolveRecordAtScope(
      records.systemPromptScopeLinks,
      records.systemPrompts,
      { scopeKind: 'global' },
      (link) => link.systemPromptId
    );
    const orderedPromptParts = [
      globalPrompt ?? {
        id: DEFAULT_INTEGRATED_SYSTEM_PROMPT_ID,
        name: DEFAULT_INTEGRATED_SYSTEM_PROMPT_NAME,
        text: DEFAULT_INTEGRATED_SYSTEM_PROMPT
      },
      agentPrompt ?? builtinSystemPromptPart(builtinAgent?.systemPrompt),
      workflowPrompt ?? builtinSystemPromptPart(builtinWorkflow?.systemPrompt),
      ...systemPrompts.filter((prompt) =>
        prompt !== globalPrompt && prompt !== agentPrompt && prompt !== workflowPrompt
      )
    ].filter((part): part is SystemPromptTextPart => !!part?.text.trim());
    const systemPrompt = systemPrompts[systemPrompts.length - 1];
    const runtimeContexts = resolveScopedRecords(
      records.runtimeContextScopeLinks,
      records.runtimeContexts,
      scopesLowToHigh,
      (link) => link.runtimeContextId
    );
    const globalRuntimeContext = resolveRecordAtScope(
      records.runtimeContextScopeLinks,
      records.runtimeContexts,
      { scopeKind: 'global' },
      (link) => link.runtimeContextId
    );
    if (!globalRuntimeContext) runtimeContexts.unshift({ ...DEFAULT_RUNTIME_CONTEXT });
    const runtimeContext = runtimeContexts[runtimeContexts.length - 1];
    const workEnvironmentPolicy = resolveScopedRecord(
      records.workEnvironmentPolicyScopeLinks,
      records.workEnvironmentPolicies,
      scopesHighToLow,
      (link) => link.workEnvironmentPolicyId
    );
    // The stored settings are checked like saved ones, so a hand-edited list can never be spread into
    // characters when bounded by the parent (see requireSkillSourceConfigs).
    const ownSkillPolicy = {
      id: skillPolicy?.id ?? null,
      sourceConfigs: requireSkillSourceConfigs(skillPolicy?.sourceConfigs, `Skill Policy ${skillPolicy?.id ?? ''} sourceConfigs`)
    };
    // A skill the parent Turn turned off stays off in its child.
    const frozenSkillPolicy: BoundSkillPolicy = request.inheritedSkillPolicy
      ? boundChildSkillPolicy(ownSkillPolicy, request.inheritedSkillPolicy)
      : ownSkillPolicy;
    const allowedTools = toolPolicy.allowedTools;
    const selectedEnvironment = latestScopedSelection(records.conversationWorkEnvironmentLinks.filter((link) =>
      link.conversationId === request.conversationId && link.role === 'active'
    ));
    const environmentSelection = resolveWorkEnvironmentSelection({
      environments: records.workEnvironments,
      policy: workEnvironmentPolicy,
      inheritedPolicy: request.inheritedWorkEnvironmentPolicy,
      explicitWorkEnvironmentId: selectedEnvironment?.workEnvironmentId,
      project: request.workspace
    });
    if (environmentSelection.error) throw new Error(environmentSelection.error);
    const effectiveAllowedWorkEnvironmentIds = request.inheritedWorkEnvironmentPolicy
      ? [...request.inheritedWorkEnvironmentPolicy.allowedWorkEnvironmentIds]
      : environmentSelection.allowed.map(environment => environment.id).sort();
    const defaultWorkEnvironmentId = environmentSelection.active?.id ?? null;
    const workEnvironmentSwitchingEnabled = request.inheritedWorkEnvironmentPolicy?.enabled
      ?? workEnvironmentPolicy?.enabled ?? false;
    const promptWorkEnvironments = workEnvironmentSwitchingEnabled
      || request.inheritedWorkEnvironmentPolicy !== undefined
      ? environmentSelection.allowed
      : environmentSelection.allowed.filter(environment =>
        isLocalFolderWorkEnvironment(environment) || environment.id === defaultWorkEnvironmentId);
    const promptRenderContext: ReliablePromptRenderContext = {
      now: new Date(),
      platform: process.platform,
      ...(request.workspace ? { workspace: request.workspace } : {}),
      workEnvironments: promptWorkEnvironments,
      agentName: agent.name,
      ...(agent.description ? { agentDescription: agent.description } : {}),
      ...(workflow
        ? { workflowName: workflow.name, ...(workflow.description ? { workflowDescription: workflow.description } : {}) }
        : {})
    };
    const ruleFiles = await this.loadRuleFiles(request.workspace);
    const renderedRuntimeContextParts = request.initialRuntimeContext ? [] : runtimeContexts
      .map((context) => {
        const text = renderReliableRuntimeContextTemplate(context.template, promptRenderContext).trim();
        if (!text) return '';
        const name = context.name.trim();
        return name ? `[${name}]\n${text}` : text;
      })
      .filter(Boolean);
    const initialRuntimeContext = request.initialRuntimeContext ?? {
      id: runtimeContext?.id ?? null,
      name: runtimeContexts.map((context) => context.name.trim()).filter(Boolean).join(' + '),
      template: runtimeContexts.map((context) => context.template.trim()).filter(Boolean).join('\n\n'),
      text: renderedRuntimeContextParts.join('\n\n')
    };
    // The initial template keeps its original rendered bytes. Project/global rules still follow
    // the current authority read and are appended once for this new Turn.
    const runtimeContextText = [initialRuntimeContext.text, ...composeRuntimeContextRuleParts(ruleFiles)].filter(Boolean).join('\n\n');
    const executionPreset = {
      kind: 'turn-execution-preset',
      turnId: request.turnId,
      executorAgentId: agentId,
      providerConfigId: provider.id,
      modelId,
      allowedTools,
      defaultWorkEnvironmentId
    };
    const authoritySnapshot = {
      kind: 'effective-turn-authority',
      turnId: request.turnId,
      conversationId: request.conversationId,
      executorAgentId: agentId,
      intentKind: request.intentKind,
      ...(request.sourceTurnId ? { sourceTurnId: request.sourceTurnId } : {}),
      ...frozenModel,
      planReviewPolicy: {
        id: planReviewPolicy?.id ?? builtinPlanReviewPolicy?.id ?? null,
        mode: planReviewPolicy?.mode ?? builtinPlanReviewPolicy?.mode ?? 'off',
        allowReadonlyBeforeApproval: planReviewPolicy?.allowReadonlyBeforeApproval ?? builtinPlanReviewPolicy?.allowReadonlyBeforeApproval ?? true,
        requireForToolRiskLevels: [...(planReviewPolicy?.requireForToolRiskLevels ?? builtinPlanReviewPolicy?.requireForToolRiskLevels ?? [])]
      },
      toolPolicy: {
        id: toolPolicy.id,
        allowedTools,
        preset: toolPolicy.preset,
        toolConfigs: toolPolicy.toolConfigs,
        sourceConfigs: toolPolicy.sourceConfigs,
        ...(toolPolicy.inherited ? { inherited: toolPolicy.inherited } : {})
      },
      skillPolicy: frozenSkillPolicy,
      systemPrompt: {
        id: systemPrompt?.id ?? (builtinWorkflow ? `builtin-system-prompt:${workflow?.id}` : builtinAgent ? `builtin-system-prompt:${agentId}` : null),
        text: renderReliableSystemPromptTemplate(composeSystemInstruction(orderedPromptParts), promptRenderContext)
      },
      runtimeContext: {
        id: initialRuntimeContext.id,
        name: initialRuntimeContext.name,
        template: initialRuntimeContext.template,
        renderedTemplateText: initialRuntimeContext.text,
        // 占位符已渲染 + 规则区域注入后的模型可见文本；适配器优先使用，template 保留原文供编辑。
        ...(runtimeContextText ? { text: runtimeContextText } : {})
      },
      workEnvironmentPolicy: {
        id: request.inheritedWorkEnvironmentPolicy ? null : workEnvironmentPolicy?.id ?? null,
        enabled: workEnvironmentSwitchingEnabled,
        allowedWorkEnvironmentIds: effectiveAllowedWorkEnvironmentIds,
        defaultWorkEnvironmentId
      }
    };
    return {
      turnId: request.turnId,
      executorAgentId: agentId,
      executionPreset: {
        content: JSON.stringify(executionPreset),
        contentType: 'application/vnd.limcode.turn-execution-preset+json'
      },
      authoritySnapshot: {
        content: JSON.stringify(authoritySnapshot),
        contentType: 'application/vnd.limcode.turn-authority-snapshot+json'
      }
    };
  }

  public async agents(): Promise<AgentRecord[]> {
    // Sidebar/history labels need only Agent records. Do not make that projection depend on every
    // unrelated settings section (for example a deliberately hard-cut compression schema).
    const paths = this.getPaths();
    const agents = await loadRecordStore<AgentRecord, 'agent'>(
      paths.agentsRootUri,
      paths.agentsIndexUri,
      'agent'
    );
    return mergeAgentsWithBuiltins(agents ?? []).map((agent) => ({ ...agent }));
  }

  public async workflow(workflowIdInput: string): Promise<WorkflowRecord> {
    const workflowId = requireId(workflowIdInput, 'workflowId');
    const paths = this.getPaths();
    const stored = await loadRecordStore<WorkflowRecord, 'workflow'>(
      paths.workflowsRootUri,
      paths.workflowsIndexUri,
      'workflow'
    );
    const workflow = mergeWorkflowsWithBuiltins(stored ?? []).find((candidate) => candidate.id === workflowId);
    if (!workflow) throw new Error(`Workflow 不存在：${workflowId}`);
    return { ...workflow };
  }

  /**
   * 读取全局（<dataRoot>）与会话绑定项目目录的 AGENTS.md / CLAUDE.md。
   * 与 capabilities/rulesCatalog 的路径约定一致；无 ExtensionContext（测试隔离 authority）时返回空。
   */
  private async loadRuleFiles(workspace?: { uri: string }): Promise<RuleFileRecord[]> {
    if (!this.context) return [];
    const { Uri } = await import('vscode');
    return readRuleFiles([
      { scope: 'global', rootUri: resolveDataRootUri(this.context) },
      ...(workspace ? [{ scope: 'project' as const, rootUri: Uri.parse(workspace.uri) }] : [])
    ]);
  }

  public synchronizeWorkspaceFolders(folders: readonly CurrentWorkspaceFolder[]): Promise<void> {
    const snapshot = folders.map(folder => ({ ...folder }));
    return this.enqueueWorkspaceOperation(async () => {
      // Presence is Host-local even when a shared catalog write fails. New Turns fail closed until
      // a later complete synchronization succeeds; existing Turns retain their frozen identity.
      this.setCurrentWorkspaceFolders(snapshot);
      this.workspaceSynchronizationRetryAfterMs = 0;
      try {
        await this.mutations.synchronizeWorkspaceFolders(snapshot);
        this.workspaceSynchronizationError = undefined;
        this.workspaceSynchronizationRetryAfterMs = 0;
      } catch (error) {
        this.workspaceSynchronizationError = error;
        this.workspaceSynchronizationRetryAfterMs = Date.now() + WORKSPACE_SYNCHRONIZATION_RETRY_COOLDOWN_MS;
        throw error;
      }
    });
  }

  private enqueueWorkspaceOperation<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.workspaceOperations.catch(() => undefined).then(operation);
    this.workspaceOperations = task.then(() => undefined, () => undefined);
    return task;
  }

  private async retryWorkspaceSynchronizationLocked(): Promise<void> {
    if (!this.workspaceSynchronizationError) return;
    if (Date.now() < this.workspaceSynchronizationRetryAfterMs) {
      throw this.workspaceSynchronizationError;
    }
    const snapshot = this.lastWorkspaceFolders.map((folder) => ({ ...folder }));
    try {
      await this.mutations.synchronizeWorkspaceFolders(snapshot);
      this.workspaceSynchronizationError = undefined;
      this.workspaceSynchronizationRetryAfterMs = 0;
    } catch (error) {
      this.workspaceSynchronizationError = error;
      this.workspaceSynchronizationRetryAfterMs = Date.now() + WORKSPACE_SYNCHRONIZATION_RETRY_COOLDOWN_MS;
      throw error;
    }
  }

  private async ensureWorkspaceSynchronized(): Promise<void> {
    await this.workspaceOperations;
    if (!this.workspaceSynchronizationError) return;
    if (Date.now() < this.workspaceSynchronizationRetryAfterMs) {
      throw this.workspaceSynchronizationError;
    }
    await this.enqueueWorkspaceOperation(() => this.retryWorkspaceSynchronizationLocked());
  }

  /** Configuration-only projection. Runtime facts remain exclusively on the bounded reliable Feed. */
  public async configurationClientState(): Promise<ClientState> {
    await this.ensureWorkspaceSynchronized();
    // The client-state tables do not contain provider or compression settings. Keep those independently
    // versioned settings stores out of bridge bootstrap so one invalid section cannot strand every tab.
    // Records returned by loadRecordStore are already fresh deep clones; only shared constants need cloning.
    const records = await this.loadConfigurationClientRecords();
    return Object.assign(createEmptyClientState(), {
      agents: records.agents,
      workflows: records.workflows,
      modelProfiles: records.modelProfiles,
      modelProfileScopeLinks: records.modelProfileScopeLinks,
      planReviewPolicies: records.planReviewPolicies,
      planReviewPolicyScopeLinks: records.planReviewPolicyScopeLinks,
      toolPolicies: records.toolPolicies,
      toolPolicyScopeLinks: records.toolPolicyScopeLinks,
      builtinToolPolicies: builtinToolPolicyRecords(records.agents, records.workflows),
      skillPolicies: records.skillPolicies,
      skillPolicyScopeLinks: records.skillPolicyScopeLinks,
      systemPrompts: records.systemPrompts,
      systemPromptScopeLinks: records.systemPromptScopeLinks,
      promptPlaceholders: PROMPT_PLACEHOLDERS.map(clonePlain),
      runtimeContexts: records.runtimeContexts,
      runtimeContextScopeLinks: records.runtimeContextScopeLinks,
      workEnvironments: records.workEnvironments,
      workEnvironmentPolicies: records.workEnvironmentPolicies,
      workEnvironmentPolicyScopeLinks: records.workEnvironmentPolicyScopeLinks,
      checkpointPolicies: records.checkpointPolicies,
      checkpointPolicyScopeLinks: records.checkpointPolicyScopeLinks,
      conversationWorkflowSelections: records.conversationWorkflowSelections,
      conversationWorkEnvironmentLinks: records.conversationWorkEnvironmentLinks
    });
  }

  public async resolveAgent(input: { agentId?: string; agentType?: string }): Promise<{
    agentId: string;
    agentType: string;
    title: string;
  }> {
    const agents = await this.agents();
    const requestedId = input.agentId?.trim();
    const requestedType = input.agentType?.trim() || 'worker';
    const selected = requestedId
      ? agents.find((agent) => agent.id === requestedId)
      : agents.find((agent) => agent.id === requestedType)
        ?? agents.find((agent) => agent.kind === requestedType);
    if (!selected) {
      throw new Error(`未知 Agent：${requestedId || requestedType}。可用类型：${agents.map((agent) => agent.kind).join(', ')}`);
    }
    return {
      agentId: selected.id,
      agentType: selected.kind,
      title: selected.name
    };
  }

  public async providerConfig(providerConfigId: string): Promise<LlmProviderConfigRecord> {
    const configs = await loadLlmProviderConfigs(this.getPaths());
    const id = requireId(providerConfigId, 'providerConfigId');
    const config = configs.find((candidate) => candidate.id === id);
    if (!config) throw new Error(`LLM Provider 配置不存在：${id}`);
    return config;
  }

  public async activeProviderConfig(): Promise<LlmProviderConfigRecord> {
    const paths = this.getPaths();
    const [configs, llmSelection] = await Promise.all([
      loadLlmProviderConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llm')
    ]);
    const activeProviderConfigId = (llmSelection.settings as LlmSettingsRecord).activeProviderConfigId;
    const config = configs.find((candidate) => candidate.id === activeProviderConfigId) ?? configs[0];
    if (!config) throw new Error('没有可用的 LLM Provider 配置。');
    return config;
  }

  public async workEnvironment(workEnvironmentId: string): Promise<WorkEnvironmentRecord> {
    await this.ensureWorkspaceSynchronized();
    const id = requireId(workEnvironmentId, 'workEnvironmentId');
    const environment = (await this.loadWorkEnvironments()).find((candidate) => candidate.id === id);
    if (!environment) throw new Error(`工作环境配置不存在：${id}`);
    return { ...environment };
  }

  public async workEnvironments(): Promise<WorkEnvironmentRecord[]> {
    await this.ensureWorkspaceSynchronized();
    return (await this.loadWorkEnvironments()).map((environment) => ({ ...environment }));
  }

  public async loadGlobalSettings(section: GlobalSettingsSection): Promise<{
    section: GlobalSettingsSection;
    settings: GlobalSettingsSectionValue;
    filePath: string;
    revision: string;
  }> {
    if (section === 'common') {
      const context = this.requireContext();
      const status = await loadCommittedGlobalStatus(context);
      const settings = createGlobalSettingsRecord(context, status);
      return {
        section,
        settings,
        filePath: globalStatusFileUri(context).fsPath || LIMCODE_GLOBAL_STATUS_LABEL,
        revision: globalStatusRevision(status)
      };
    }
    const paths = this.getPaths();
    if (section === 'llm') return this.loadNormalizedLlmSettings(paths);
    if (section === 'llmProviderConfigs') {
      const stored = await loadLlmProviderConfigsSettings(paths);
      return { section, settings: stored.settings, filePath: stored.filePath, revision: stored.revision };
    }
    if (section === 'llmCompressionConfigs') {
      const stored = await loadLlmCompressionConfigsSettings(paths);
      return { section, settings: stored.settings, filePath: stored.filePath, revision: stored.revision };
    }
    if (section === 'llmCompression') {
      const [configs, stored] = await Promise.all([
        loadLlmCompressionConfigs(paths),
        loadGlobalSettingsFile(paths.settingsRootUri, section)
      ]);
      const settings = normalizeLlmCompressionSettings(
        stored.settings as Partial<LlmCompressionSettingsRecord> | undefined,
        configs
      );
      return { section, settings, filePath: stored.filePath, revision: stored.revision };
    }
    if (section === 'mcpServers') {
      const stored = await loadMcpServersSettings(paths);
      return { section, settings: stored.settings, filePath: stored.filePath, revision: stored.revision };
    }
    return loadGlobalSettingsFile(paths.settingsRootUri, section);
  }

  public async saveGlobalSettings(
    section: GlobalSettingsSection,
    settings: GlobalSettingsSectionValue,
    expectedRevision: string
  ): Promise<{
    section: GlobalSettingsSection;
    settings: GlobalSettingsSectionValue;
    filePath: string;
    revision: string;
    previousSettings?: GlobalSettingsSectionValue;
  }> {
    if (section === 'common') {
      const context = this.requireContext();
      const currentStatus = await loadCommittedGlobalStatus(context);
      const current = createGlobalSettingsRecord(context, currentStatus);
      const input = settings as Partial<GlobalSettingsRecord>;
      const requestedDataRootPath = input.dataFilePath?.trim() ?? current.dataFilePath;
      if (requestedDataRootPath !== current.dataFilePath) {
        // A data root is never switched by rewriting the pointer: the move copies, verifies and
        // merges the data first (runtimeDataRootRelocation) and keeps the old directory.
        throw new Error('数据目录不能在这里直接改写：请使用设置页的“迁移数据目录…”按钮（或命令“Limcode Test: 迁移数据目录”），它会先把数据复制到新目录并核对，再切换，旧目录保留。');
      }
      const committedStatus = await saveGlobalStatusExpected(
        context,
        current.dataFilePath,
        input.proxy ?? current.proxy,
        expectedRevision,
        input.proxyShellAndMcp ?? current.proxyShellAndMcp
      );
      const committed = createGlobalSettingsRecord(context, committedStatus.current);
      return {
        section,
        settings: committed,
        filePath: globalStatusFileUri(context).fsPath || LIMCODE_GLOBAL_STATUS_LABEL,
        revision: globalStatusRevision(committedStatus.current),
        previousSettings: createGlobalSettingsRecord(context, committedStatus.previous)
      };
    }
    const paths = this.getPaths();
    if (section === 'llm') {
      const configs = await loadLlmProviderConfigs(paths);
      const input = settings as Partial<LlmSettingsRecord>;
      const active = configs.find((config) => config.id === input.activeProviderConfigId) ?? configs[0];
      const normalized: LlmSettingsRecord = { activeProviderConfigId: active?.id ?? '' };
      return writeGlobalSettingsFile(paths.settingsRootUri, section, normalized, expectedRevision);
    }
    if (section === 'llmProviderConfigs') {
      // Materialize the initial selection once, without reading back the catalog just saved.
      await ensureGlobalSettingsFile(paths.settingsRootUri, 'llm');
      const stored = await saveLlmProviderConfigsSettings(
        paths,
        settings as Partial<LlmProviderConfigsRecord> | undefined,
        expectedRevision
      );
      return { section, ...stored };
    }
    if (section === 'llmCompressionConfigs') {
      const stored = await saveLlmCompressionConfigsSettings(
        paths,
        settings as Partial<LlmCompressionConfigsRecord> | undefined,
        expectedRevision
      );
      return { section, ...stored };
    }
    if (section === 'llmCompression') {
      const configs = await loadLlmCompressionConfigs(paths);
      const normalized = normalizeLlmCompressionSettings(
        settings as Partial<LlmCompressionSettingsRecord> | undefined,
        configs
      );
      return writeGlobalSettingsFile(paths.settingsRootUri, section, normalized, expectedRevision);
    }
    if (section === 'mcpServers') {
      const stored = await saveMcpServersSettings(
        paths,
        settings as Partial<McpServersSettingsRecord> | undefined,
        expectedRevision
      );
      return stored;
    }
    return writeGlobalSettingsFile(paths.settingsRootUri, section, settings, expectedRevision);
  }

  private async loadNormalizedLlmSettings(paths: StoragePaths): Promise<{
    section: 'llm';
    settings: LlmSettingsRecord;
    filePath: string;
    revision: string;
  }> {
    const [configs, stored] = await Promise.all([
      loadLlmProviderConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llm')
    ]);
    const input = stored.settings as Partial<LlmSettingsRecord>;
    const active = configs.find((config) => config.id === input.activeProviderConfigId) ?? configs[0];
    const settings: LlmSettingsRecord = { activeProviderConfigId: active?.id ?? '' };
    return { section: 'llm', settings, filePath: stored.filePath, revision: stored.revision };
  }

  private requireContext(): vscode.ExtensionContext {
    if (!this.context) throw new Error('该配置操作需要 VS Code ExtensionContext。');
    return this.context;
  }

  private async loadWorkEnvironments(paths = this.getPaths()): Promise<WorkEnvironmentRecord[]> {
    const records = (await loadRecordStore<WorkEnvironmentRecord, 'workEnvironment'>(
      paths.workEnvironmentsRootUri,
      paths.workEnvironmentsIndexUri,
      'workEnvironment'
    )) ?? [];
    const projected = new Map(records.map((record) => [
      record.id,
      record.source === 'workspaceFolder'
        ? { ...record, available: this.currentWorkspaceFolderIds.has(record.id) }
        : record
    ]));
    for (const [id, current] of this.currentWorkspaceFolderRecords) {
      const persisted = projected.get(id);
      projected.set(id, persisted
        ? { ...current, createdAt: persisted.createdAt, updatedAt: persisted.updatedAt }
        : current);
    }
    return [...projected.values()];
  }

  private setCurrentWorkspaceFolders(folders: readonly CurrentWorkspaceFolder[]): void {
    this.lastWorkspaceFolders = folders.map((folder) => ({ ...folder }));
    const observedAt = Date.now();
    const records = folders.map((folder) => createLocalFolderWorkEnvironmentRecord({
      id: workEnvironmentIdFromUri(folder.uri),
      name: folder.name || folder.rootPath,
      uri: folder.uri,
      rootPath: folder.rootPath,
      displayPath: folder.rootPath,
      index: folder.index,
      available: true,
      createdAt: observedAt,
      updatedAt: observedAt
    }, observedAt));
    this.currentWorkspaceFolderRecords = new Map(records.map((record) => [record.id, record]));
    this.currentWorkspaceFolderIds = new Set(this.currentWorkspaceFolderRecords.keys());
  }

  private async loadConfigurationClientRecords(): Promise<ConfigurationClientRecords> {
    const paths = this.getPaths();
    const [
      agents,
      workflows,
      modelProfiles,
      modelProfileScopeLinks,
      planReviewPolicies,
      planReviewPolicyScopeLinks,
      toolPolicies,
      toolPolicyScopeLinks,
      skillPolicies,
      skillPolicyScopeLinks,
      systemPrompts,
      systemPromptScopeLinks,
      runtimeContexts,
      runtimeContextScopeLinks,
      workEnvironments,
      workEnvironmentPolicies,
      workEnvironmentPolicyScopeLinks,
      checkpointPolicies,
      checkpointPolicyScopeLinks,
      conversationWorkflowSelections,
      conversationWorkEnvironmentLinks
    ] = await Promise.all([
      loadRecordStore<AgentRecord, 'agent'>(paths.agentsRootUri, paths.agentsIndexUri, 'agent'),
      loadRecordStore<WorkflowRecord, 'workflow'>(paths.workflowsRootUri, paths.workflowsIndexUri, 'workflow'),
      loadRecordStore<ModelProfileRecord, 'modelProfile'>(
        paths.modelProfilesRootUri,
        paths.modelProfilesIndexUri,
        'modelProfile'
      ).then((profiles) => profiles?.map(canonicalModelProfile)),
      loadRecordStore<ModelProfileScopeLinkRecord, 'link'>(
        paths.modelProfileScopeLinksRootUri,
        paths.modelProfileScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<PlanReviewPolicyRecord, 'policy'>(
        paths.planReviewPoliciesRootUri,
        paths.planReviewPoliciesIndexUri,
        'policy'
      ),
      loadRecordStore<PlanReviewPolicyScopeLinkRecord, 'link'>(
        paths.planReviewPolicyScopeLinksRootUri,
        paths.planReviewPolicyScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<ToolPolicyRecord, 'toolPolicy'>(paths.toolPoliciesRootUri, paths.toolPoliciesIndexUri, 'toolPolicy'),
      loadRecordStore<ToolPolicyScopeLinkRecord, 'link'>(
        paths.toolPolicyScopeLinksRootUri,
        paths.toolPolicyScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<SkillPolicyRecord, 'skillPolicy'>(
        paths.skillPoliciesRootUri,
        paths.skillPoliciesIndexUri,
        'skillPolicy'
      ),
      loadRecordStore<SkillPolicyScopeLinkRecord, 'link'>(
        paths.skillPolicyScopeLinksRootUri,
        paths.skillPolicyScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<SystemPromptRecord, 'systemPrompt'>(
        paths.systemPromptsRootUri,
        paths.systemPromptsIndexUri,
        'systemPrompt'
      ),
      loadRecordStore<SystemPromptScopeLinkRecord, 'link'>(
        paths.systemPromptScopeLinksRootUri,
        paths.systemPromptScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<RuntimeContextRecord, 'runtimeContext'>(
        paths.runtimeContextsRootUri,
        paths.runtimeContextsIndexUri,
        'runtimeContext'
      ),
      loadRecordStore<RuntimeContextScopeLinkRecord, 'link'>(
        paths.runtimeContextScopeLinksRootUri,
        paths.runtimeContextScopeLinksIndexUri,
        'link'
      ),
      this.loadWorkEnvironments(),
      loadRecordStore<WorkEnvironmentPolicyRecord, 'policy'>(
        paths.workEnvironmentPoliciesRootUri,
        paths.workEnvironmentPoliciesIndexUri,
        'policy'
      ),
      loadRecordStore<WorkEnvironmentPolicyScopeLinkRecord, 'link'>(
        paths.workEnvironmentPolicyScopeLinksRootUri,
        paths.workEnvironmentPolicyScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<CheckpointPolicyRecord, 'policy'>(
        paths.checkpointPoliciesRootUri,
        paths.checkpointPoliciesIndexUri,
        'policy'
      ),
      loadRecordStore<CheckpointPolicyScopeLinkRecord, 'link'>(
        paths.checkpointPolicyScopeLinksRootUri,
        paths.checkpointPolicyScopeLinksIndexUri,
        'link'
      ),
      loadRecordStore<ConversationWorkflowSelectionRecord, 'selection'>(
        paths.conversationWorkflowSelectionsRootUri,
        paths.conversationWorkflowSelectionsIndexUri,
        'selection'
      ),
      loadRecordStore<ConversationWorkEnvironmentLinkRecord, 'link'>(
        paths.conversationWorkEnvironmentLinksRootUri,
        paths.conversationWorkEnvironmentLinksIndexUri,
        'link'
      )
    ]);

    return {
      agents: mergeAgentsWithBuiltins(agents ?? []),
      workflows: mergeWorkflowsWithBuiltins(workflows ?? []),
      modelProfiles: modelProfiles ?? [],
      modelProfileScopeLinks: modelProfileScopeLinks ?? [],
      planReviewPolicies: planReviewPolicies ?? [],
      planReviewPolicyScopeLinks: planReviewPolicyScopeLinks ?? [],
      toolPolicies: toolPolicies ?? [],
      toolPolicyScopeLinks: toolPolicyScopeLinks ?? [],
      skillPolicies: skillPolicies ?? [],
      skillPolicyScopeLinks: skillPolicyScopeLinks ?? [],
      systemPrompts: systemPrompts ?? [],
      systemPromptScopeLinks: systemPromptScopeLinks ?? [],
      runtimeContexts: runtimeContexts ?? [],
      runtimeContextScopeLinks: runtimeContextScopeLinks ?? [],
      workEnvironments: workEnvironments ?? [],
      workEnvironmentPolicies: workEnvironmentPolicies ?? [],
      workEnvironmentPolicyScopeLinks: workEnvironmentPolicyScopeLinks ?? [],
      checkpointPolicies: checkpointPolicies ?? [],
      checkpointPolicyScopeLinks: checkpointPolicyScopeLinks ?? [],
      conversationWorkflowSelections: conversationWorkflowSelections ?? [],
      conversationWorkEnvironmentLinks: conversationWorkEnvironmentLinks ?? []
    };
  }

  public async loadRequestGenerationAndCompressionSettings(
    model: ChatModelOverrideRecord,
    conversationId: string
  ): Promise<{
    generation: RequestGenerationSettings;
    compression: RequestCompressionSettings;
  }> {
    const paths = this.getPaths();
    const [records, providerConfigs, compressionConfigs, selection] = await Promise.all([
      loadScopedModelProfiles(paths, [{ scopeKind: 'conversation', scopeId: conversationId }]),
      loadLlmProviderConfigs(paths),
      loadLlmCompressionConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llmCompression')
    ]);
    const generation = deriveRequestGenerationSettings(model, conversationId, records, providerConfigs);
    const compression = deriveRequestCompressionSettings(
      model,
      providerConfigs,
      compressionConfigs,
      selection.settings as Partial<LlmCompressionSettingsRecord>,
      generation.generationConfig
    );
    return { generation, compression };
  }

  public async loadRequestGenerationSettings(model: ChatModelOverrideRecord, conversationId: string): Promise<RequestGenerationSettings> {
    const paths = this.getPaths();
    const [records, providerConfigs] = await Promise.all([
      loadScopedModelProfiles(paths, [{ scopeKind: 'conversation', scopeId: conversationId }]),
      loadLlmProviderConfigs(paths)
    ]);
    return deriveRequestGenerationSettings(model, conversationId, records, providerConfigs);
  }

  public async loadRequestCompressionSettings(
    model: ChatModelOverrideRecord,
    generationConfig?: LlmGenerationConfigRecord
  ): Promise<RequestCompressionSettings> {
    const paths = this.getPaths();
    const [providerConfigs, compressionConfigs, selection] = await Promise.all([
      loadLlmProviderConfigs(paths),
      loadLlmCompressionConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llmCompression')
    ]);
    return deriveRequestCompressionSettings(
      model,
      providerConfigs,
      compressionConfigs,
      selection.settings as Partial<LlmCompressionSettingsRecord>,
      generationConfig
    );
  }

  private async loadRecords(): Promise<ConfigurationRecords> {
    const paths = this.getPaths();
    const [
      clientRecords,
      providerConfigs,
      llmSelection,
      compressionConfigs,
      compressionSelection
    ] = await Promise.all([
      this.loadConfigurationClientRecords(),
      loadLlmProviderConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llm'),
      loadLlmCompressionConfigs(paths),
      loadGlobalSettingsFile(paths.settingsRootUri, 'llmCompression')
    ]);
    return {
      ...clientRecords,
      providerConfigs,
      activeProviderConfigId: (llmSelection.settings as LlmSettingsRecord).activeProviderConfigId,
      compressionConfigs,
      compressionSettings: normalizeLlmCompressionSettings(
        compressionSelection.settings as Partial<LlmCompressionSettingsRecord> | undefined,
        compressionConfigs
      )
    };
  }

}

function deriveRequestGenerationSettings(
  model: ChatModelOverrideRecord,
  conversationId: string,
  records: Pick<ConfigurationRecords, 'modelProfiles' | 'modelProfileScopeLinks'>,
  providerConfigs: readonly LlmProviderConfigRecord[]
): RequestGenerationSettings {
  const provider = providerConfigs.find((item) => item.id === model.providerConfigId);
  if (!provider || provider.provider !== canonicalLlmProviderKind(model.provider) || !providerContainsModel(provider, model.model)) {
    throw new Error('当前请求渠道或模型已改变，请重新选择。');
  }
  // Resolve only this conversation. Agent/workflow/global profiles and parent Turn fallbacks
  // select model identity, never a parent's session-only override.
  const profile = resolveRecordAtScope(records.modelProfileScopeLinks, records.modelProfiles,
    { scopeKind: 'conversation', scopeId: conversationId }, (link) => link.modelProfileId);
  const modelConfig = provider.modelConfigs.find((item) => item.modelId === model.model);
  const defaults = modelConfig ? modelConfig.generationConfig : provider.generationConfig;
  const requestBody = (modelConfig ? modelConfig.requestBody : provider.requestBody) ?? {};
  const saved = profile?.providerConfigId === provider.id && profile.provider === provider.provider && profile.model === model.model
    ? profile.thinkingOverride : undefined;
  // 升级前保存的覆盖可能已不适用：容错解析，不适用时按渠道设置发送（界面显示“当前不生效”），不让每轮请求失败。
  const resolved = saved ? resolveSavedSessionThinkingOverride(saved, provider.provider, model.model, defaults, requestBody, provider) : undefined;
  const override = resolved?.status === 'applied' ? resolved.override : undefined;
  return {
    model: { ...model },
    generationConfig: applySessionThinkingOverride(defaults, override),
    requestBody: clonePlain(requestBody),
    thinkingControlledByBody: hasThinkingBodyConflict(provider.provider, requestBody)
  };
}

function deriveRequestCompressionSettings(
  model: ChatModelOverrideRecord,
  providerConfigs: LlmProviderConfigRecord[],
  compressionConfigs: LlmCompressionConfigRecord[],
  compressionSelectionSettings: Partial<LlmCompressionSettingsRecord>,
  generationConfig?: LlmGenerationConfigRecord
): RequestCompressionSettings {
  const provider = providerConfigs.find((candidate) => candidate.id === model.providerConfigId);
  if (!provider || provider.provider !== canonicalLlmProviderKind(model.provider) || !providerContainsModel(provider, model.model)) {
    throw new Error('当前对话使用的模型渠道已删除或改变，请重新选择模型。');
  }
  const contextWindowTokens = resolveContextWindow(provider, model.model);
  const resolved = resolveFrozenCompression({
    compressionConfigs,
    compressionSettings: normalizeLlmCompressionSettings(compressionSelectionSettings, compressionConfigs),
    providerConfigs
  }, provider, model.model, contextWindowTokens, generationConfig);
  return {
    model: { ...model },
    modelProfile: {
      contextWindowTokens,
      compressionThresholdTokens: resolved.thresholdTokens,
      tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
    },
    compression: normalizePlainJson(resolved.snapshot, '请求压缩配置')
  };
}

function conversationWorkflowSelectionIdMatches(id: string, conversationId: string): boolean {
  if (!id.startsWith('conversation-workflow:')) return true;
  return id === `conversation-workflow:global:${conversationId}`
    || id.startsWith(`conversation-workflow:workflow:${conversationId}:`);
}

function conversationWorkEnvironmentLinkIdMatches(id: string, conversationId: string): boolean {
  if (!id.startsWith('conversation-work-environment:')) return true;
  return id === `conversation-work-environment:${conversationId}`;
}

function workEnvironmentPolicyLinkIdMatches(id: string, conversationId: string, executorAgentId: string): boolean {
  if (!id.startsWith('work-environment-policy-scope:')) return true;
  return id === 'work-environment-policy-scope:global:global'
    || id === `work-environment-policy-scope:agent:${executorAgentId}`
    || id === `work-environment-policy-scope:conversation:${conversationId}`
    || id.startsWith('work-environment-policy-scope:workflow:');
}

/**
 * The model, context window and compression a Turn freezes for its resolved provider/model. compile()
 * and a runtime continuation that keeps its source Turn's other authority share this one derivation.
 */
function frozenModelAuthority(
  records: Pick<ConfigurationRecords, 'modelProfiles' | 'modelProfileScopeLinks' | 'providerConfigs'
    | 'compressionConfigs' | 'compressionSettings'>,
  request: TurnAuthorityCompilationRequest,
  { modelProfile, provider, modelId }: Pick<ReturnType<typeof resolveModelSelection>, 'modelProfile' | 'provider' | 'modelId'>
): TurnFrozenModelAuthority {
    const conversationModelProfile = resolveRecordAtScope(
      records.modelProfileScopeLinks,
      records.modelProfiles,
      { scopeKind: 'conversation', scopeId: request.conversationId },
      (link) => link.modelProfileId
    );
    // 子对话的第一个回合在写入它自己的模型记录之前编译：还没有对话级记录时，按父回合冻结的继承选择。
    const savedConversationThinkingOverride = conversationModelProfile
      ? conversationModelProfile.providerConfigId === provider.id
        && conversationModelProfile.provider === provider.provider
        && conversationModelProfile.model === modelId
        ? conversationModelProfile.thinkingOverride
        : undefined
      : request.inheritedThinkingOverride;

    const selectedModelConfig = provider.modelConfigs.find((candidate) => candidate.modelId === modelId);
    const systemPromptPrefix = selectedModelConfig?.systemPromptPrefix ?? provider.systemPromptPrefix;
    const contextWindow = resolveContextWindow(provider, modelId);
    const primaryGenerationConfig = selectedModelConfig?.generationConfig ?? provider.generationConfig;
    const primaryCapabilities = resolveProviderModelCapabilities(provider, modelId);
    // 只冻结实际生效的覆盖（子 Agent 按它继承）；不适用的旧覆盖按渠道设置发送。
    const savedThinking = savedConversationThinkingOverride
      ? resolveSavedSessionThinkingOverride(savedConversationThinkingOverride, provider.provider, modelId, primaryGenerationConfig,
        selectedModelConfig ? selectedModelConfig.requestBody : provider.requestBody, provider)
      : undefined;
    const effectiveConversationThinkingOverride = savedThinking?.status === 'applied' ? savedThinking.override : undefined;
    // 与 initializeConversationModelProfile 写入子对话记录的继承标记一致：继承来的强度适用时才继续往下传。
    const inheritThinkingToChildren = conversationModelProfile
      ? conversationModelProfile.inheritThinkingToChildren === true
      : effectiveConversationThinkingOverride !== undefined;
    const maxOutputTokens = positiveSafeIntegerOrUndefined(primaryGenerationConfig?.maxOutputTokens)
      ?? defaultMaxOutputTokensForProvider(provider.provider) ?? DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS;
    const enableMultimodalTools = selectedModelConfig?.enableMultimodalTools ?? provider.enableMultimodalTools;
    // Native facts freeze with the Turn: the kernel capability gate must replay identically after
    // recovery even if the editable channel settings change mid-request.
    const nativeResponses = normalizeOpenAIResponsesNativeSettings(
      selectedModelConfig?.nativeResponses ?? provider.nativeResponses
    );
    // 每轮提醒是否改用 Claude 轮内系统消息：随 Turn 冻结，恢复与重放一致；关闭时快照里没有这个字段。
    const claudeTurnScopedReminders = provider.provider === 'claude'
      && (selectedModelConfig?.claudeTurnScopedReminders ?? provider.claudeTurnScopedReminders) === true;
    const compression = resolveFrozenCompression(records, provider, modelId, contextWindow);
    const compressionThresholdTokens = compression.thresholdTokens;
    return {
      model: {
        providerConfigId: provider.id,
        provider: provider.provider,
        modelId,
        baseUrl: provider.baseUrl,
        openaiResponsesTransport: provider.openaiResponsesTransport,
        enableMultimodalTools,
        historyImages: normalizeHistoryImageSettings((selectedModelConfig ?? provider).historyImages),
        systemPromptPrefix,
        maxOutputTokens,
        capabilities: clonePlain(primaryCapabilities),
        ...(primaryGenerationConfig ? { generationConfig: clonePlain(primaryGenerationConfig) } : {}),
        ...((selectedModelConfig?.requestBody ?? provider.requestBody)
          ? { requestBody: clonePlain(selectedModelConfig?.requestBody ?? provider.requestBody) } : {}),
        ...(primaryGenerationConfig?.thinkingConfig
          ? { thinkingConfig: clonePlain(primaryGenerationConfig.thinkingConfig) }
          : {}),
        ...(effectiveConversationThinkingOverride
          ? { thinkingOverride: clonePlain(effectiveConversationThinkingOverride) }
          : {}),
        ...(inheritThinkingToChildren ? { inheritThinkingToChildren: true } : {}),
        ...(nativeResponses ? { nativeResponses } : {}),
        ...(claudeTurnScopedReminders ? { claudeTurnScopedReminders: true } : {}),
        retryPolicy: frozenProviderRetryPolicy(provider, modelId)
      },
      modelProfile: {
        id: modelProfile?.id ?? null,
        compressionThresholdTokens,
        contextWindowTokens: contextWindow,
        tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
      },
      compression: compression.snapshot
    };
}

type ModelSelectionRecords = Pick<ConfigurationRecords, 'agents' | 'workflows' | 'modelProfiles' | 'modelProfileScopeLinks'
  | 'conversationWorkflowSelections' | 'providerConfigs' | 'activeProviderConfigId'>;

/** Shared selection precedence for UI observations and immutable Turn compilation. */
function resolveModelSelection(records: ModelSelectionRecords, request: TurnAuthorityCompilationRequest) {
    const agentId = requireId(request.executorAgentId, 'executorAgentId');
    const agent = records.agents.find((candidate) => candidate.id === agentId);
    if (!agent) throw new Error(`配置 authority 中不存在 executor Agent：${agentId}`);
    const builtinAgent = BUILTIN_AGENT_DEFINITIONS[agent.kind] ?? BUILTIN_AGENT_DEFINITIONS[agent.id];
    const workflowSelection = latestScopedSelection(
      records.conversationWorkflowSelections.filter((selection) =>
        selection.conversationId === request.conversationId && selection.role === 'active'
      )
    );
    const workflowId = workflowSelection?.scopeKind === 'workflow' ? workflowSelection.workflowId : undefined;
    const workflow = workflowId ? records.workflows.find((candidate) => candidate.id === workflowId) : undefined;
    const builtinWorkflow = workflow
      ? BUILTIN_WORKFLOW_DEFINITIONS[workflow.id]
        ?? Object.values(BUILTIN_WORKFLOW_DEFINITIONS).find((candidate) => candidate.id === workflow.id)
      : undefined;
    const scopesLowToHigh: ScopeReference[] = [
      { scopeKind: 'global' },
      { scopeKind: 'agent', scopeId: agentId },
      ...(workflowId ? [{ scopeKind: 'workflow' as const, scopeId: workflowId }] : []),
      { scopeKind: 'conversation', scopeId: request.conversationId },
      { scopeKind: 'run', scopeId: request.turnId }
    ];
    const scopesHighToLow = [...scopesLowToHigh].reverse();

    const inheritedModelFallback = request.modelFallback;
    const selectableModelProfiles = records.modelProfiles.filter(profile => !profile.inheritModel);
    const nonGlobalModelProfile = inheritedModelFallback
      ? resolveScopedRecord(
          records.modelProfileScopeLinks,
          selectableModelProfiles,
          scopesHighToLow.filter((scope) => scope.scopeKind !== 'global'),
          (link) => link.modelProfileId
        )
      : undefined;
    const globalModelProfile = inheritedModelFallback
      ? resolveRecordAtScope(
          records.modelProfileScopeLinks,
          selectableModelProfiles,
          { scopeKind: 'global' },
          (link) => link.modelProfileId
        )
      : undefined;
    const modelProfile = inheritedModelFallback
      ? nonGlobalModelProfile
      : resolveScopedRecord(
          records.modelProfileScopeLinks,
          selectableModelProfiles,
          scopesHighToLow,
          (link) => link.modelProfileId
        );
    const builtinModel = builtinWorkflow?.model ?? builtinAgent?.model;
    const requestedModel = request.modelOverride;
    const selectedModel: {
      providerConfigId?: string;
      provider?: LlmProviderConfigRecord['provider'];
      model: string;
    } | undefined = requestedModel
      ?? modelProfile
      ?? builtinModel
      ?? inheritedModelFallback
      ?? globalModelProfile;
    const providerConfigId = selectedModel?.providerConfigId?.trim() || records.activeProviderConfigId;
    const provider = resolveRequestedProvider(records.providerConfigs, {
      providerConfigId,
      providerKind: selectedModel?.provider,
      modelId: selectedModel?.model
    });
    if (!provider) throw new Error('没有可用的 LLM Provider 配置。');
    const modelId = selectedModel?.model?.trim() || provider.model?.trim();
    if (!modelId) throw new Error(`Provider ${provider.id} 没有可用模型。`);
    if (!providerContainsModel(provider, modelId)) {
      throw new Error(`Provider ${provider.id} 不包含 ModelProfile 冻结的模型 ${modelId}。`);
    }

    return { agentId, agent, workflowId, workflow, builtinAgent, builtinWorkflow,
      scopesLowToHigh, scopesHighToLow, modelProfile, provider, modelId };
}

interface FrozenCompressionResolution {
  thresholdTokens: number;
  snapshot: Record<string, unknown>;
}

/** Resolves the exact model/provider/default binding once and freezes a credential-free replay document. */
function resolveFrozenCompression(
  records: Pick<ConfigurationRecords, 'compressionSettings' | 'compressionConfigs' | 'providerConfigs'>,
  primaryProvider: LlmProviderConfigRecord,
  primaryModelId: string,
  contextWindowTokens: number,
  primaryGenerationConfig = primaryProvider.modelConfigs.find((model) => model.modelId === primaryModelId)?.generationConfig
    ?? primaryProvider.generationConfig
): FrozenCompressionResolution {
  const modelBinding = latestUpdated(records.compressionSettings.modelBindings.filter((binding) =>
    binding.providerConfigId === primaryProvider.id && binding.modelId === primaryModelId
  ));
  const providerBinding = latestUpdated(records.compressionSettings.providerBindings.filter((binding) =>
    binding.providerConfigId === primaryProvider.id
  ));
  const compressionConfigId = modelBinding?.compressionConfigId
    ?? providerBinding?.compressionConfigId
    ?? records.compressionSettings.defaultConfigId;
  const config = records.compressionConfigs.find((candidate) => candidate.id === compressionConfigId)
    ?? records.compressionConfigs[0];
  if (!config) throw new Error('没有可用的 LLM 压缩配置。');

  const providerOverride = (config.kind === 'auto' || config.kind === 'provider_native')
    && (config.providerNative?.providerConfigId?.trim() || config.providerNative?.model?.trim())
    ? config.providerNative
    : config.llmSummary;
  const compressionProviderId = providerOverride?.providerConfigId?.trim() || primaryProvider.id;
  const compressionProvider = records.providerConfigs.find((candidate) => candidate.id === compressionProviderId);
  if (!compressionProvider) {
    throw new Error(`压缩配置 ${config.id} 引用了不存在的 Provider ${compressionProviderId}。`);
  }
  const compressionModelId = providerOverride?.model?.trim()
    || (compressionProvider.id === primaryProvider.id ? primaryModelId : compressionProvider.model.trim());
  if (!compressionModelId || !providerContainsModel(compressionProvider, compressionModelId)) {
    throw new Error(`压缩配置 ${config.id} 的 Provider ${compressionProvider.id} 不包含模型 ${compressionModelId || '(空)'}。`);
  }
  const trigger = clonePlain(config.trigger);
  const rawThreshold = trigger.thresholdUnit === 'tokens'
    ? trigger.thresholdTokens
    : trigger.thresholdUnit === 'percent'
      ? Math.floor(contextWindowTokens * (trigger.thresholdPercent ?? 90) / 100)
      : undefined;
  const thresholdTokens = Math.max(1, Math.min(
    contextWindowTokens,
    Number.isSafeInteger(rawThreshold) && (rawThreshold ?? 0) > 0
      ? rawThreshold!
      : Math.floor(contextWindowTokens * 0.9)
  ));
  const frozenConfig: LlmCompressionConfigRecord = clonePlain(config);
  frozenConfig.providerNative = {
    ...(frozenConfig.providerNative ?? {}),
    providerConfigId: compressionProvider.id,
    model: compressionModelId,
    trustMode: frozenConfig.providerNative?.trustMode === 'trust_configured_endpoint'
      ? 'trust_configured_endpoint'
      : 'verified_only'
  };
  const compressionModelConfig = compressionProvider.modelConfigs.find((candidate) =>
    candidate.modelId === compressionModelId
  );
  const inheritedGenerationConfig = compressionModelConfig?.generationConfig
    ?? compressionProvider.generationConfig;
  const capabilities = resolveProviderModelCapabilities(
    compressionProvider,
    compressionModelId,
    frozenConfig.providerNative.trustMode
  );
  const summaryReasoning = resolveSummaryReasoning({
    mode: frozenConfig.llmSummary?.reasoning?.mode,
    methodGenerationConfig: frozenConfig.llmSummary?.generationConfig,
    inheritedGenerationConfig: frozenConfig.llmSummary?.reasoning?.mode === 'inherit_chat'
      ? primaryGenerationConfig
      : inheritedGenerationConfig,
    capabilities
  });
  assertSummaryReasoningPlan(summaryReasoning);
  const frozenSummary = {
    ...(frozenConfig.llmSummary ?? {}),
    providerConfigId: compressionProvider.id,
    model: compressionModelId,
    reasoning: { mode: summaryReasoning.intent }
  };
  if (summaryReasoning.generationConfig) frozenSummary.generationConfig = summaryReasoning.generationConfig;
  else delete frozenSummary.generationConfig;
  frozenConfig.llmSummary = frozenSummary;
  const nativeSameModel = compressionProvider.id === primaryProvider.id && compressionModelId === primaryModelId;
  if (!nativeSameModel) capabilities.nativeCompaction = {
    availability: 'unsupported', reason: '原生压缩状态必须由同一聊天渠道和模型消费；独立总结模型只使用文本摘要。'
  };
  const executionPlan = resolveCompressionExecutionPlan(frozenConfig, capabilities);
  const compressionContextWindowTokens = resolveContextWindow(compressionProvider, compressionModelId);
  const compressionMaxOutputTokens = resolveCompressionMaxOutputTokens(
    frozenConfig,
    compressionProvider,
    compressionModelId
  );
  return {
    thresholdTokens,
    snapshot: {
      enabled: frozenConfig.kind !== 'disabled',
      binding: modelBinding
        ? { kind: 'model', id: modelBinding.id }
        : providerBinding
          ? { kind: 'provider', id: providerBinding.id }
          : { kind: 'default', id: records.compressionSettings.defaultConfigId ?? null },
      config: frozenConfig,
      methodKind: frozenConfig.kind,
      executionPlan: clonePlain(executionPlan),
      trigger,
      thresholdTokens,
      provider: {
        providerConfigId: compressionProvider.id,
        provider: compressionProvider.provider,
        modelId: compressionModelId,
        contextWindowTokens: compressionContextWindowTokens,
        maxOutputTokens: compressionMaxOutputTokens,
        capabilities: clonePlain(capabilities),
        summaryReasoning: clonePlain(summaryReasoning),
        retryPolicy: frozenProviderRetryPolicy(compressionProvider, compressionModelId)
      }
    }
  };
}

function resolveCompressionMaxOutputTokens(
  config: LlmCompressionConfigRecord,
  provider: LlmProviderConfigRecord,
  modelId: string
): number {
  const providerGenerationConfig = provider.modelConfigs.find((candidate) => candidate.modelId === modelId)?.generationConfig
    ?? provider.generationConfig;
  const providerMaximum = positiveSafeIntegerOrUndefined(providerGenerationConfig?.maxOutputTokens);
  if (!['auto', 'provider_native', 'llm_summary', 'segmented_summary'].includes(config.kind)) {
    return providerMaximum ?? DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS;
  }

  return resolveSummaryOutputBudget(config.llmSummary?.targetTokens, config.llmSummary?.generationConfig);
}

function positiveSafeIntegerOrUndefined(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : undefined;
}

function frozenProviderRetryPolicy(
  provider: LlmProviderConfigRecord,
  modelId: string
): { enabled: boolean; maxRetries: number; retryDelayMs: number; forceAllErrors?: boolean } {
  const model = provider.modelConfigs.find((candidate) => candidate.modelId.trim() === modelId.trim());
  const enabled = model?.retryOnError ?? provider.retryOnError;
  const configured = model?.retryMaxAttempts ?? provider.retryMaxAttempts;
  const normalized = configured === -1
    ? MAX_RELIABLE_PROVIDER_RETRY_ATTEMPTS
    : Number.isSafeInteger(configured) && configured >= 0
      ? Math.min(configured, MAX_RELIABLE_PROVIDER_RETRY_ATTEMPTS)
      : 0;
  const configuredDelay = model?.retryDelaySeconds ?? provider.retryDelaySeconds;
  const retryDelaySeconds = Number.isSafeInteger(configuredDelay) && configuredDelay > 0
    ? Math.min(configuredDelay, MAX_LLM_RETRY_DELAY_SECONDS)
    : 0;
  return {
    enabled: enabled === true && normalized > 0,
    maxRetries: enabled === true ? normalized : 0,
    retryDelayMs: retryDelaySeconds * 1_000,
    ...((model ?? provider).retryForceAllErrors === true ? { forceAllErrors: true } : {})
  };
}

function latestUpdated<T extends { id: string; updatedAt: number; createdAt: number }>(items: readonly T[]): T | undefined {
  return [...items].sort((left, right) => right.updatedAt - left.updatedAt
    || right.createdAt - left.createdAt || right.id.localeCompare(left.id))[0];
}

/** The same built-in list each Agent and workflow falls back to in compile, keyed by its scope. */
function builtinToolPolicyRecords(agents: readonly AgentRecord[], workflows: readonly WorkflowRecord[]): BuiltinToolPolicyRecord[] {
  const records: BuiltinToolPolicyRecord[] = [];
  for (const agent of agents) {
    const builtin = BUILTIN_AGENT_DEFINITIONS[agent.kind] ?? BUILTIN_AGENT_DEFINITIONS[agent.id];
    if (builtin) {
      records.push({ id: `builtin-tool-policy:agent:${agent.id}`, scopeKind: 'agent', scopeId: agent.id, allowedTools: [...builtin.toolPolicy.allowedTools],
        ...(builtin.toolPolicy.sourceConfigs ? { sourceConfigs: clonePlain(builtin.toolPolicy.sourceConfigs) } : {}) });
    }
  }
  for (const workflow of workflows) {
    const builtin = BUILTIN_WORKFLOW_DEFINITIONS[workflow.id]
      ?? Object.values(BUILTIN_WORKFLOW_DEFINITIONS).find((candidate) => candidate.id === workflow.id);
    if (builtin?.toolPolicy) {
      records.push({ id: `builtin-tool-policy:workflow:${workflow.id}`, scopeKind: 'workflow', scopeId: workflow.id, allowedTools: [...builtin.toolPolicy.allowedTools],
        ...(builtin.toolPolicy.sourceConfigs ? { sourceConfigs: clonePlain(builtin.toolPolicy.sourceConfigs) } : {}) });
    }
  }
  return records;
}

function mergeAgentsWithBuiltins(configured: AgentRecord[]): AgentRecord[] {
  const byId = new Map(configured.map((agent) => [agent.id, { ...agent }]));
  for (const definition of Object.values(BUILTIN_AGENT_DEFINITIONS)) {
    if (byId.has(definition.id)) continue;
    byId.set(definition.id, {
      id: definition.id,
      name: definition.name,
      ...(definition.description ? { description: definition.description } : {}),
      kind: definition.kind,
      source: 'builtin',
      status: 'idle'
    });
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function mergeWorkflowsWithBuiltins(configured: WorkflowRecord[]): WorkflowRecord[] {
  const byId = new Map(configured.map((workflow) => [workflow.id, { ...workflow }]));
  for (const definition of Object.values(BUILTIN_WORKFLOW_DEFINITIONS)) {
    if (byId.has(definition.id)) continue;
    byId.set(definition.id, {
      id: definition.id,
      name: definition.name,
      ...(definition.description ? { description: definition.description } : {}),
      source: 'builtin',
      ...(definition.icon ? { icon: definition.icon } : {}),
      createdAt: 0,
      updatedAt: 0
    });
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
}

interface ScopeReference {
  scopeKind: ConfigScopeKind;
  scopeId?: string;
}

function resolveScopedRecord<
  TLink extends { scopeKind: string; scopeId?: string; role: string; updatedAt: number; createdAt: number; id: string },
  TRecord extends { id: string }
>(
  links: TLink[],
  records: TRecord[],
  scopesHighToLow: readonly ScopeReference[],
  recordId: (link: TLink) => string
): TRecord | undefined {
  for (const scope of scopesHighToLow) {
    const record = resolveRecordAtScope(links, records, scope, recordId);
    if (record) return record;
  }
  return undefined;
}

function resolveScopedRecords<
  TLink extends { scopeKind: string; scopeId?: string; role: string; updatedAt: number; createdAt: number; id: string },
  TRecord extends { id: string }
>(
  links: TLink[],
  records: TRecord[],
  scopesLowToHigh: readonly ScopeReference[],
  recordId: (link: TLink) => string
): TRecord[] {
  const result: TRecord[] = [];
  const seen = new Set<string>();
  for (const scope of scopesLowToHigh) {
    const record = resolveRecordAtScope(links, records, scope, recordId);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    result.push(record);
  }
  return result;
}

function resolveRecordAtScope<
  TLink extends { scopeKind: string; scopeId?: string; role: string; updatedAt: number; createdAt: number; id: string },
  TRecord extends { id: string }
>(
  links: TLink[],
  records: TRecord[],
  scope: ScopeReference,
  recordId: (link: TLink) => string
): TRecord | undefined {
  const selected = links
    .filter((link) => link.role === 'active'
      && link.scopeKind === scope.scopeKind
      && (scope.scopeKind === 'global' ? link.scopeId === undefined : link.scopeId === scope.scopeId))
    .sort((left, right) => right.updatedAt - left.updatedAt
      || right.createdAt - left.createdAt
      || right.id.localeCompare(left.id))[0];
  return selected ? records.find((record) => record.id === recordId(selected)) : undefined;
}

function latestScopedSelection<T extends { id: string; createdAt: number; updatedAt: number }>(records: T[]): T | undefined {
  return [...records].sort((left, right) => right.updatedAt - left.updatedAt
    || right.createdAt - left.createdAt
    || right.id.localeCompare(left.id))[0];
}

function resolveRequestedProvider(
  providers: readonly LlmProviderConfigRecord[],
  input: { providerConfigId?: string; providerKind?: LlmProviderConfigRecord['provider']; modelId?: string }
): LlmProviderConfigRecord | undefined {
  const providerConfigId = input.providerConfigId?.trim();
  // Agent、工作流和客户端选择里可能还存着原 DeepSeek 渠道类型。
  input = { ...input, providerKind: canonicalLlmProviderKind(input.providerKind) ?? input.providerKind };
  if (providerConfigId) {
    const provider = providers.find((candidate) => candidate.id === providerConfigId);
    if (!provider) throw new Error(`LLM Provider 配置不存在：${providerConfigId}`);
    if (input.providerKind && provider.provider !== input.providerKind) {
      throw new Error(`LLM Provider ${providerConfigId} 的类型与请求的 ${input.providerKind} 不一致。`);
    }
    return provider;
  }

  const modelId = input.modelId?.trim();
  const matching = providers.filter((provider) =>
    (!input.providerKind || provider.provider === input.providerKind)
    && (!modelId || providerContainsModel(provider, modelId))
  );
  if (matching.length > 1 && (input.providerKind || modelId)) {
    throw new Error('模型选择匹配多个 Provider 配置；TurnStart 必须携带 providerConfigId。');
  }
  if (matching.length === 0 && (input.providerKind || modelId)) {
    throw new Error(`没有 Provider 配置支持请求的模型 ${modelId || '(未指定)'}。`);
  }
  return matching[0] ?? providers[0];
}

function resolveContextWindow(provider: LlmProviderConfigRecord, modelId: string): number {
  const modelConfig = provider.modelConfigs.find((candidate) => candidate.modelId === modelId);
  const value = modelConfig?.contextWindowTokens ?? provider.contextWindowTokens;
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value! : 128_000;
}

function providerContainsModel(provider: LlmProviderConfigRecord, modelId: string): boolean {
  return provider.model.trim() === modelId
    || provider.models.some((candidate) => candidate.id.trim() === modelId)
    || provider.modelConfigs.some((candidate) => candidate.modelId.trim() === modelId);
}

function builtinSystemPromptPart(text: string | undefined): SystemPromptTextPart | undefined {
  return text?.trim() ? { text } : undefined;
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${label} must be non-empty.`);
  return value.trim();
}
