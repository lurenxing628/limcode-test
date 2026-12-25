#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = process.cwd();
const require = createRequire(import.meta.url);

const ALL_SCENARIOS = [
  'idle',
  'long-conv-load',
  'active-streaming',
  'context-assembly',
  'subagent-delivery',
  'delete-compress-recovery',
  'config-authority-burst',
  'cas-transfer-merge',
  'backup-tail-latency',
  'attachment-cold-boot'
];

const PRODUCTION_CAS_READ_CHUNK = 250;

const USAGE = [
  'Usage: node scripts/reliable-kernel/benchmark-backend-io.mjs [options]',
  `  --scenarios=all|${ALL_SCENARIOS.join(',')}`,
  '  --samples=3                  Number of measured samples per scenario (idle always runs 1 window)',
  '  --idle-ms=5500               Idle measurement duration in ms (covers 5s heartbeat)',
  '  --turns=200                  Turn count for long conversation (long-conv-load, context-assembly)',
  '  --deltas=200                 Stream delta count (active-streaming)',
  '  --compiled-root=dist/extension',
  '  --out=<path.json>            Write full JSON report',
  '  --compare=<baseline.json>    Print delta comparison table against a baseline JSON'
].join('\n');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const compiledRoot = path.resolve(repoRoot, option('compiled-root') ?? process.env.LIMCODE_COMPILED_ROOT ?? 'dist/extension');
const workerScenario = option('worker-scenario');

if (workerScenario) {
  runWorkerScenario(workerScenario).catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
} else {
  runOrchestrator().catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}

// ===========================================================================
// Orchestrator: spawns one isolated --require child per scenario
// ===========================================================================
async function runOrchestrator() {
  const scenarioArg = option('scenarios') ?? 'all';
  const selected = scenarioArg === 'all'
    ? ALL_SCENARIOS
    : scenarioArg.split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of selected) {
    if (!ALL_SCENARIOS.includes(name)) {
      throw new RangeError(`Unknown scenario "${name}". Valid: ${ALL_SCENARIOS.join(', ')}`);
    }
  }
  const samples = positiveInt(option('samples') ?? '3', 'samples');
  const idleMs = positiveInt(option('idle-ms') ?? '5500', 'idle-ms');
  const turns = positiveInt(option('turns') ?? '200', 'turns');
  const deltas = positiveInt(option('deltas') ?? '200', 'deltas');
  const outPath = option('out');
  const comparePath = option('compare');
  const preloadPath = path.join(__dirname, 'lib/backend-io-preload.cjs');

  const scenarios = {};
  const totalStart = performance.now();
  for (const name of selected) {
    process.stderr.write(`[bench-io] running scenario: ${name} ...\n`);
    const t0 = performance.now();
    scenarios[name] = await spawnScenarioChild(name, preloadPath, { samples, idleMs, turns, deltas });
    process.stderr.write(`[bench-io] finished ${name} in ${Math.round(performance.now() - t0)} ms\n`);
  }

  const failedScenarios = Object.entries(scenarios)
    .filter(([, sc]) => !sc.decisionMetrics?.correctness?.allPassed)
    .map(([name]) => name);

  const report = {
    kind: 'limcode-backend-io-benchmark',
    schemaVersion: 2,
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    config: { samples, idleMs, turns, deltas, compiledRoot },
    totalWallMs: round(performance.now() - totalStart),
    allCorrectnessPassed: failedScenarios.length === 0,
    failedScenarios,
    scenarios
  };

  if (outPath) {
    const resolvedOut = path.resolve(repoRoot, outPath);
    await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
    await fs.writeFile(resolvedOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stderr.write(`[bench-io] wrote report to ${resolvedOut}\n`);
  }

  printSummaryTable(report);

  if (comparePath) {
    const baseline = JSON.parse(await fs.readFile(path.resolve(repoRoot, comparePath), 'utf8'));
    printComparisonTable(baseline, report);
  }

  if (failedScenarios.length > 0) {
    throw new Error(`Correctness assertions failed in scenarios: ${failedScenarios.join(', ')}`);
  }
}

function spawnScenarioChild(name, preloadPath, cfg) {
  const channel = `limcode-bench-${name}-${process.pid}-${Date.now()}`;
  const args = [
    '--require', preloadPath,
    __filename,
    `--worker-scenario=${name}`,
    `--samples=${cfg.samples}`,
    `--idle-ms=${cfg.idleMs}`,
    `--turns=${cfg.turns}`,
    `--deltas=${cfg.deltas}`,
    `--compiled-root=${compiledRoot}`
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: {
        ...process.env,
        LIMCODE_COMPILED_ROOT: compiledRoot,
        LIMCODE_BENCH_CHANNEL: channel
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Scenario "${name}" exited with code ${code}:\n${stderr || stdout}`));
        return;
      }
      const marker = '__LIMCODE_BENCH_RESULT__';
      const idx = stdout.lastIndexOf(marker);
      if (idx === -1) {
        reject(new Error(`Scenario "${name}" produced no result marker.\nstdout: ${stdout.slice(-1000)}\nstderr: ${stderr.slice(-1000)}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.slice(idx + marker.length).trim()));
      } catch (error) {
        reject(new Error(`Failed to parse result for "${name}": ${error.message}\n${stderr}`));
      }
    });
  });
}

// ===========================================================================
// Worker Scenario Runner
// ===========================================================================
async function runWorkerScenario(name) {
  if (!globalThis.__limcodeBenchIO) {
    throw new Error('backend-io-preload.cjs was not loaded via --require.');
  }
  const samples = positiveInt(option('samples') ?? '3', 'samples');
  const idleMs = positiveInt(option('idle-ms') ?? '5500', 'idle-ms');
  const turns = positiveInt(option('turns') ?? '200', 'turns');
  const deltas = positiveInt(option('deltas') ?? '200', 'deltas');

  // Measure cold require time before loading reliableKernel modules (used by attachment-cold-boot)
  const tRequireStart = performance.now();
  const kernel = require(path.join(compiledRoot, 'backend/reliableKernel/index.js'));
  const requireReliableKernelMs = round(performance.now() - tRequireStart);

  const { RuntimePerformanceMetricCollector } = require(path.join(compiledRoot, 'backend/reliableKernel/runtimePerformanceMetrics.js'));
  const { emptyConversationContextHandleStateStep } = require(path.join(compiledRoot, 'backend/reliableKernel/conversationContextHandleState.js'));
  const { preparedContentObjectSteps } = require(path.join(compiledRoot, 'backend/reliableKernel/contentObjectTransaction.js'));
  const { ReliableChildAgentCoordinator } = require(path.join(compiledRoot, 'backend/reliableKernel/childAgentCoordinator.js'));
  const { childConversationModelProfiles } = require(path.join(compiledRoot, 'backend/reliableKernel/childThinkingInheritance.js'));
  const { ReliableConversationRunner } = require(path.join(compiledRoot, 'backend/application/reliableKernel/ReliableConversationRunner.js'));
  const { createRuntimeDeliveryWakeHandler } = require(path.join(compiledRoot, 'backend/application/reliableKernel/runtimeDeliveryWakeHandler.js'));
  const { stopAndDeleteConversation } = require(path.join(compiledRoot, 'backend/application/reliableKernel/conversationDeleteCommand.js'));
  const { ReliableContextTokenEstimator } = require(path.join(compiledRoot, 'backend/reliableKernel/contextTokenEstimator.js'));
  const { scanContextSegmentModelHandles, scanContextSegmentModelHandlesBatch } = require(path.join(compiledRoot, 'backend/reliableKernel/modelHandleCatalog.js'));
  const { AttachmentIngestService } = require(path.join(compiledRoot, 'backend/reliableKernel/attachmentIngest.js'));
  const { runAgentTool } = require(path.join(compiledRoot, 'backend/world/modules/tools/definitions/runAgent/index.js'));
  const { taskListTool } = require(path.join(compiledRoot, 'backend/world/modules/tools/definitions/taskList/index.js'));
  const Database = require('better-sqlite3');

  const ctx = {
    kernel,
    requireReliableKernelMs,
    RuntimePerformanceMetricCollector,
    emptyConversationContextHandleStateStep,
    preparedContentObjectSteps,
    ReliableChildAgentCoordinator,
    childConversationModelProfiles,
    ReliableConversationRunner,
    createRuntimeDeliveryWakeHandler,
    stopAndDeleteConversation,
    ReliableContextTokenEstimator,
    scanContextSegmentModelHandles,
    scanContextSegmentModelHandlesBatch,
    AttachmentIngestService,
    runAgentTool,
    taskListTool,
    Database,
    repo: (domain) => kernel.DOMAIN_REPOSITORIES.domain(domain)
  };

  let result;
  switch (name) {
    case 'idle':
      result = await scenarioIdle(ctx, { idleMs });
      break;
    case 'long-conv-load':
      result = await scenarioLongConvLoad(ctx, { samples, turns });
      break;
    case 'active-streaming':
      result = await scenarioActiveStreaming(ctx, { samples, deltas });
      break;
    case 'context-assembly':
      result = await scenarioContextAssembly(ctx, { samples, turns });
      break;
    case 'subagent-delivery':
      result = await scenarioSubagentDelivery(ctx, { samples });
      break;
    case 'delete-compress-recovery':
      result = await scenarioDeleteCompressRecovery(ctx, { samples });
      break;
    case 'config-authority-burst':
      result = await scenarioConfigAuthorityBurst(ctx, { samples });
      break;
    case 'cas-transfer-merge':
      result = await scenarioCasTransferMerge(ctx, { samples });
      break;
    case 'backup-tail-latency':
      result = await scenarioBackupTailLatency(ctx, { samples });
      break;
    case 'attachment-cold-boot':
      result = await scenarioAttachmentColdBoot(ctx, { samples });
      break;
    default:
      throw new Error(`Unsupported scenario: ${name}`);
  }

  process.stdout.write(`__LIMCODE_BENCH_RESULT__${JSON.stringify(result)}\n`);
}

// ===========================================================================
// Shared VS Code Shim for Real VscodeConfigurationAuthority Scenarios
// ===========================================================================
function installVscodeShim() {
  const Module = require('node:module');
  const origLoad = Module._load;
  const fsp = require('node:fs/promises');

  class BenchUri {
    constructor(value) {
      this.scheme = 'file';
      this.fsPath = path.resolve(value);
      this.path = this.fsPath.split(path.sep).join('/');
    }
    static file(value) { return new BenchUri(value); }
    static parse(value) {
      if (value.startsWith('file://')) return new BenchUri(decodeURIComponent(value.slice(7)));
      const parsed = new URL(value);
      return new BenchUri(decodeURIComponent(parsed.pathname));
    }
    static joinPath(base, ...parts) {
      return new BenchUri(path.join(base.fsPath, ...parts));
    }
    toString() { return `${this.scheme}://${this.path}`; }
    with(changes) {
      const next = new BenchUri(this.fsPath);
      Object.assign(next, this, changes);
      if (this.scheme === 'file' && typeof changes.path === 'string') next.fsPath = path.resolve(changes.path);
      return next;
    }
  }

  const vscodeShim = {
    Uri: BenchUri,
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    RelativePattern: class { constructor(baseUri, pattern) { this.baseUri = this.base = baseUri; this.pattern = pattern; } },
    workspace: {
      workspaceFolders: [],
      onDidChangeWorkspaceFolders() { return { dispose() {} }; },
      createFileSystemWatcher() { return { onDidCreate() { return { dispose() {} }; }, onDidChange() { return { dispose() {} }; }, onDidDelete() { return { dispose() {} }; }, dispose() {} }; },
      fs: {
        readFile: (uri) => fsp.readFile(uri.fsPath),
        createDirectory: (uri) => fsp.mkdir(uri.fsPath, { recursive: true }),
        async writeFile(uri, bytes) { await fsp.mkdir(path.dirname(uri.fsPath), { recursive: true }); await fsp.writeFile(uri.fsPath, bytes); },
        delete: (uri) => fsp.rm(uri.fsPath, { recursive: true, force: true }),
        async stat(uri) { const s = await fsp.stat(uri.fsPath); return { type: s.isDirectory() ? 2 : 1, ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size }; },
        async readDirectory(uri) {
          const entries = await fsp.readdir(uri.fsPath, { withFileTypes: true });
          return entries.map((e) => [e.name, e.isDirectory() ? 2 : 1]);
        }
      }
    }
  };

  Module._load = function (request, parent, isMain) {
    return request === 'vscode' ? vscodeShim : origLoad.call(this, request, parent, isMain);
  };

  return {
    BenchUri,
    vscodeShim,
    restore() { Module._load = origLoad; }
  };
}

// ===========================================================================
// Shared Fixture & Measurement Harness
// ===========================================================================
function createDeps(ctx, { provider, toolHost, dispatchSpecial, cancelTurnWaits, quiesce, holdRuntimeConvergence = false } = {}) {
  const defaultProvider = provider ?? {
    providerId: 'bench-provider',
    async sendFullRequest(_request, controls) {
      await controls.onEvent({
        kind: 'completed',
        streamSeq: '1',
        content: { role: 'model', parts: [{ text: 'bench ok' }] },
        usage: { input_tokens: 120, output_tokens: 24, total_tokens: 144 }
      });
    }
  };
  const baseTools = [
    ...(ctx.taskListTool ? [ctx.taskListTool] : []),
    ctx.runAgentTool,
    {
      execution: 'runtime',
      declaration: {
        name: 'bench_read',
        description: 'Synthetic readonly benchmark tool',
        parameters: { type: 'object', properties: { file: { type: 'string' } } },
        metadata: { category: 'general', scope: 'general', riskLevel: 'read', readonly: true, defaultEnabled: true, defaultAutoApproveExecution: true }
      },
      async execute() { return { ok: true, output: { content: 'bench-read-result' } }; }
    },
    {
      execution: 'runtime',
      declaration: {
        name: 'bench_write',
        description: 'Synthetic sequential benchmark tool',
        parameters: { type: 'object', properties: { note: { type: 'string' } } },
        metadata: { category: 'general', scope: 'general', riskLevel: 'write', readonly: false, defaultEnabled: true, defaultAutoApproveExecution: true }
      },
      async execute() { return { ok: true, output: { written: true } }; }
    }
  ];

  return {
    holdRuntimeConvergence,
    authorityCompiler: {
      async compile(request) {
        return {
          turnId: request.turnId,
          executorAgentId: request.executorAgentId,
          executionPreset: { content: JSON.stringify({ providerConfigId: 'bench-provider', modelId: 'bench-model' }) },
          authoritySnapshot: {
            content: JSON.stringify({
              kind: 'effective-turn-authority',
              turnId: request.turnId,
              conversationId: request.conversationId,
              executorAgentId: request.executorAgentId,
              model: {
                providerConfigId: 'bench-provider',
                provider: 'openai-compatible',
                modelId: 'bench-model',
                retryPolicy: { enabled: false, maxRetries: 0 }
              },
              modelProfile: {
                compressionThresholdTokens: 1_000_000,
                contextWindowTokens: 1_200_000,
                tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
              },
              toolPolicy: {
                id: 'bench-tools',
                allowedTools: ['update_task_list', 'run_agent', 'bench_read', 'bench_write'],
                preset: 'custom',
                toolConfigs: {
                  run_agent: { config: { maxChildAgentDepth: 3, maxConcurrentAgents: 8, allowDeleteSubagents: true } }
                },
                sourceConfigs: {}
              },
              planReviewPolicy: { mode: 'off', allowReadonlyBeforeApproval: true, requireForToolRiskLevels: [] },
              systemPrompt: { id: 'bench-prompt', text: 'You are a concise benchmark assistant.' },
              runtimeContext: { id: null, name: '', template: '' },
              workEnvironmentPolicy: { id: null, enabled: false, allowedWorkEnvironmentIds: [], defaultWorkEnvironmentId: null }
            })
          }
        };
      }
    },
    resolveWorkEnvironment: async () => undefined,
    mcpConnections: { async toolAnnotations() { return {}; }, async callTool() { return null; } },
    mcpPolicyGate: { async authorize() { return { toolPolicyAllowed: true, planReviewAllowed: true }; } },
    attachmentSettings: {
      async loadGlobalSettings() {
        return { section: 'attachments', settings: { maxStoredInlineFileMb: 25 }, filePath: 'unused' };
      }
    },
    providers: { resolve() { return defaultProvider; } },
    createToolDispatcher: (deps) => new ctx.kernel.ReliableToolDispatcher({
      ...deps,
      effects: deps.runtime.effects,
      host: toolHost ?? {
        definitions() { return baseTools; },
        async executeNoEffect(_def, input) {
          return { ok: true, output: { tool: input.toolName, ok: true, payload: 'x'.repeat(256) } };
        },
        ...(dispatchSpecial ? { dispatchSpecial } : {}),
        async cancelTurnWaits(input) {
          if (cancelTurnWaits) await cancelTurnWaits(input);
        },
        async quiesce(reason) {
          if (quiesce) await quiesce(reason);
        },
        async dispose() {}
      }
    })
  };
}

/**
 * Seed a conversation with unique bodies for EVERY turn (no artificial 80-turn body recycling).
 */
async function seedLongConversation(ctx, app, {
  conversationId,
  turns,
  sidebarCount = 0,
  includeTaskList = true,
  includeChildAgents = 0,
  uniqueBodies = true
}) {
  const { repo, emptyConversationContextHandleStateStep, preparedContentObjectSteps } = ctx;
  const baseTs = Date.parse('2026-10-01T00:00:00.000Z');
  let tick = 0;
  const nextIso = () => new Date(baseTs + (++tick) * 1000).toISOString();

  if (sidebarCount > 0) {
    const sidebarBodies = [];
    for (let i = 1; i <= sidebarCount; i++) {
      sidebarBodies.push({
        content: JSON.stringify({
          role: 'user',
          parts: [{ text: `Sidebar conversation ${i} seed message for history listing. ${pseudoText(10_000 + i, 96)}` }]
        }),
        contentType: 'application/vnd.limcode.message+json'
      });
    }
    const preparedSidebar = await app.contentStore.prepareBatch(app.database, sidebarBodies);
    const SIDEBAR_CHUNK = 50;
    for (let start = 0; start < sidebarCount; start += SIDEBAR_CHUNK) {
      const end = Math.min(sidebarCount, start + SIDEBAR_CHUNK);
      const steps = [...preparedContentObjectSteps(preparedSidebar.slice(start, end))];
      for (let i = start + 1; i <= end; i++) {
        const cid = `sidebar-conv-${String(i).padStart(4, '0')}`;
        const ts = nextIso();
        const body = preparedSidebar[i - 1].metadata;
        steps.push(
          repo('Conversation').insert({ id: cid, title: `Sidebar ${i}`, status: 'active', created_at: ts, updated_at: ts }),
          emptyConversationContextHandleStateStep(cid, ts),
          repo('AgentConversationLink').insert({ id: `${cid}-agent`, conversation_id: cid, agent_id: 'agent-main', role: 'default', created_at: ts, updated_at: ts }),
          repo('Message').insert({ id: `${cid}-m1`, created_at: ts, updated_at: ts, deleted_at: null }),
          repo('MessageRevision').insert({ id: `${cid}-r1`, message_id: `${cid}-m1`, revision_seq: 1n, role: 'user', content_object_id: body.id, created_at: ts }),
          repo('MessageCurrentRevisionLink').insert({ id: `${cid}-c1`, message_id: `${cid}-m1`, revision_id: `${cid}-r1`, updated_at: ts }),
          repo('MessagePartOfConversation').insert({ id: `${cid}-p1`, conversation_id: cid, message_id: `${cid}-m1`, message_seq: 1n, created_at: ts })
        );
      }
      await app.database.transaction(steps);
    }
  }

  const convTs = nextIso();
  await app.database.transaction([
    repo('Conversation').insert({ id: conversationId, title: `Long Conversation (${turns} turns)`, status: 'active', created_at: convTs, updated_at: convTs }),
    emptyConversationContextHandleStateStep(conversationId, convTs),
    repo('AgentConversationLink').insert({ id: `${conversationId}-agent`, conversation_id: conversationId, agent_id: 'agent-main', role: 'default', created_at: convTs, updated_at: convTs })
  ]);

  // Distinct bodies for EVERY turn when uniqueBodies=true (eliminating the old 80-turn cap distortion).
  const distinctCount = uniqueBodies ? turns : Math.min(turns, 80);
  const preparedUsers = [];
  const preparedModels = [];
  const PREP_CHUNK = 100;
  for (let start = 0; start < distinctCount; start += PREP_CHUNK) {
    const end = Math.min(distinctCount, start + PREP_CHUNK);
    const userInputs = [];
    const modelInputs = [];
    for (let i = start; i < end; i++) {
      userInputs.push({
        content: JSON.stringify({
          role: 'user',
          parts: [{ text: `User turn #${i + 1} (${conversationId}): Inspect module_${i}.ts and explain query path. ${pseudoText(i * 3 + 1, 320)}` }]
        }),
        contentType: 'application/vnd.limcode.message+json'
      });
      modelInputs.push({
        content: JSON.stringify({
          role: 'model',
          parts: [
            { thought: true, text: `Reasoning for turn #${i + 1} (${conversationId}): checking indexes and cache keys. ${pseudoText(i * 3 + 2, 240)}` },
            { text: `Answer for turn #${i + 1} (${conversationId}): completed analysis of module_${i}.ts. ${pseudoText(i * 3 + 3, 512)}` }
          ]
        }),
        contentType: 'application/vnd.limcode.message+json'
      });
    }
    const uBatch = await app.contentStore.prepareBatch(app.database, userInputs);
    const mBatch = await app.contentStore.prepareBatch(app.database, modelInputs);
    preparedUsers.push(...uBatch);
    preparedModels.push(...mBatch);
    await app.database.transaction(preparedContentObjectSteps([...uBatch, ...mBatch]));
  }

  const authDoc = await app.contentStore.prepare(app.database, JSON.stringify({
    kind: 'effective-turn-authority',
    turnId: `${conversationId}-turn-${turns}`,
    conversationId,
    executorAgentId: 'agent-main',
    model: { providerConfigId: 'bench-provider', provider: 'openai-compatible', modelId: 'bench-model', retryPolicy: { enabled: false, maxRetries: 0 } },
    modelProfile: { compressionThresholdTokens: 1_000_000, contextWindowTokens: 1_200_000, tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 } },
    toolPolicy: { id: 'bench-tools', allowedTools: ['update_task_list', 'run_agent', 'bench_read', 'bench_write'], preset: 'custom', toolConfigs: {}, sourceConfigs: {} },
    planReviewPolicy: { mode: 'off', allowReadonlyBeforeApproval: true, requireForToolRiskLevels: [] },
    systemPrompt: { id: 'bench-prompt', text: 'You are a concise benchmark assistant.' },
    runtimeContext: { id: null, name: '', template: '' },
    workEnvironmentPolicy: { id: null, enabled: false, allowedWorkEnvironmentIds: [], defaultWorkEnvironmentId: null }
  }), 'application/json');
  const presetDoc = await app.contentStore.prepare(app.database, JSON.stringify({
    providerConfigId: 'bench-provider', modelId: 'bench-model'
  }), 'application/json');
  await app.database.transaction(preparedContentObjectSteps([authDoc, presetDoc]));

  let msgSeq = 0n;
  let prevNodeId = null;
  let segCount = 0n;
  let lastTurnId = null;
  const CHUNK = 40;
  for (let start = 1; start <= turns; start += CHUNK) {
    const end = Math.min(turns, start + CHUNK - 1);
    const steps = [];
    for (let t = start; t <= end; t++) {
      const ts = nextIso();
      const turnId = `${conversationId}-turn-${t}`;
      lastTurnId = turnId;
      const uContent = preparedUsers[(t - 1) % distinctCount].metadata;
      const mContent = preparedModels[(t - 1) % distinctCount].metadata;
      const uMsgId = `${conversationId}-um-${t}`;
      const mMsgId = `${conversationId}-mm-${t}`;
      const uRevId = `${uMsgId}-r1`;
      const mRevId = `${mMsgId}-r1`;
      const uSegId = `${conversationId}-useg-${t}`;
      const mSegId = `${conversationId}-mseg-${t}`;
      const uNodeId = `${conversationId}-unode-${t}`;
      const mNodeId = `${conversationId}-mnode-${t}`;

      steps.push(
        repo('Turn').insert({ id: turnId, conversation_id: conversationId, status: 'terminated', created_at: ts, updated_at: ts, terminal_at: ts }),
        repo('TurnTermination').insert({ id: `${turnId}-term`, turn_id: turnId, terminal_status: 'completed', reason: 'completed', created_at: ts }),
        repo('Message').insert({ id: uMsgId, created_at: ts, updated_at: ts, deleted_at: null }),
        repo('MessageRevision').insert({ id: uRevId, message_id: uMsgId, revision_seq: 1n, role: 'user', content_object_id: uContent.id, created_at: ts }),
        repo('MessageCurrentRevisionLink').insert({ id: `${uMsgId}-cur`, message_id: uMsgId, revision_id: uRevId, updated_at: ts }),
        repo('MessagePartOfConversation').insert({ id: `${uMsgId}-part`, conversation_id: conversationId, message_id: uMsgId, message_seq: ++msgSeq, created_at: ts }),
        repo('MessageTurnLink').insert({ id: `${uMsgId}-tl`, message_id: uMsgId, turn_id: turnId, role: 'input', created_at: ts }),
        repo('Message').insert({ id: mMsgId, created_at: ts, updated_at: ts, deleted_at: null }),
        repo('MessageRevision').insert({ id: mRevId, message_id: mMsgId, revision_seq: 1n, role: 'model', content_object_id: mContent.id, created_at: ts }),
        repo('MessageCurrentRevisionLink').insert({ id: `${mMsgId}-cur`, message_id: mMsgId, revision_id: mRevId, updated_at: ts }),
        repo('MessagePartOfConversation').insert({ id: `${mMsgId}-part`, conversation_id: conversationId, message_id: mMsgId, message_seq: ++msgSeq, created_at: ts }),
        repo('MessageTurnLink').insert({ id: `${mMsgId}-tl`, message_id: mMsgId, turn_id: turnId, role: 'output', created_at: ts }),
        repo('ContextSegment').insert({ id: uSegId, content_object_id: uContent.id, segment_kind: 'message', created_at: ts }),
        repo('ContextSegmentSource').insert({ id: `${uSegId}-src`, segment_id: uSegId, source_kind: 'message_revision', source_id: uRevId, source_revision: '1', created_at: ts }),
        repo('ContextSequenceNode').insert({ id: uNodeId, parent_node_id: prevNodeId, segment_id: uSegId, created_at: ts }),
        repo('ContextSegment').insert({ id: mSegId, content_object_id: mContent.id, segment_kind: 'message', created_at: ts }),
        repo('ContextSegmentSource').insert({ id: `${mSegId}-src`, segment_id: mSegId, source_kind: 'message_revision', source_id: mRevId, source_revision: '1', created_at: ts }),
        repo('ContextSequenceNode').insert({ id: mNodeId, parent_node_id: uNodeId, segment_id: mSegId, created_at: ts })
      );
      prevNodeId = mNodeId;
      segCount += 2n;
    }
    await app.database.transaction(steps);
  }

  const rootId = `${conversationId}-ctx-root-1`;
  const authId = `${conversationId}-auth-last`;
  const headTs = nextIso();
  const handleStateId = (await app.database.snapshot([
    repo('ConversationContextHandleState').list({ where: { conversation_id: conversationId }, limit: 1 })
  ])).snapshot[0][0].id;
  await app.database.transaction([
    repo('ContextSequenceRoot').insert({
      id: rootId,
      conversation_id: conversationId,
      root_seq: 1n,
      root_node_id: prevNodeId,
      tail_node_id: null,
      tail_segment_count: 0n,
      segment_count: segCount,
      estimated_tokens: segCount * 150n,
      created_at: headTs
    }),
    repo('ConversationContextHeadLink').insert({
      id: `${conversationId}-ctx-head`,
      conversation_id: conversationId,
      root_id: rootId,
      updated_at: headTs
    }),
    repo('ConversationContextHandleState').update(handleStateId, {
      context_root_id: rootId,
      state: 'ready',
      revision: 1n,
      provenance_revision: 0n,
      content_object_id: null,
      requires_native_reset: 0n,
      updated_at: headTs
    }),
    repo('ContextRootHandleCatalog').insert({
      id: `context_root_handle_catalog:${conversationId.length}:${conversationId}${rootId}:0`,
      conversation_id: conversationId,
      context_root_id: rootId,
      provenance_revision: 0n,
      root_node_id: prevNodeId,
      tail_node_id: null,
      tail_segment_count: 0n,
      segment_count: segCount,
      content_object_id: null,
      created_at: headTs
    }),
    repo('AuthoritySnapshot').insert({
      id: authId,
      turn_id: lastTurnId,
      content_object_id: authDoc.metadata.id,
      created_at: headTs
    }),
    repo('TurnExecutorLink').insert({
      id: `${conversationId}-exec-last`,
      turn_id: lastTurnId,
      agent_id: 'agent-main',
      created_at: headTs
    })
  ]);

  if (includeTaskList) {
    const taskTurn = await app.turns.input({
      source: { kind: 'command', key: `${conversationId}-task-seed-turn` },
      conversationId,
      leaseOwnerId: 'seed-task-owner',
      hostBootId: app.database.hostBootId,
      leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      content: 'seed task list'
    });
    for (let i = 1; i <= 5; i++) {
      const tcId = `${conversationId}-task-${i}`;
      await app.runtime.effects.createToolCall({
        source: { kind: 'internal', key: `seed:${tcId}` },
        toolCallId: tcId,
        turnId: taskTurn.turnId,
        toolName: 'update_task_list',
        arguments: {
          mode: i === 1 ? 'rewrite' : 'update',
          items: [
            { title: `Task A ${i}`, status: i >= 3 ? 'completed' : 'in_progress' },
            { title: `Task B ${i}`, status: 'pending' }
          ]
        }
      });
      await app.runtime.effects.settleWithoutEffect({
        source: { kind: 'internal', key: `seed-settle:${tcId}` },
        toolCallId: tcId,
        status: 'succeeded',
        detail: {
          kind: 'task-list',
          operation: {
            mode: i === 1 ? 'rewrite' : 'update',
            items: [
              { title: `Task A ${i}`, status: i >= 3 ? 'completed' : 'in_progress' },
              { title: `Task B ${i}`, status: 'pending' }
            ]
          }
        }
      });
    }
    await app.turns.terminal({
      source: { kind: 'internal', key: `${conversationId}-task-seed-done` },
      turnId: taskTurn.turnId,
      terminalStatus: 'completed',
      reason: 'completed'
    });
  }

  const children = [];
  if (includeChildAgents > 0) {
    const parentTurn = await app.turns.input({
      source: { kind: 'command', key: `${conversationId}-child-parent` },
      conversationId,
      leaseOwnerId: 'seed-owner',
      hostBootId: app.database.hostBootId,
      leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      content: 'spawn seeded children'
    });
    for (let i = 1; i <= includeChildAgents; i++) {
      const tcId = `${conversationId}-spawn-tc-${i}`;
      await app.runtime.effects.createToolCall({
        source: { kind: 'internal', key: `seed-tc:${tcId}` },
        toolCallId: tcId,
        turnId: parentTurn.turnId,
        toolName: 'run_agent',
        arguments: { operation: 'spawn', taskName: `seeded-child-${i}`, prompt: 'Inspect' }
      });
      const spawned = await app.runtime.children.spawn({
        sourceToolCallId: tcId,
        childAgentId: 'agent-main',
        modelFallback: { providerConfigId: 'bench-provider', model: 'bench-model' },
        title: `seeded-child-${i}`,
        prompt: 'Inspect',
        completionPolicy: 'background',
        sourceSettlement: 'child_handle',
        leaseOwnerId: `seed-child-owner-${i}`,
        leaseExpiresAt: new Date(Date.now() + 300_000).toISOString()
      });
      await app.database.transaction([
        repo('ToolCall').update(tcId, { status: 'terminal', updated_at: nextIso() })
      ]);
      await app.turns.terminal({
        source: { kind: 'internal', key: `seed-child-term:${i}` },
        turnId: spawned.childTurnId,
        terminalStatus: 'completed',
        reason: 'completed'
      });
      await app.runtime.children.observeTurnTerminal(spawned.childExecutionId, spawned.childTurnId);
      children.push(spawned);
    }
    await app.turns.terminal({
      source: { kind: 'internal', key: `${conversationId}-child-parent-done` },
      turnId: parentTurn.turnId,
      terminalStatus: 'completed',
      reason: 'completed'
    });
  }

  return {
    conversationId,
    rootId,
    lastTurnId,
    authoritySnapshotId: authId,
    messageCount: Number(msgSeq),
    distinctBodyPairs: distinctCount,
    children
  };
}

/**
 * Helper to connect a ClientFeed session and properly ACK BOTH the synchronous initial
 * snapshot frame returned during connect() AND all subsequent frames.
 */
async function connectAndAckFeed(app, { activeConversationId, ackDelayMs = 0, onFrame }) {
  const pendingInitial = [];
  let conn = null;
  let framesReceived = 0;
  let framesAcked = 0;
  const inflightAcks = new Set();

  const scheduleAck = (frame) => {
    const doAck = () => {
      if (!conn) return;
      try {
        app.runtime.clientFeed.acknowledge({
          sessionId: conn.sessionId,
          hostBootId: conn.hostBootId,
          messageSeq: frame.messageSeq
        });
        framesAcked += 1;
      } catch {
        // Session may have been disconnected during shutdown
      }
    };
    if (ackDelayMs > 0) {
      const p = delay(ackDelayMs).then(doAck).finally(() => inflightAcks.delete(p));
      inflightAcks.add(p);
    } else {
      doAck();
    }
  };

  conn = await app.runtime.clientFeed.connect({
    activeConversationId,
    send(frame) {
      framesReceived += 1;
      if (onFrame) onFrame(frame);
      if (conn) scheduleAck(frame);
      else pendingInitial.push(frame);
    }
  });

  // Immediately ACK any initial snapshot frame sent synchronously during connect()
  for (const frame of pendingInitial.splice(0)) {
    scheduleAck(frame);
  }

  return {
    conn,
    get framesReceived() { return framesReceived; },
    get framesAcked() { return framesAcked; },
    async drainAcks() {
      while (inflightAcks.size > 0) {
        await Promise.all([...inflightAcks]);
      }
    },
    disconnect() {
      app.runtime.clientFeed.disconnect(conn.sessionId);
    }
  };
}

async function fileSizeOrZero(filePath) {
  if (!filePath) return 0;
  try {
    const st = await fs.stat(filePath);
    return st.size;
  } catch {
    return 0;
  }
}

function createAssertionCollector() {
  const checks = [];
  return {
    check(name, passed, detail = '') {
      checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
      if (!passed) {
        throw new Error(`Benchmark correctness assertion failed [${name}]${detail ? `: ${detail}` : ''}`);
      }
    },
    summary() {
      const passed = checks.filter((c) => c.passed).length;
      const failed = checks.length - passed;
      return { passed, failed, allPassed: failed === 0, checks };
    }
  };
}

async function measureWindow(ctx, { windowId, runtimeRoot, workspaceRoot = '', app, dbPath, packedCasPath, run }) {
  const collector = app ? new ctx.RuntimePerformanceMetricCollector(200_000) : null;
  const detach = app ? app.database.attachPerformanceMetrics(collector) : () => {};
  const beforeInspect = app ? await app.database.inspect() : null;
  const beforeCasCache = app ? app.contentStore.inspectReadCache() : null;

  let peakMem = captureMem();
  const memTimer = setInterval(() => {
    peakMem = maxMem(peakMem, captureMem());
  }, 15);
  if (typeof memTimer.unref === 'function') memTimer.unref();

  await globalThis.__limcodeBenchIO.startWindow(windowId, { runtimeRoot, workspaceRoot });
  const t0 = performance.now();
  let extra = {};
  let afterInspect = null;
  let afterCasCache = null;
  let postApp = app;
  let assertions = { passed: 0, failed: 0, allPassed: true, checks: [] };
  let throughput = null;
  let scaleRatio = null;
  try {
    const assert = createAssertionCollector();
    const out = await run({
      assert,
      sampleMemory() { peakMem = maxMem(peakMem, captureMem()); },
      attachApp(openedApp) { postApp = openedApp; }
    });
    peakMem = maxMem(peakMem, captureMem());
    assertions = assert.summary();
    if (out && typeof out === 'object') {
      extra = out.extra ?? out;
      if (out.app) postApp = out.app;
      if (out.throughput) throughput = out.throughput;
      if (out.scaleRatio) scaleRatio = out.scaleRatio;
    }
  } finally {
    clearInterval(memTimer);
  }
  const wallMs = performance.now() - t0;
  const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(windowId);
  if (postApp) {
    afterInspect = await postApp.database.inspect().catch(() => null);
    afterCasCache = postApp.contentStore.inspectReadCache();
  }
  detach();
  const metricEvents = collector ? collector.snapshot().events : [];
  const resolvedDbPath = dbPath ?? postApp?.database?.binding?.paths?.databasePath ?? null;
  const resolvedPackedPath = packedCasPath ?? (postApp?.database?.binding?.paths?.casRootPath
    ? path.join(postApp.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite')
    : null);
  const dbBytes = await fileSizeOrZero(resolvedDbPath);
  const walBytes = await fileSizeOrZero(resolvedDbPath ? `${resolvedDbPath}-wal` : null);

  return {
    wallMs: round(wallMs),
    rawBuckets,
    metricEvents,
    inspectDelta: computeInspectDelta(beforeInspect, afterInspect),
    casCacheDelta: computeCasCacheDelta(beforeCasCache, afterCasCache),
    dbPath: resolvedDbPath,
    packedCasPath: resolvedPackedPath,
    dbBytes,
    walBytes,
    peakMem,
    assertions,
    throughput,
    scaleRatio,
    extra
  };
}

function mergeAndAnalyzeSample(ctx, sample, explainCache) {
  const sqlMap = new Map();
  const dbIpc = {};
  const dbIpcDomains = {};
  const packedIpc = {};
  const cas = {
    logicalReadCalls: 0, logicalReadObjects: 0, logicalReadBytes: 0,
    logicalPrepareCalls: 0, logicalPrepareObjects: 0,
    physicalLooseReads: 0, physicalLooseReadBytes: 0,
    physicalLooseRangeReads: 0, physicalLooseRangeBytes: 0,
    physicalLooseWrites: 0, physicalLooseWriteBytes: 0,
    physicalLooseInspects: 0,
    physicalPackedReads: 0, physicalPackedReadHits: 0, physicalPackedReadBytes: 0,
    physicalPackedWrites: 0, physicalPackedWriteEntries: 0, physicalPackedWriteBytes: 0,
    physicalPackedInspects: 0,
    verifyCalls: 0, verifyBytes: 0
  };
  const sha256 = { calls: 0, bytes: 0 };
  const handleScan = { calls: 0, hits: 0, misses: 0, totalMs: 0 };
  const contextTransfer = { calls: 0, segments: 0, packedBytes: 0, logicalBytes: 0, totalMs: 0 };
  const config = {
    lockAcquisitions: 0, lockWaitMs: 0, maxLockWaitMs: 0, lockHoldMs: 0, lockWaitSamples: [],
    storeReads: 0, storeWrites: 0, jsonReads: 0,
    indexWriteCount: 0, indexWriteBytes: 0, recordWriteCount: 0, recordWriteBytes: 0
  };
  const workerMeta = {};
  const fsMap = new Map();

  for (const bucket of sample.rawBuckets) {
    if (bucket.threadMeta) {
      workerMeta[bucket.role || `thread-${bucket.threadId}`] = bucket.threadMeta;
    }
    for (const s of bucket.sqlite) {
      const dbTag = s.dbPath.includes('cas-small.sqlite') ? 'cas-packed' : s.dbPath.includes('limcode.sqlite') ? 'runtime' : 'other';
      const key = `${dbTag}|${s.method}|${s.sql}`;
      let cur = sqlMap.get(key);
      if (!cur) {
        cur = {
          db: dbTag,
          dbPath: s.dbPath,
          method: s.method,
          reader: s.reader,
          sql: s.sql,
          sampleSql: s.sampleSql,
          execCount: 0,
          rowsReturned: 0,
          rowsMutated: 0,
          execMs: 0
        };
        sqlMap.set(key, cur);
      }
      cur.execCount += s.execCount;
      cur.rowsReturned += s.rowsReturned;
      cur.rowsMutated += s.rowsMutated;
      cur.execMs += s.execMs;
    }
    for (const [k, v] of Object.entries(bucket.ipc.dbWorker)) {
      dbIpc[k] ??= { count: 0, errors: 0, totalMs: 0 };
      dbIpc[k].count += v.count;
      dbIpc[k].errors += v.errors;
      dbIpc[k].totalMs += v.totalMs;
    }
    for (const [k, v] of Object.entries(bucket.ipc.dbWorkerDomains || {})) {
      dbIpcDomains[k] ??= { count: 0, sampleCaller: v.sampleCaller || '' };
      dbIpcDomains[k].count += v.count;
      if (!dbIpcDomains[k].sampleCaller && v.sampleCaller) dbIpcDomains[k].sampleCaller = v.sampleCaller;
    }
    for (const [k, v] of Object.entries(bucket.ipc.packedCasWorker)) {
      packedIpc[k] ??= { count: 0, errors: 0, totalMs: 0, bytes: 0 };
      packedIpc[k].count += v.count;
      packedIpc[k].errors += v.errors;
      packedIpc[k].totalMs += v.totalMs;
      packedIpc[k].bytes += v.bytes;
    }
    for (const key of Object.keys(cas)) cas[key] += bucket.cas[key] || 0;
    sha256.calls += bucket.sha256.calls || 0;
    sha256.bytes += bucket.sha256.bytes || 0;
    if (bucket.handleScan) {
      handleScan.calls += bucket.handleScan.calls || 0;
      handleScan.hits += bucket.handleScan.hits || 0;
      handleScan.misses += bucket.handleScan.misses || 0;
      handleScan.totalMs += bucket.handleScan.totalMs || 0;
    }
    if (bucket.contextTransfer) {
      contextTransfer.calls += bucket.contextTransfer.calls || 0;
      contextTransfer.segments += bucket.contextTransfer.segments || 0;
      contextTransfer.packedBytes += bucket.contextTransfer.packedBytes || 0;
      contextTransfer.logicalBytes += bucket.contextTransfer.logicalBytes || 0;
      contextTransfer.totalMs += bucket.contextTransfer.totalMs || 0;
    }
    if (bucket.config) {
      config.lockAcquisitions += bucket.config.lockAcquisitions || 0;
      config.lockWaitMs += bucket.config.lockWaitMs || 0;
      config.maxLockWaitMs = Math.max(config.maxLockWaitMs, bucket.config.maxLockWaitMs || 0);
      config.lockHoldMs += bucket.config.lockHoldMs || 0;
      if (Array.isArray(bucket.config.lockWaitSamples)) {
        config.lockWaitSamples.push(...bucket.config.lockWaitSamples);
      }
      config.storeReads += bucket.config.storeReads || 0;
      config.storeWrites += bucket.config.storeWrites || 0;
      config.jsonReads += bucket.config.jsonReads || 0;
      config.indexWriteCount += bucket.config.indexWriteCount || 0;
      config.indexWriteBytes += bucket.config.indexWriteBytes || 0;
      config.recordWriteCount += bucket.config.recordWriteCount || 0;
      config.recordWriteBytes += bucket.config.recordWriteBytes || 0;
    }
    for (const f of bucket.fsOps) {
      const key = `${f.op}|${f.category}`;
      let cur = fsMap.get(key);
      if (!cur) {
        cur = { op: f.op, category: f.category, count: 0, bytes: 0, totalMs: 0 };
        fsMap.set(key, cur);
      }
      cur.count += f.count;
      cur.bytes += f.bytes;
      cur.totalMs += f.totalMs;
    }
  }

  handleScan.totalMs = round(handleScan.totalMs);
  contextTransfer.totalMs = round(contextTransfer.totalMs);
  config.lockWaitMs = round(config.lockWaitMs);
  config.maxLockWaitMs = round(config.maxLockWaitMs);
  config.lockHoldMs = round(config.lockHoldMs);

  const statements = Array.from(sqlMap.values());
  annotateExplainPlans(ctx, statements, sample.dbPath, sample.packedCasPath, explainCache);

  let totalSqlExecs = 0;
  let totalReadExecs = 0;
  let totalWriteExecs = 0;
  let totalRowsReturned = 0;
  let totalRowsMutated = 0;
  let totalSqlExecMs = 0;
  let authoritySnapshotReads = 0;
  const explainDiagnosticScans = [];

  for (const st of statements) {
    totalSqlExecs += st.execCount;
    if (st.reader) totalReadExecs += st.execCount;
    else totalWriteExecs += st.execCount;
    totalRowsReturned += st.rowsReturned;
    totalRowsMutated += st.rowsMutated;
    totalSqlExecMs += st.execMs;
    if (st.reader && /\bauthority_snapshot\b/i.test(st.sql)) {
      authoritySnapshotReads += st.execCount;
    }
    if (st.planKind === 'TABLE_SCAN') {
      const estRows = (st.scannedTableRows ?? 0) * st.execCount;
      explainDiagnosticScans.push({
        db: st.db,
        execCount: st.execCount,
        scannedTables: st.scannedTables,
        scannedTableRows: st.scannedTableRows,
        estimatedRowsScanned: estRows,
        execMs: round(st.execMs),
        plan: st.plan,
        sql: st.sql.slice(0, 180)
      });
    }
  }

  explainDiagnosticScans.sort((a, b) => b.estimatedRowsScanned - a.estimatedRowsScanned || b.execCount - a.execCount);

  const topSqlByExec = [...statements]
    .sort((a, b) => b.execCount - a.execCount || b.execMs - a.execMs)
    .slice(0, 12)
    .map((st) => ({
      db: st.db,
      method: st.method,
      planKind: st.planKind,
      execCount: st.execCount,
      rowsReturned: st.rowsReturned,
      rowsMutated: st.rowsMutated,
      execMs: round(st.execMs),
      sql: st.sql.slice(0, 180)
    }));

  const topSqlByTime = [...statements]
    .sort((a, b) => b.execMs - a.execMs || b.execCount - a.execCount)
    .slice(0, 10)
    .map((st) => ({
      db: st.db,
      method: st.method,
      planKind: st.planKind,
      execCount: st.execCount,
      rowsReturned: st.rowsReturned,
      rowsMutated: st.rowsMutated,
      execMs: round(st.execMs),
      sql: st.sql.slice(0, 180)
    }));

  const dbIpcTotal = Object.values(dbIpc).reduce((s, v) => s + v.count, 0);
  const packedIpcTotal = Object.values(packedIpc).reduce((s, v) => s + v.count, 0);
  for (const v of Object.values(dbIpc)) v.totalMs = round(v.totalMs);
  for (const v of Object.values(packedIpc)) v.totalMs = round(v.totalMs);

  const fsOpsList = Array.from(fsMap.values()).map((f) => ({ ...f, totalMs: round(f.totalMs) }));
  fsOpsList.sort((a, b) => b.count - a.count);
  const fsTotal = fsOpsList.reduce((s, f) => s + f.count, 0);
  const fsByCategory = {};
  const fsByOp = {};
  let fsWriteBytes = 0;
  let fsReadBytes = 0;
  for (const f of fsOpsList) {
    fsByCategory[f.category] = (fsByCategory[f.category] ?? 0) + f.count;
    fsByOp[f.op] = (fsByOp[f.op] ?? 0) + f.count;
    if (f.category !== 'module-load') {
      if (f.op === 'writeFile' || f.op === 'writeFileSync' || f.op === 'fh.writeFile') fsWriteBytes += f.bytes;
      else if (f.op === 'readFile' || f.op === 'readFileSync' || f.op === 'fh.read') fsReadBytes += f.bytes;
    }
  }
  const fsRuntimeOps = fsTotal - (fsByCategory['module-load'] ?? 0);

  const finishedDb = sample.metricEvents.filter((e) => e.kind === 'database.request' && e.phase === 'finished');
  const queueWaits = finishedDb.map((e) => e.workerQueueWaitMs).filter((v) => typeof v === 'number');
  const roundTrips = finishedDb.map((e) => e.roundTripDurationMs).filter((v) => typeof v === 'number');
  const rootValidates = sample.metricEvents.filter((e) => e.kind === 'database.root_validate');
  const commitListeners = sample.metricEvents.filter((e) => e.kind === 'database.commit_listeners');
  const casPrepareEvents = sample.metricEvents.filter((e) => e.kind === 'cas.prepare');
  const feedSnapshots = sample.metricEvents.filter((e) => e.kind === 'client_feed.snapshot');

  const dbQueueWaitDist = queueWaits.length > 0 ? distribution(queueWaits) : zeroDist();
  const dbRoundTripDist = roundTrips.length > 0 ? distribution(roundTrips) : zeroDist();
  const configLockWaitDist = config.lockWaitSamples.length > 0 ? distribution(config.lockWaitSamples) : zeroDist();

  const peakMem = sample.peakMem ?? captureMem();
  const throughputMetric = sample.throughput
    ? {
        unit: sample.throughput.unit,
        count: sample.throughput.count,
        perSec: sample.wallMs > 0 ? round((sample.throughput.count / sample.wallMs) * 1000) : 0
      }
    : null;

  return {
    wallMs: sample.wallMs,
    workerMeta,
    sqlite: {
      totalExecs: totalSqlExecs,
      readExecs: totalReadExecs,
      writeExecs: totalWriteExecs,
      distinctTemplates: statements.length,
      rowsReturned: totalRowsReturned,
      rowsMutated: totalRowsMutated,
      totalExecMs: round(totalSqlExecMs),
      explainDiagnosticScans: explainDiagnosticScans.slice(0, 10),
      topByExec: topSqlByExec,
      topByTime: topSqlByTime
    },
    ipc: {
      dbWorkerTotal: dbIpcTotal,
      dbWorkerByKind: dbIpc,
      dbWorkerDomains: dbIpcDomains,
      packedCasWorkerTotal: packedIpcTotal,
      packedCasWorkerByKind: packedIpc,
      runtimeMetrics: {
        workerQueueWaitMs: round(sumField(finishedDb, 'workerQueueWaitMs')),
        workerQueueWaitDist: dbQueueWaitDist,
        workerRoundTripDist: dbRoundTripDist,
        workerExecuteMs: round(sumField(finishedDb, 'workerExecuteDurationMs')),
        writeLockWaitMs: round(sumField(finishedDb, 'writeLockWaitMs')),
        writeLockHoldMs: round(sumField(finishedDb, 'writeLockHoldMs')),
        rootValidateCount: rootValidates.length,
        rootValidateMs: round(sumField(rootValidates, 'durationMs')),
        commitListenerCount: commitListeners.length,
        commitListenerMs: round(sumField(commitListeners, 'durationMs')),
        casPrepareLookupHits: sumField(casPrepareEvents, 'lookupHits'),
        casPrepareLookupMisses: sumField(casPrepareEvents, 'lookupMisses'),
        casPreparePublishes: sumField(casPrepareEvents, 'publishes'),
        casPrepareFsyncs: sumField(casPrepareEvents, 'fileFsyncs') + sumField(casPrepareEvents, 'directoryFsyncs'),
        feedSnapshotCount: feedSnapshots.length,
        feedSnapshotBytes: sumField(feedSnapshots, 'bytes')
      }
    },
    cas,
    sha256,
    handleScan,
    contextTransfer,
    config: {
      lockAcquisitions: config.lockAcquisitions,
      lockWaitMs: config.lockWaitMs,
      maxLockWaitMs: config.maxLockWaitMs,
      lockWaitDist: configLockWaitDist,
      lockHoldMs: config.lockHoldMs,
      storeReads: config.storeReads,
      storeWrites: config.storeWrites,
      jsonReads: config.jsonReads,
      indexWriteCount: config.indexWriteCount,
      indexWriteBytes: config.indexWriteBytes,
      recordWriteCount: config.recordWriteCount,
      recordWriteBytes: config.recordWriteBytes
    },
    fs: {
      totalOps: fsTotal,
      runtimeOps: fsRuntimeOps,
      writeBytes: fsWriteBytes,
      readBytes: fsReadBytes,
      byCategory: fsByCategory,
      byOp: fsByOp,
      topOps: fsOpsList.slice(0, 12)
    },
    memoryWalFs: {
      peakRssMB: round(peakMem.rss / (1024 * 1024)),
      peakHeapUsedMB: round(peakMem.heapUsed / (1024 * 1024)),
      peakExternalMB: round(peakMem.external / (1024 * 1024)),
      peakArrayBuffersMB: round(peakMem.arrayBuffers / (1024 * 1024)),
      dbBytes: sample.dbBytes ?? 0,
      walBytes: sample.walBytes ?? 0,
      fsRuntimeOps,
      fsWriteBytes,
      fsReadBytes
    },
    duplicateWork: {
      handleScanCalls: handleScan.calls,
      handleScanHits: handleScan.hits,
      handleScanMisses: handleScan.misses,
      contextPackedTransferCalls: contextTransfer.calls,
      contextPackedTransferBytes: contextTransfer.packedBytes,
      configStoreReads: config.storeReads,
      configIndexWriteCount: config.indexWriteCount,
      configIndexWriteBytes: config.indexWriteBytes,
      configLockWaitMs: config.lockWaitMs,
      authoritySnapshotReads,
      sha256Calls: sha256.calls,
      sha256Bytes: sha256.bytes
    },
    throughput: throughputMetric,
    scaleRatio: sample.scaleRatio ?? null,
    assertions: sample.assertions ?? { passed: 0, failed: 0, allPassed: true, checks: [] },
    inspectDelta: sample.inspectDelta,
    casCacheDelta: sample.casCacheDelta,
    extra: sample.extra
  };
}

// Informational EXPLAIN annotation (never used as a misleading FULL_SCAN=0 gate; excludes CTE/virtual tables)
const NON_DOMAIN_SQLITE_TABLES = new Set([
  'CONSTANT', 'SUBQUERY', 'CHAIN', 'JSON_EACH', 'JSON_TREE', 'SQLITE_MASTER', 'SQLITE_SCHEMA', 'SQLITE_TEMP_MASTER'
]);

function annotateExplainPlans(ctx, statements, runtimeDbPath, packedCasPath, cache) {
  const handles = new Map();
  const tableCounts = new Map();

  const openDb = (filePath) => {
    if (!filePath) return null;
    if (handles.has(filePath)) return handles.get(filePath);
    try {
      const db = new ctx.Database(filePath, { readonly: true, fileMustExist: true });
      db.defaultSafeIntegers(false);
      handles.set(filePath, db);
      return db;
    } catch {
      handles.set(filePath, null);
      return null;
    }
  };

  const getTableCount = (db, filePath, tableName) => {
    const key = `${filePath}|${tableName}`;
    if (tableCounts.has(key)) return tableCounts.get(key);
    try {
      const row = db.prepare(`SELECT COUNT(*) AS c FROM "${tableName.replace(/"/g, '""')}"`).get();
      const count = Number(row?.c ?? 0);
      tableCounts.set(key, count);
      return count;
    } catch {
      tableCounts.set(key, 0);
      return 0;
    }
  };

  try {
    for (const st of statements) {
      const trimmed = st.sampleSql.trim();
      if (/^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|CREATE|DROP|ALTER|VACUUM)\b/i.test(trimmed)) {
        st.planKind = 'CONTROL';
        st.plan = '';
        continue;
      }
      const targetPath = st.db === 'cas-packed' ? packedCasPath : runtimeDbPath;
      const cacheKey = `${targetPath}|${st.sql}`;
      if (cache.has(cacheKey)) {
        Object.assign(st, cache.get(cacheKey));
        continue;
      }
      const db = openDb(targetPath);
      if (!db) {
        st.planKind = 'UNAVAILABLE';
        st.plan = '';
        continue;
      }
      if (trimmed.includes('runtime_transaction_change')) {
        st.planKind = 'TEMP_TABLE';
        st.plan = 'TEMP TABLE runtime_transaction_change';
        continue;
      }
      try {
        const explainStmt = db.prepare(`EXPLAIN QUERY PLAN ${trimmed}`);
        const namedMatches = [...trimmed.matchAll(/[@:$]([a-zA-Z_][a-zA-Z0-9_]*)/g)];
        let rows;
        if (namedMatches.length > 0) {
          const bindObj = {};
          for (const m of namedMatches) bindObj[m[1]] = 1;
          rows = explainStmt.all(bindObj);
        } else {
          const stripped = trimmed.replace(/'(?:''|[^'])*'/g, "''");
          const qCount = (stripped.match(/\?/g) || []).length;
          rows = qCount > 0 ? explainStmt.all(...Array(qCount).fill(1)) : explainStmt.all();
        }
        const details = rows.map((r) => String(r.detail ?? '')).filter(Boolean);
        const planStr = details.join(' | ');
        const scanMatches = [...planStr.matchAll(/\bSCAN\s+(?:TABLE\s+)?([a-zA-Z0-9_]+)(?:\s+AS\s+[a-zA-Z0-9_]+)?(?:\s+USING\s+([A-Z\s]+))?/gi)];
        const scannedTables = [];
        for (const m of scanMatches) {
          const table = m[1];
          const usingClause = (m[2] || '').toUpperCase();
          if (NON_DOMAIN_SQLITE_TABLES.has(table.toUpperCase())) continue;
          if (!usingClause || usingClause.includes('INDEX')) {
            scannedTables.push(table);
          }
        }
        let planKind = 'INDEX_SCAN';
        let scannedTableRows = 0;
        if (scannedTables.length > 0) {
          planKind = 'TABLE_SCAN';
          for (const tbl of new Set(scannedTables)) {
            scannedTableRows += getTableCount(db, targetPath, tbl);
          }
        } else if (/\bUSE TEMP B-TREE\b/i.test(planStr)) {
          planKind = 'INDEX_WITH_TEMP_BTREE';
        } else if (!st.reader) {
          planKind = 'WRITE';
        }
        const annotated = { planKind, plan: planStr, scannedTables: [...new Set(scannedTables)], scannedTableRows };
        cache.set(cacheKey, annotated);
        Object.assign(st, annotated);
      } catch (err) {
        const msg = String(err?.message || '');
        const annotated = {
          planKind: msg.includes('no such table') ? 'TEMP_TABLE' : 'EXPLAIN_ERR',
          plan: msg.slice(0, 120),
          scannedTables: [],
          scannedTableRows: 0
        };
        cache.set(cacheKey, annotated);
        Object.assign(st, annotated);
      }
    }
  } finally {
    for (const db of handles.values()) {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
}

function summarizeScenario(name, description, analyzedSamples) {
  const walls = analyzedSamples.map((s) => s.wallMs);
  const sortedByWall = [...analyzedSamples].sort((a, b) => a.wallMs - b.wallMs);
  const rep = sortedByWall[Math.floor(sortedByWall.length / 2)];
  const totalPassed = analyzedSamples.reduce((s, a) => s + (a.assertions?.passed ?? 0), 0);
  const totalFailed = analyzedSamples.reduce((s, a) => s + (a.assertions?.failed ?? 0), 0);

  const wallDist = distribution(walls);
  const decisionMetrics = {
    latency: {
      wallMs: wallDist,
      dbQueueWaitMs: rep.ipc.runtimeMetrics.workerQueueWaitDist,
      dbRoundTripMs: rep.ipc.runtimeMetrics.workerRoundTripDist
    },
    duplicateWork: rep.duplicateWork,
    throughput: rep.throughput,
    scaleRatio: rep.scaleRatio,
    memoryWalFs: rep.memoryWalFs,
    correctness: {
      passed: totalPassed,
      failed: totalFailed,
      allPassed: totalFailed === 0,
      representativeChecks: rep.assertions?.checks ?? []
    }
  };

  return {
    name,
    description,
    sampleCount: analyzedSamples.length,
    wallMs: wallDist,
    decisionMetrics,
    representative: rep,
    allWallMs: walls
  };
}

// ===========================================================================
// Scenario 1: Idle runtime for N seconds
// ===========================================================================
async function scenarioIdle(ctx, { idleMs }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-idle-'));
  const runtimeRoot = path.join(dir, 'runtime');
  const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
  await ctx.kernel.initializeEmptyRuntimeRoot(authority);
  let app;
  let feed;
  const explainCache = new Map();
  try {
    app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx));
    await seedLongConversation(ctx, app, {
      conversationId: 'idle-main',
      turns: 5,
      sidebarCount: 10,
      includeTaskList: true,
      includeChildAgents: 3
    });
    feed = await connectAndAckFeed(app, { activeConversationId: 'idle-main' });
    await delay(400);

    const raw = await measureWindow(ctx, {
      windowId: 'idle-0',
      runtimeRoot,
      app,
      async run({ assert }) {
        const beforeFrames = feed.framesReceived;
        assert.check('initial-feed-snapshot-acked', feed.framesAcked >= 1, `acked=${feed.framesAcked}`);
        await delay(idleMs);
        const framesWhileIdle = feed.framesReceived - beforeFrames;
        return {
          extra: { idleMs, framesReceivedWhileIdle: framesWhileIdle, totalFramesAcked: feed.framesAcked },
          throughput: { unit: 'idle-sec', count: round(idleMs / 1000) }
        };
      }
    });
    const dbPath = app.database.binding.paths.databasePath;
    const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
    feed.disconnect();
    await app.close();
    app = null;
    const analyzed = mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache);
    return summarizeScenario('idle', `Idle runtime with active ACKed feed + 10 convs + 3 settled children for ${idleMs}ms`, [analyzed]);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario 2: Long conversation cold load (unique bodies + 1x vs 10x history scale ratio)
// ===========================================================================
async function scenarioLongConvLoad(ctx, { samples, turns }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-load-'));
  const runtimeRoot = path.join(dir, 'runtime');
  const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
  await ctx.kernel.initializeEmptyRuntimeRoot(authority);

  // Also measure fixed single-conversation projection at 1x (10 unrelated convs) vs 10x (100 unrelated convs)
  const scaleSmallDir = path.join(dir, 'scale-1x', 'runtime');
  const scaleLargeDir = path.join(dir, 'scale-10x', 'runtime');
  const scaleSmallAuth = new ctx.kernel.RootAuthority(() => scaleSmallDir);
  const scaleLargeAuth = new ctx.kernel.RootAuthority(() => scaleLargeDir);
  await ctx.kernel.initializeEmptyRuntimeRoot(scaleSmallAuth);
  await ctx.kernel.initializeEmptyRuntimeRoot(scaleLargeAuth);

  let s1 = await ctx.kernel.ReliableKernelApplication.open(scaleSmallAuth, createDeps(ctx, { holdRuntimeConvergence: true }));
  await seedLongConversation(ctx, s1, { conversationId: 'fixed-conv', turns: 20, sidebarCount: 10, includeTaskList: true, includeChildAgents: 0 });
  await s1.close();
  s1 = null;

  let s10 = await ctx.kernel.ReliableKernelApplication.open(scaleLargeAuth, createDeps(ctx, { holdRuntimeConvergence: true }));
  await seedLongConversation(ctx, s10, { conversationId: 'fixed-conv', turns: 20, sidebarCount: 100, includeTaskList: true, includeChildAgents: 0 });
  await s10.close();
  s10 = null;

  const measureFixedProbe = async (authObj, rootPath, tag) => {
    let probeApp;
    let probeFeed;
    const collector = new ctx.RuntimePerformanceMetricCollector(50_000);
    await globalThis.__limcodeBenchIO.startWindow(tag, { runtimeRoot: rootPath });
    const t0 = performance.now();
    let detach = () => {};
    try {
      probeApp = await ctx.kernel.ReliableKernelApplication.open(authObj, createDeps(ctx, { holdRuntimeConvergence: true }));
      detach = probeApp.database.attachPerformanceMetrics(collector);
      probeFeed = await connectAndAckFeed(probeApp, { activeConversationId: 'fixed-conv' });
      const hist = await probeApp.database.conversationHistoryProjection({ scopeKind: 'all', pageIndex: 0, limit: 20 });
      if (hist.conversations.length < 10) throw new Error(`Expected >=10 conversations in scale probe, got ${hist.conversations.length}`);
    } finally {
      const wallMs = performance.now() - t0;
      const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(tag);
      detach();
      if (probeFeed) probeFeed.disconnect();
      if (probeApp) await probeApp.close();
      let sqlExecs = 0;
      let rowsReturned = 0;
      for (const b of rawBuckets) {
        for (const st of b.sqlite) {
          sqlExecs += st.execCount;
          rowsReturned += st.rowsReturned;
        }
      }
      return { wallMs: round(wallMs), sqlExecs, rowsReturned };
    }
  };

  const probe1x = await measureFixedProbe(scaleSmallAuth, scaleSmallDir, 'scale-probe-1x');
  const probe10x = await measureFixedProbe(scaleLargeAuth, scaleLargeDir, 'scale-probe-10x');
  const scaleRatio = {
    baseHistoryConvs: 10,
    scaledHistoryConvs: 100,
    baseWallMs: probe1x.wallMs,
    scaledWallMs: probe10x.wallMs,
    wallRatio: probe1x.wallMs > 0 ? round(probe10x.wallMs / probe1x.wallMs) : 0,
    baseSqlExecs: probe1x.sqlExecs,
    scaledSqlExecs: probe10x.sqlExecs,
    sqlExecRatio: probe1x.sqlExecs > 0 ? round(probe10x.sqlExecs / probe1x.sqlExecs) : 0,
    baseRowsReturned: probe1x.rowsReturned,
    scaledRowsReturned: probe10x.rowsReturned,
    rowsReturnedRatio: probe1x.rowsReturned > 0 ? round(probe10x.rowsReturned / probe1x.rowsReturned) : 0
  };

  // Seed main long-conv with 100% unique bodies (distinctCount = turns)
  let seeder = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
  const seeded = await seedLongConversation(ctx, seeder, {
    conversationId: 'long-conv',
    turns,
    sidebarCount: 50,
    includeTaskList: true,
    includeChildAgents: 0,
    uniqueBodies: true
  });
  const dbPath = seeder.database.binding.paths.databasePath;
  const packedCasPath = path.join(seeder.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
  await seeder.close();
  seeder = null;

  const explainCache = new Map();
  const analyzedSamples = [];
  try {
    for (let i = 0; i < samples; i++) {
      let app;
      let feed;
      const collector = new ctx.RuntimePerformanceMetricCollector(200_000);
      const assert = createAssertionCollector();
      let peakMem = captureMem();
      await globalThis.__limcodeBenchIO.startWindow(`load-${i}`, { runtimeRoot });
      const t0 = performance.now();
      let detach = () => {};
      let snapshotBytes = 0;
      let pageMessages = 0;
      let historyEntries = 0;
      let bodyBytesRead = 0;
      let uniqueHydratedCount = 0;
      try {
        app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
        detach = app.database.attachPerformanceMetrics(collector);

        let snap = null;
        feed = await connectAndAckFeed(app, {
          activeConversationId: seeded.conversationId,
          onFrame(frame) { if (!snap) snap = frame; }
        });
        snapshotBytes = snap ? Buffer.byteLength(JSON.stringify(snap), 'utf8') : 0;

        const history = await app.database.conversationHistoryProjection({
          scopeKind: 'all',
          pageIndex: 0,
          limit: 50
        });
        historyEntries = history.conversations.length;

        const windowMsgs = snap?.projections?.activeConversationWindow?.messages ?? [];
        const oldestMsg = windowMsgs[0];
        const olderPage = await app.database.clientVisibleMessageHistoryPage({
          conversationId: seeded.conversationId,
          beforeMessageSeq: oldestMsg ? String(oldestMsg.message_seq) : String(seeded.messageCount),
          beforeId: oldestMsg ? String(oldestMsg.id) : `${seeded.conversationId}-mm-${turns}`,
          limit: 50
        });
        pageMessages = olderPage.records?.Message?.length ?? 0;

        const contentIds = [...new Set(windowMsgs.slice(-40).map((m) => m.content_object_id).filter(Boolean))];
        uniqueHydratedCount = contentIds.length;
        if (contentIds.length > 0) {
          const metaRows = (await app.database.snapshot(
            contentIds.map((id) => ctx.repo('ContentObject').get(id))
          )).snapshot.filter(Boolean);
          const bufs = await app.contentStore.readMany(metaRows);
          bodyBytesRead = bufs.reduce((s, b) => s + b.byteLength, 0);
        }

        peakMem = maxMem(peakMem, captureMem());
        assert.check('unique-bodies-seeded', seeded.distinctBodyPairs === turns, `distinct=${seeded.distinctBodyPairs}, turns=${turns}`);
        assert.check('initial-snapshot-received-and-acked', snapshotBytes > 0 && feed.framesAcked >= 1, `bytes=${snapshotBytes}, acked=${feed.framesAcked}`);
        assert.check('sidebar-page-populated', historyEntries === 50, `historyEntries=${historyEntries}`);
        assert.check('older-page-populated', pageMessages > 0, `pageMessages=${pageMessages}`);
        assert.check('hydrated-bodies-unique-and-nonempty', uniqueHydratedCount >= 40 && bodyBytesRead > 0, `unique=${uniqueHydratedCount}, bytes=${bodyBytesRead}`);
      } finally {
        const wallMs = performance.now() - t0;
        const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(`load-${i}`);
        const afterInspect = app ? await app.database.inspect().catch(() => null) : null;
        const afterCasCache = app ? app.contentStore.inspectReadCache() : null;
        const dbBytes = await fileSizeOrZero(dbPath);
        const walBytes = await fileSizeOrZero(`${dbPath}-wal`);
        detach();
        if (feed) feed.disconnect();
        if (app) await app.close();

        const analyzed = mergeAndAnalyzeSample(ctx, {
          wallMs: round(wallMs),
          rawBuckets,
          metricEvents: collector.snapshot().events,
          inspectDelta: computeInspectDelta(null, afterInspect),
          casCacheDelta: computeCasCacheDelta(null, afterCasCache),
          dbPath,
          packedCasPath,
          dbBytes,
          walBytes,
          peakMem,
          assertions: assert.summary(),
          throughput: { unit: 'messages-projected', count: pageMessages + uniqueHydratedCount },
          scaleRatio,
          extra: {
            turns,
            distinctBodyPairs: seeded.distinctBodyPairs,
            snapshotBytes,
            historyEntries,
            olderPageMessages: pageMessages,
            uniqueHydratedCount,
            hydratedBodyBytes: bodyBytesRead,
            scaleRatio
          }
        }, explainCache);
        analyzedSamples.push(analyzed);
      }
    }
    return summarizeScenario(
      'long-conv-load',
      `Cold open + ACKed feed + sidebar 50 + backward page + 40 unique-body hydrate (${turns} unique turns) + 1x/10x scale probe`,
      analyzedSamples
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario 3: Active Turn streaming (normal ACK + slow ACK + hidden-tab suspend/resume)
// ===========================================================================
async function scenarioActiveStreaming(ctx, { samples, deltas }) {
  const explainCache = new Map();
  const analyzedSamples = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-stream-${i}-`));
    const runtimeRoot = path.join(dir, 'runtime');
    const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(authority);

    const expectedFinalMarker = `BENCH_FINAL_MARKER_${i}`;
    const makeProvider = () => ({
      providerId: 'bench-provider',
      async sendFullRequest(request, controls) {
        const roundNum = Number(request.recipe?.round ?? 1);
        let seq = 0;
        if (roundNum === 1) {
          const firstHalf = Math.floor(deltas / 2);
          for (let d = 1; d <= firstHalf; d++) {
            await controls.onEvent({
              kind: 'output_delta',
              streamSeq: String(++seq),
              content: d % 3 === 0
                ? { type: 'thought_delta', text: `thinking step ${d} ${'t'.repeat(96)}\n` }
                : { type: 'text_delta', text: `streaming chunk ${d} ${'a'.repeat(96)} ` }
            });
          }
          await controls.onEvent({
            kind: 'completed',
            streamSeq: String(++seq),
            content: {
              role: 'model',
              parts: [
                { thought: true, text: 'Planning 5 tool calls for benchmark.' },
                { text: 'Running tools now.' },
                { id: `call-r1-${i}-${seq}`, functionCall: { name: 'bench_read', args: { file: 'a.ts', scheduling: 'parallel' } } },
                { id: `call-r2-${i}-${seq}`, functionCall: { name: 'bench_read', args: { file: 'b.ts', scheduling: 'parallel' } } },
                { id: `call-r3-${i}-${seq}`, functionCall: { name: 'bench_read', args: { file: 'c.ts', scheduling: 'parallel' } } },
                { id: `call-w1-${i}-${seq}`, functionCall: { name: 'bench_write', args: { note: 'step1' } } },
                { id: `call-w2-${i}-${seq}`, functionCall: { name: 'bench_write', args: { note: 'step2' } } }
              ]
            },
            usage: { input_tokens: 1500, output_tokens: 400, total_tokens: 1900 }
          });
          return;
        }
        const secondHalf = deltas - Math.floor(deltas / 2);
        let finalText = '';
        for (let d = 1; d <= secondHalf; d++) {
          const chunk = `final chunk ${d} ${'b'.repeat(96)} `;
          finalText += chunk;
          await controls.onEvent({
            kind: 'output_delta',
            streamSeq: String(++seq),
            content: { type: 'text_delta', text: chunk }
          });
        }
        finalText += expectedFinalMarker;
        await controls.onEvent({
          kind: 'completed',
          streamSeq: String(++seq),
          content: { role: 'model', parts: [{ text: finalText }] },
          usage: { input_tokens: 2200, output_tokens: 600, total_tokens: 2800 }
        });
      }
    });

    let app;
    try {
      app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { provider: makeProvider(), holdRuntimeConvergence: true }));
      const convNormal = `stream-normal-${i}`;
      const convSlow = `stream-slow-${i}`;
      const convHidden = `stream-hidden-${i}`;
      const now = new Date().toISOString();
      const seedSteps = [];
      for (const cid of [convNormal, convSlow, convHidden]) {
        seedSteps.push(
          ctx.repo('Conversation').insert({ id: cid, title: `Stream ${cid}`, status: 'active', created_at: now, updated_at: now }),
          ctx.emptyConversationContextHandleStateStep(cid, now),
          ctx.repo('AgentConversationLink').insert({ id: `${cid}-agent`, conversation_id: cid, agent_id: 'agent-main', role: 'default', created_at: now, updated_at: now })
        );
      }
      await app.database.transaction(seedSteps);

      // Mode A: Normal ACK (2 feed subscribers, initial snapshot properly ACKed)
      let normalDeliveredFrames = 0;
      let normalLastCommitSeq = 0n;
      const feed1 = await connectAndAckFeed(app, {
        activeConversationId: convNormal,
        onFrame(frame) {
          normalDeliveredFrames += 1;
          const rawSeq = frame.snapshotCommitSeq ?? frame.commitSeq;
          if (rawSeq !== undefined) normalLastCommitSeq = BigInt(rawSeq);
        }
      });
      const feed2 = await connectAndAckFeed(app, {
        activeConversationId: null,
        onFrame() { normalDeliveredFrames += 1; }
      });

      // Mode B: Slow ACK subscriber (15ms simulated webview delay)
      let slowDeliveredFrames = 0;
      let slowSnapshots = 0;
      const slowFeed = await connectAndAckFeed(app, {
        activeConversationId: convSlow,
        ackDelayMs: 15,
        onFrame(frame) {
          slowDeliveredFrames += 1;
          if (frame.type === 'reliable-kernel.snapshot') slowSnapshots += 1;
        }
      });

      // Mode C: Hidden-tab suspend/resume via real ReliableKernelWebviewFeedBridge
      // Handles BOTH full-snapshot resume AND incremental delta (reliable-kernel.changes) resume.
      const hiddenMessages = [];
      let hiddenFeedFramesWhileHidden = 0;
      let hiddenResuming = false;
      let hiddenResumeMode = null;
      let hiddenResumeFrames = 0;
      let hiddenCommitSeq = 0n;
      const hiddenContentIds = new Set();
      let hiddenTabVisible = true;
      let hiddenClientId = null;
      const mockWebview = {
        async postMessage(msg) {
          hiddenMessages.push(msg);
          if (msg && (msg.type === 'reliable-kernel.snapshot' || msg.type === 'reliable-kernel.changes')) {
            if (!hiddenTabVisible) {
              hiddenFeedFramesWhileHidden += 1;
            } else {
              if (hiddenResuming) {
                hiddenResumeFrames += 1;
                if (msg.type === 'reliable-kernel.snapshot') hiddenResumeMode = 'snapshot';
                else if (!hiddenResumeMode) hiddenResumeMode = 'delta';
              }
              const rawCommitSeq = msg.snapshotCommitSeq ?? msg.commitSeq;
              if (rawCommitSeq !== undefined) {
                const seqVal = BigInt(rawCommitSeq);
                if (seqVal > hiddenCommitSeq) hiddenCommitSeq = seqVal;
              }
              if (msg.type === 'reliable-kernel.snapshot') {
                hiddenContentIds.clear();
                for (const m of msg.projections?.activeConversationWindow?.messages ?? []) {
                  if (m?.content_object_id) hiddenContentIds.add(String(m.content_object_id));
                }
                for (const r of msg.records?.MessageRevision ?? []) {
                  if (r?.content_object_id) hiddenContentIds.add(String(r.content_object_id));
                }
              } else if (msg.type === 'reliable-kernel.changes') {
                for (const ch of msg.changes ?? []) {
                  if ((ch?.type === 'Message' || ch?.type === 'MessageRevision') && ch.operation === 'upsert' && ch.record?.content_object_id) {
                    hiddenContentIds.add(String(ch.record.content_object_id));
                  }
                }
              }
            }
            if (hiddenClientId && msg.messageSeq && msg.sessionId && msg.hostBootId) {
              await app.webviewFeed.handleControl(hiddenClientId, {
                type: 'reliable-kernel.ack',
                sessionId: msg.sessionId,
                hostBootId: msg.hostBootId,
                messageSeq: msg.messageSeq
              });
            }
          }
          return true;
        }
      };
      hiddenClientId = app.webviewFeed.attach(mockWebview, { kind: 'mainPanel', conversationId: convHidden });
      app.webviewFeed.reconnect(hiddenClientId, convHidden);
      await delay(50);

      const raw = await measureWindow(ctx, {
        windowId: `stream-${i}`,
        runtimeRoot,
        app,
        async run({ assert }) {
          // 1. Normal ACK turn
          const normalBefore = normalDeliveredFrames;
          const tNormal0 = performance.now();
          const outNormal = await app.agentLoop.runInput({
            source: { kind: 'command', key: `stream-normal-input-${i}` },
            conversationId: convNormal,
            leaseOwnerId: `stream-owner-normal-${i}`,
            hostBootId: app.database.hostBootId,
            leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            content: 'Execute normal-ACK streaming turn.'
          });
          const normalMs = round(performance.now() - tNormal0);
          await feed1.drainAcks();
          await feed2.drainAcks();
          const normalConsumed = normalDeliveredFrames - normalBefore;

          // Verify final model message persisted with expected marker
          const normalSnap = await app.database.clientProjectionSnapshot(convNormal);
          const normalMsgs = normalSnap.snapshot.activeConversationWindow?.messages ?? [];
          const normalLastMsg = normalMsgs[normalMsgs.length - 1];
          const normalBodyRow = normalLastMsg ? (await app.database.snapshot([ctx.repo('ContentObject').get(normalLastMsg.content_object_id)])).snapshot[0] : null;
          const normalBodyText = normalBodyRow ? (await app.contentStore.read(normalBodyRow)).toString('utf8') : '';

          assert.check('normal-turn-completed', outNormal.terminalStatus === 'completed', `status=${outNormal.terminalStatus}`);
          assert.check('normal-feed-frames-consumed', normalConsumed > 0 && feed1.framesAcked > 1, `consumed=${normalConsumed}, acked1=${feed1.framesAcked}`);
          assert.check('normal-expected-content-delivered', normalBodyText.includes(expectedFinalMarker), `markerFound=${normalBodyText.includes(expectedFinalMarker)}`);

          // 2. Slow ACK turn (15ms simulated webview ACK delay)
          const slowBefore = slowDeliveredFrames;
          const tSlow0 = performance.now();
          const outSlow = await app.agentLoop.runInput({
            source: { kind: 'command', key: `stream-slow-input-${i}` },
            conversationId: convSlow,
            leaseOwnerId: `stream-owner-slow-${i}`,
            hostBootId: app.database.hostBootId,
            leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            content: 'Execute slow-ACK streaming turn.'
          });
          const slowMs = round(performance.now() - tSlow0);
          await slowFeed.drainAcks();
          await delay(40);
          await slowFeed.drainAcks();
          const slowConsumed = slowDeliveredFrames - slowBefore;

          assert.check('slow-turn-completed', outSlow.terminalStatus === 'completed', `status=${outSlow.terminalStatus}`);
          assert.check('slow-feed-frames-consumed', slowConsumed > 0 && slowFeed.framesAcked > 1, `consumed=${slowConsumed}, acked=${slowFeed.framesAcked}`);

          // 3. Hidden-tab suspend/resume turn
          hiddenTabVisible = false;
          hiddenResuming = false;
          hiddenResumeMode = null;
          hiddenResumeFrames = 0;
          app.webviewFeed.setVisible(hiddenClientId, false);
          hiddenFeedFramesWhileHidden = 0;

          const tHidden0 = performance.now();
          const outHidden = await app.agentLoop.runInput({
            source: { kind: 'command', key: `stream-hidden-input-${i}` },
            conversationId: convHidden,
            leaseOwnerId: `stream-owner-hidden-${i}`,
            hostBootId: app.database.hostBootId,
            leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            content: 'Execute hidden-tab streaming turn.'
          });

          // Read exact committed target commitSeq & final message content_object_id before resuming
          const hiddenExpectedSnap = await app.database.clientProjectionSnapshot(convHidden);
          const hiddenTargetCommitSeq = BigInt(hiddenExpectedSnap.snapshotCommitSeq);
          const hiddenExpectedMsgs = hiddenExpectedSnap.snapshot.activeConversationWindow?.messages ?? [];
          const hiddenExpectedFinalContentId = hiddenExpectedMsgs[hiddenExpectedMsgs.length - 1]?.content_object_id
            ? String(hiddenExpectedMsgs[hiddenExpectedMsgs.length - 1].content_object_id)
            : null;

          // Resume tab visibility and measure recovery (delta or snapshot) until caught up
          const tResume0 = performance.now();
          hiddenTabVisible = true;
          hiddenResuming = true;
          app.webviewFeed.setVisible(hiddenClientId, true);
          const resumeDeadline = Date.now() + 3000;
          while (
            (hiddenCommitSeq < hiddenTargetCommitSeq
              || (hiddenExpectedFinalContentId && !hiddenContentIds.has(hiddenExpectedFinalContentId)))
            && Date.now() < resumeDeadline
          ) {
            await delay(5);
          }
          const hiddenResumeMs = round(performance.now() - tResume0);
          const hiddenTotalMs = round(performance.now() - tHidden0);

          const resumedBodyRow = hiddenExpectedFinalContentId && hiddenContentIds.has(hiddenExpectedFinalContentId)
            ? (await app.database.snapshot([ctx.repo('ContentObject').get(hiddenExpectedFinalContentId)])).snapshot[0]
            : null;
          const resumedBodyText = resumedBodyRow ? (await app.contentStore.read(resumedBodyRow)).toString('utf8') : '';

          assert.check('hidden-turn-completed', outHidden.terminalStatus === 'completed', `status=${outHidden.terminalStatus}`);
          assert.check('hidden-tab-zero-frames-while-hidden', hiddenFeedFramesWhileHidden === 0, `framesWhileHidden=${hiddenFeedFramesWhileHidden}`);
          assert.check(
            'hidden-tab-resume-delivered',
            Boolean(hiddenResumeMode)
              && hiddenCommitSeq >= hiddenTargetCommitSeq
              && resumedBodyText.includes(expectedFinalMarker),
            `resumeMode=${hiddenResumeMode}, commitSeq=${hiddenCommitSeq}/${hiddenTargetCommitSeq}, deliveredIds=${hiddenContentIds.size}, markerFound=${resumedBodyText.includes(expectedFinalMarker)}`
          );

          return {
            extra: {
              deltasPerTurn: deltas,
              toolCallsPerTurn: 5,
              normalAck: { ms: normalMs, feedFramesConsumed: normalConsumed, feed1Acked: feed1.framesAcked, feed2Acked: feed2.framesAcked, lastCommitSeq: normalLastCommitSeq.toString() },
              slowAck: { ms: slowMs, ackDelayMs: 15, feedFramesConsumed: slowConsumed, feedAcked: slowFeed.framesAcked, snapshots: slowSnapshots },
              hiddenTab: {
                totalMs: hiddenTotalMs,
                resumeMs: hiddenResumeMs,
                resumeMode: hiddenResumeMode,
                resumeFrames: hiddenResumeFrames,
                framesWhileHidden: hiddenFeedFramesWhileHidden,
                deliveredContentIds: hiddenContentIds.size
              }
            },
            throughput: { unit: 'stream-deltas', count: deltas * 3 }
          };
        }
      });

      const dbPath = app.database.binding.paths.databasePath;
      const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
      feed1.disconnect();
      feed2.disconnect();
      slowFeed.disconnect();
      app.webviewFeed.detach(hiddenClientId);
      await app.close();
      app = null;

      analyzedSamples.push(mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache));
    } finally {
      if (app) await app.close().catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return summarizeScenario(
    'active-streaming',
    `Active Turn (${deltas} deltas + 5 tools) across normal-ACK, slow-ACK (15ms), and hidden-tab suspend/resume`,
    analyzedSamples
  );
}

// ===========================================================================
// Scenario 4: Multi-turn context assembly + packed.set transfer bytes + 2,049-seg handle-cache cliff
// ===========================================================================
async function scenarioContextAssembly(ctx, { samples, turns }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-ctx-'));
  const runtimeRoot = path.join(dir, 'runtime');
  const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
  await ctx.kernel.initializeEmptyRuntimeRoot(authority);

  let roundCounter = 0;
  const provider = {
    providerId: 'bench-provider',
    async sendFullRequest(_request, controls) {
      roundCounter += 1;
      await controls.onEvent({
        kind: 'completed',
        streamSeq: '1',
        content: { role: 'model', parts: [{ text: `Round ${roundCounter} reply: ${pseudoText(roundCounter, 256)}` }] },
        usage: { input_tokens: 40_000 + roundCounter * 200, output_tokens: 120, total_tokens: 40_120 + roundCounter * 200 }
      });
    }
  };

  let app;
  const explainCache = new Map();
  const analyzedSamples = [];
  try {
    app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { provider, holdRuntimeConvergence: true }));
    const seeded = await seedLongConversation(ctx, app, {
      conversationId: 'ctx-conv',
      turns,
      sidebarCount: 0,
      includeTaskList: true,
      includeChildAgents: 0,
      uniqueBodies: true
    });
    const estimator = new ctx.ReliableContextTokenEstimator(app.database, app.contentStore);

    // Pre-build 2,049 distinct synthetic segments for the handle-cache sequential scan cliff probe
    const cliffSegments = Array.from({ length: 2049 }, (_, idx) => ({
      segmentId: `cliff-seg-${idx + 1}`,
      contentObjectId: `cliff-obj-${idx + 1}`,
      content: JSON.stringify({
        role: idx % 2 === 0 ? 'user' : 'model',
        parts: [{ text: `Segment ${idx + 1}: checking file /workspace/src/mod_${idx}.ts and ref P${(idx % 50) + 1} with payload ${pseudoText(50_000 + idx, 160)}` }]
      })
    }));

    const measureSequentialHandleScan = (count) => {
      const scope = {};
      const slice = cliffSegments.slice(0, count);
      const tP1 = performance.now();
      let firstRefs;
      if (typeof ctx.scanContextSegmentModelHandlesBatch === 'function') {
        firstRefs = ctx.scanContextSegmentModelHandlesBatch(scope, slice);
      } else {
        firstRefs = new Array(count);
        for (let k = 0; k < count; k++) {
          const s = slice[k];
          firstRefs[k] = ctx.scanContextSegmentModelHandles(scope, s.segmentId, s.contentObjectId, s.content);
        }
      }
      const pass1Ms = round(performance.now() - tP1);

      const tP2 = performance.now();
      let secondRefs;
      if (typeof ctx.scanContextSegmentModelHandlesBatch === 'function') {
        secondRefs = ctx.scanContextSegmentModelHandlesBatch(scope, slice);
      } else {
        secondRefs = new Array(count);
        for (let k = 0; k < count; k++) {
          const s = slice[k];
          secondRefs[k] = ctx.scanContextSegmentModelHandles(scope, s.segmentId, s.contentObjectId, s.content);
        }
      }
      let pass2Hits = 0;
      let pass2Misses = 0;
      for (let k = 0; k < count; k++) {
        if (secondRefs[k] === firstRefs[k]) pass2Hits += 1;
        else pass2Misses += 1;
      }
      const pass2Ms = round(performance.now() - tP2);
      return {
        segments: count,
        mode: typeof ctx.scanContextSegmentModelHandlesBatch === 'function' ? 'batch' : 'sequential',
        pass1Ms,
        pass2Ms,
        pass2Hits,
        pass2Misses,
        pass2HitRatePct: round((pass2Hits / count) * 100)
      };
    };

    for (let i = 0; i < samples; i++) {
      const raw = await measureWindow(ctx, {
        windowId: `ctx-${i}`,
        runtimeRoot,
        app,
        async run({ assert }) {
          const rounds = 5;
          let lastTurnId;
          for (let r = 1; r <= rounds; r++) {
            const outcome = await app.agentLoop.runInput({
              source: { kind: 'command', key: `ctx-s${i}-r${r}` },
              conversationId: seeded.conversationId,
              leaseOwnerId: `ctx-owner-${i}`,
              hostBootId: app.database.hostBootId,
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              content: `Follow-up question sample ${i} round ${r}: verify context reuse and packed transfer.`
            });
            assert.check(`turn-${r}-completed`, outcome.terminalStatus === 'completed', `status=${outcome.terminalStatus}`);
            lastTurnId = outcome.turnId;
          }
          const headRootId = await app.context.currentHeadRootId(seeded.conversationId);
          const materialized = await app.database.materializeContext(headRootId);
          const anchor = await estimator.findObservedPrefix(
            seeded.conversationId,
            materialized.snapshot.records.map((rec) => ({ segmentId: rec.segment.id }))
          );
          const nextSeq = await app.agentLoop.resumeRequestSequence(lastTurnId);

          // Catch the 2048 -> 2049 handle-cache LRU sequential scan cliff directly
          const scan2048 = measureSequentialHandleScan(2048);
          const scan2049 = measureSequentialHandleScan(2049);

          assert.check('unique-bodies-seeded', seeded.distinctBodyPairs === turns, `distinct=${seeded.distinctBodyPairs}`);
          assert.check('handle-scan-2048-full-hit', scan2048.pass2Hits === 2048, `hits=${scan2048.pass2Hits}`);
          assert.check('handle-scan-2049-completed', scan2049.pass2Hits + scan2049.pass2Misses === 2049, `sum=${scan2049.pass2Hits + scan2049.pass2Misses}`);

          return {
            extra: {
              baseTurns: turns,
              distinctBodyPairs: seeded.distinctBodyPairs,
              roundsRun: rounds,
              segmentsInHead: materialized.snapshot.records.length,
              anchorFound: Boolean(anchor),
              nextSeq: nextSeq.toString(),
              handleCacheCliff: {
                scan2048,
                scan2049
              }
            },
            throughput: { unit: 'turns', count: rounds }
          };
        }
      });

      const dbPath = app.database.binding.paths.databasePath;
      const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
      analyzedSamples.push(mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache));
    }
    await app.close();
    app = null;

    return summarizeScenario(
      'context-assembly',
      `5 unique-body turns (${turns} turns) + packed.set transfer bytes + 2048/2049 handle-cache sequential scan`,
      analyzedSamples
    );
  } finally {
    if (app) await app.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario 5: Real childAgentCoordinator spawn + modelProfiles.initializeConversation (1 & 6 concurrent)
// ===========================================================================
async function scenarioSubagentDelivery(ctx, { samples }) {
  const shim = installVscodeShim();
  const explainCache = new Map();
  const analyzedSamples = [];

  try {
    const { createVscodeStoragePaths } = require(path.join(compiledRoot, 'backend/capabilities/vscodeStorage/paths.js'));
    const { VscodeConfigurationAuthority } = require(path.join(compiledRoot, 'backend/reliableKernel/vscodeConfigurationAuthority.js'));
    const { createDefaultLlmProviderConfig } = require(path.join(compiledRoot, 'backend/capabilities/vscodeStorage/llmProviderConfigs.js'));
    const { saveRecordStore } = require(path.join(compiledRoot, 'backend/capabilities/vscodeStorage/recordStore.js'));

    for (let i = 0; i < samples; i++) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-subagent-${i}-`));
      const runtimeRoot = path.join(dir, 'runtime');
      const configRoot = path.join(dir, 'config-root');
      await fs.mkdir(configRoot, { recursive: true });
      const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
      await ctx.kernel.initializeEmptyRuntimeRoot(authority);

      // Seed realistic VscodeConfigurationAuthority (with 100 existing conversation model profiles
      // so index.json write amplification and lock contention are realistically measured!)
      const storagePaths = createVscodeStoragePaths(shim.BenchUri.file(configRoot));
      const configAuthority = new VscodeConfigurationAuthority(() => storagePaths, undefined, []);
      const saveGlobal = async (section, settings) => {
        const current = await configAuthority.loadGlobalSettings(section);
        return configAuthority.saveGlobalSettings(section, settings, current.revision);
      };
      await saveGlobal('llmProviderConfigs', {
        configs: [{
          ...createDefaultLlmProviderConfig({ name: 'bench-provider' }),
          id: 'bench-provider',
          provider: 'openai-compatible',
          model: 'bench-model',
          models: [{ id: 'bench-model', name: 'bench-model' }],
          modelConfigs: [],
          generationConfig: { thinkingConfig: { thinkingLevel: 'low' } }
        }]
      });
      await saveGlobal('llm', { activeProviderConfigId: 'bench-provider' });

      const preProfiles = [];
      const preLinks = [];
      const nowMs = Date.now();
      for (let c = 1; c <= 100; c++) {
        const cid = `pre-conv-${String(c).padStart(3, '0')}`;
        const pid = `model-profile:conversation:${cid}`;
        preProfiles.push({
          id: pid,
          name: `Model Profile (conversation:${cid})`,
          providerConfigId: 'bench-provider',
          provider: 'openai-compatible',
          model: 'bench-model',
          createdAt: nowMs,
          updatedAt: nowMs
        });
        preLinks.push({
          id: `model-profile-link:conversation:${cid}`,
          scopeKind: 'conversation',
          scopeId: cid,
          modelProfileId: pid,
          role: 'active',
          createdAt: nowMs,
          updatedAt: nowMs
        });
      }
      await saveRecordStore(storagePaths.modelProfilesRootUri, storagePaths.modelProfilesIndexUri, preProfiles, 'modelProfile', (r) => r.name, { pruneMissing: true });
      await saveRecordStore(storagePaths.modelProfileScopeLinksRootUri, storagePaths.modelProfileScopeLinksIndexUri, preLinks, 'link', (r) => r.id, { pruneMissing: true });

      // Track first model dispatch timestamps per child conversation!
      const childDispatchTimestamps = new Map();
      let activeSpawnPhase = 'idle';
      let parent1SpawnStartMs = 0;
      let parent6SpawnStartMs = 0;

      const provider = {
        providerId: 'bench-provider',
        async sendFullRequest(request, controls) {
          const convId = request.conversationId;
          const roundNum = Number(request.recipe?.round ?? 1);
          if (convId === `subagent-parent-1-${i}` && roundNum === 1) {
            parent1SpawnStartMs = performance.now();
            await controls.onEvent({
              kind: 'completed',
              streamSeq: '1',
              content: {
                role: 'model',
                parts: [
                  { text: 'Spawning 1 background worker.' },
                  {
                    id: `spawn-single-${i}`,
                    functionCall: {
                      name: 'run_agent',
                      args: {
                        operation: 'spawn',
                        taskName: 'single-worker-1',
                        prompt: 'Complete single worker task.',
                        waitMs: 0,
                        scheduling: 'parallel'
                      }
                    }
                  }
                ]
              },
              usage: { input_tokens: 300, output_tokens: 80, total_tokens: 380 }
            });
            return;
          }
          if (convId === `subagent-parent-6-${i}` && roundNum === 1) {
            parent6SpawnStartMs = performance.now();
            const calls = Array.from({ length: 6 }, (_, idx) => ({
              id: `spawn-conc6-${i}-${idx + 1}`,
              functionCall: {
                name: 'run_agent',
                args: {
                  operation: 'spawn',
                  taskName: `conc-worker-${idx + 1}`,
                  prompt: `Complete concurrent shard ${idx + 1}.`,
                  waitMs: 0,
                  scheduling: 'parallel'
                }
              }
            }));
            await controls.onEvent({
              kind: 'completed',
              streamSeq: '1',
              content: {
                role: 'model',
                parts: [{ text: 'Spawning 6 concurrent background workers.' }, ...calls]
              },
              usage: { input_tokens: 500, output_tokens: 180, total_tokens: 680 }
            });
            return;
          }
          // Record first model dispatch latency for child conversations
          if (!convId.startsWith('subagent-parent-') && !childDispatchTimestamps.has(convId)) {
            const origin = activeSpawnPhase === 'single' ? parent1SpawnStartMs : parent6SpawnStartMs;
            childDispatchTimestamps.set(convId, {
              phase: activeSpawnPhase,
              timeToFirstDispatchMs: round(performance.now() - origin)
            });
          }
          await controls.onEvent({
            kind: 'completed',
            streamSeq: '1',
            content: { role: 'model', parts: [{ text: `Completed work for ${convId}` }] },
            usage: { input_tokens: 200, output_tokens: 40, total_tokens: 240 }
          });
        }
      };

      let app;
      let coordinator;
      let feed;
      try {
        app = await ctx.kernel.ReliableKernelApplication.open(
          authority,
          createDeps(ctx, {
            provider,
            holdRuntimeConvergence: true,
            dispatchSpecial: async (_def, input, frozenAuthority, signal, admission) => {
              return coordinator?.dispatch(input, signal, frozenAuthority, admission);
            },
            cancelTurnWaits: async (input) => { await coordinator?.cancelParentWaits(input); },
            quiesce: async (reason) => { await coordinator?.quiesce(reason); }
          })
        );

        coordinator = new ctx.ReliableChildAgentCoordinator({
          database: app.database,
          ...app.runtime,
          turns: app.turns,
          modelProvider: app.modelProvider,
          agentLoop: app.agentLoop,
          agents: { async resolve() { return { agentId: 'agent-main', agentType: 'worker' }; } },
          modelProfiles: ctx.childConversationModelProfiles(configAuthority.mutations),
          deliveryWakeups: app.processDeliveries,
          ownedProcessCleanup: app.childOwnedProcessCleanup,
          deadHostEffects: app.phaseDRecovery
        });

        const convSingle = `subagent-parent-1-${i}`;
        const convConc6 = `subagent-parent-6-${i}`;
        const now = new Date().toISOString();
        await app.database.transaction([
          ctx.repo('Conversation').insert({ id: convSingle, title: 'Subagent 1x parent', status: 'active', created_at: now, updated_at: now }),
          ctx.emptyConversationContextHandleStateStep(convSingle, now),
          ctx.repo('AgentConversationLink').insert({ id: `${convSingle}-agent`, conversation_id: convSingle, agent_id: 'agent-main', role: 'default', created_at: now, updated_at: now }),
          ctx.repo('Conversation').insert({ id: convConc6, title: 'Subagent 6x parent', status: 'active', created_at: now, updated_at: now }),
          ctx.emptyConversationContextHandleStateStep(convConc6, now),
          ctx.repo('AgentConversationLink').insert({ id: `${convConc6}-agent`, conversation_id: convConc6, agent_id: 'agent-main', role: 'default', created_at: now, updated_at: now })
        ]);

        feed = await connectAndAckFeed(app, { activeConversationId: convConc6 });

        const raw = await measureWindow(ctx, {
          windowId: `subagent-${i}`,
          runtimeRoot,
          workspaceRoot: configRoot,
          app,
          async run({ assert }) {
            // Phase 1: 1 real spawn through ReliableChildAgentCoordinator + VscodeConfigurationAuthority
            activeSpawnPhase = 'single';
            const t1Start = performance.now();
            const out1 = await app.agentLoop.runInput({
              source: { kind: 'command', key: `sub-1-input-${i}` },
              conversationId: convSingle,
              leaseOwnerId: `sub-1-owner-${i}`,
              hostBootId: app.database.hostBootId,
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              content: 'Spawn 1 child agent.'
            });
            await coordinator.waitForIdle();
            const singleWallMs = round(performance.now() - t1Start);

            // Phase 2: 6 concurrent real spawns through ReliableChildAgentCoordinator + VscodeConfigurationAuthority
            activeSpawnPhase = 'concurrent6';
            const t6Start = performance.now();
            const out6 = await app.agentLoop.runInput({
              source: { kind: 'command', key: `sub-6-input-${i}` },
              conversationId: convConc6,
              leaseOwnerId: `sub-6-owner-${i}`,
              hostBootId: app.database.hostBootId,
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              content: 'Spawn 6 concurrent child agents.'
            });
            await coordinator.waitForIdle();
            const conc6WallMs = round(performance.now() - t6Start);

            // Phase 3: Read parent status card + perform 10 task list updates on an active turn
            const statusCard = await app.agentLoop.readRuntimeStatusCard(out6.turnId);
            const taskTurn = await app.turns.input({
              source: { kind: 'command', key: `sub-task-turn-${i}` },
              conversationId: convConc6,
              leaseOwnerId: `sub-task-owner-${i}`,
              hostBootId: app.database.hostBootId,
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              content: 'Record 10 task list progress updates.'
            });
            for (let t = 1; t <= 10; t++) {
              const tcId = `sub-task-${i}-${t}`;
              const mode = t === 1 || t === 6 ? 'rewrite' : 'update';
              const op = {
                mode,
                items: Array.from({ length: 6 }, (_, idx) => ({
                  title: `Shard ${idx + 1}`,
                  status: idx < t ? 'completed' : idx === t ? 'in_progress' : 'pending'
                }))
              };
              await app.runtime.effects.createToolCall({
                source: { kind: 'internal', key: `task-create:${tcId}` },
                toolCallId: tcId,
                turnId: taskTurn.turnId,
                toolName: 'update_task_list',
                arguments: op
              });
              await app.runtime.effects.settleWithoutEffect({
                source: { kind: 'internal', key: `task-settle:${tcId}` },
                toolCallId: tcId,
                status: 'succeeded',
                detail: { kind: 'task-list', operation: op }
              });
            }
            await app.turns.terminal({
              source: { kind: 'internal', key: `sub-task-turn-done-${i}` },
              turnId: taskTurn.turnId,
              terminalStatus: 'completed',
              reason: 'completed'
            });
            const finalSnap = await app.database.clientProjectionSnapshot(convConc6);

            const singleDispatches = [...childDispatchTimestamps.values()].filter((v) => v.phase === 'single').map((v) => v.timeToFirstDispatchMs);
            const conc6Dispatches = [...childDispatchTimestamps.values()].filter((v) => v.phase === 'concurrent6').map((v) => v.timeToFirstDispatchMs);

            assert.check('single-parent-completed', out1.terminalStatus === 'completed', `status=${out1.terminalStatus}`);
            assert.check('conc6-parent-completed', out6.terminalStatus === 'completed', `status=${out6.terminalStatus}`);
            assert.check('single-child-dispatched-to-model', singleDispatches.length === 1, `dispatches=${singleDispatches.length}`);
            assert.check('conc6-children-dispatched-to-model', conc6Dispatches.length === 6, `dispatches=${conc6Dispatches.length}`);
            assert.check('status-card-tracks-6-children', statusCard.statusCard.totalChildCount === 6, `count=${statusCard.statusCard.totalChildCount}`);

            return {
              extra: {
                singleSpawn: {
                  wallMs: singleWallMs,
                  dispatchedChildren: singleDispatches.length,
                  timeToFirstModelDispatchMs: singleDispatches.length > 0 ? distribution(singleDispatches) : zeroDist()
                },
                concurrent6Spawns: {
                  wallMs: conc6WallMs,
                  dispatchedChildren: conc6Dispatches.length,
                  timeToFirstModelDispatchMs: conc6Dispatches.length > 0 ? distribution(conc6Dispatches) : zeroDist()
                },
                statusCardChildren: statusCard.statusCard.totalChildCount,
                taskUpdates: 10,
                currentTaskCount: finalSnap.snapshot.activeConversationWindow?.currentTaskList?.items?.length ?? 0
              },
              throughput: { unit: 'child-spawns', count: singleDispatches.length + conc6Dispatches.length }
            };
          }
        });

        const dbPath = app.database.binding.paths.databasePath;
        const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
        feed.disconnect();
        await coordinator.dispose();
        coordinator = null;
        await app.close();
        app = null;

        analyzedSamples.push(mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache));
      } finally {
        if (coordinator) await coordinator.dispose().catch(() => undefined);
        if (app) await app.close().catch(() => undefined);
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    return summarizeScenario(
      'subagent-delivery',
      'Real ReliableChildAgentCoordinator + VscodeConfigurationAuthority (1x and 6x concurrent spawns) + status card + 10 task updates',
      analyzedSamples
    );
  } finally {
    shim.restore();
  }
}

// ===========================================================================
// Scenario 6: Conversation delete / compression / recovery scan
// ===========================================================================
async function scenarioDeleteCompressRecovery(ctx, { samples }) {
  const explainCache = new Map();
  const analyzedSamples = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-dcr-${i}-`));
    const runtimeRoot = path.join(dir, 'runtime');
    const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(authority);

    let seeder = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
    const compSeed = await seedLongConversation(ctx, seeder, {
      conversationId: `compress-target-${i}`,
      turns: 100,
      sidebarCount: 50,
      includeTaskList: false,
      includeChildAgents: 0,
      uniqueBodies: true
    });
    const delSeed = await seedLongConversation(ctx, seeder, {
      conversationId: `delete-target-${i}`,
      turns: 25,
      sidebarCount: 0,
      includeTaskList: true,
      includeChildAgents: 4,
      uniqueBodies: true
    });
    for (let k = 1; k <= 2; k++) {
      const cid = `interrupted-conv-${i}-${k}`;
      const ts = new Date().toISOString();
      await seeder.database.transaction([
        ctx.repo('Conversation').insert({ id: cid, title: `Interrupted ${k}`, status: 'active', created_at: ts, updated_at: ts }),
        ctx.emptyConversationContextHandleStateStep(cid, ts),
        ctx.repo('AgentConversationLink').insert({ id: `${cid}-agent`, conversation_id: cid, agent_id: 'agent-main', role: 'default', created_at: ts, updated_at: ts })
      ]);
      await seeder.turns.input({
        source: { kind: 'command', key: `interrupted-input-${i}-${k}` },
        conversationId: cid,
        leaseOwnerId: `dead-owner-${k}`,
        hostBootId: seeder.database.hostBootId,
        leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
        content: `Interrupted turn ${k}`
      });
    }
    const dbPath = seeder.database.binding.paths.databasePath;
    const packedCasPath = path.join(seeder.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
    await seeder.close();
    seeder = null;

    let app;
    let runner;
    try {
      const collector = new ctx.RuntimePerformanceMetricCollector(200_000);
      const assert = createAssertionCollector();
      let peakMem = captureMem();
      await globalThis.__limcodeBenchIO.startWindow(`dcr-${i}`, { runtimeRoot });
      const t0 = performance.now();
      let detach = () => {};
      let subTimings = {};
      try {
        const tRec0 = performance.now();
        app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
        detach = app.database.attachPerformanceMetrics(collector);
        const recReport = await app.recover();
        subTimings.recoveryMs = round(performance.now() - tRec0);
        subTimings.phaseDCount = recReport.phaseD.length;
        subTimings.phaseFCount = recReport.phaseF.length;

        const tComp0 = performance.now();
        const headRootId = await app.context.currentHeadRootId(compSeed.conversationId);
        const compRes = await app.compression.create({
          conversationId: compSeed.conversationId,
          headRootId,
          authoritySnapshotId: compSeed.authoritySnapshotId,
          compressSegmentCount: 160,
          title: 'Benchmark Compression Block',
          summary: '## Goal\nBenchmark compression of 160 segments.\n\n## Status\nCompleted.',
          summaryMetadata: {
            trigger: 'manual',
            triggerReason: 'manual',
            methodKind: 'llm_summary',
            estimatedTokensBefore: 30_000,
            estimatedTokensAfter: 6_000
          },
          idempotencyKey: `bench-compress-${i}`
        });
        subTimings.compressionMs = round(performance.now() - tComp0);
        subTimings.compressedRootId = compRes.rootId;

        const tDel0 = performance.now();
        runner = new ctx.ReliableConversationRunner(app, `bench-del:${app.database.hostBootId}`, () => {});
        const coordinator = new ctx.ReliableChildAgentCoordinator({
          database: app.database,
          ...app.runtime,
          turns: app.turns,
          modelProvider: app.modelProvider,
          agentLoop: app.agentLoop,
          agents: { async resolve() { return { agentId: 'agent-main', agentType: 'worker' }; } },
          modelProfiles: { async initializeConversation() { return { created: true }; } },
          deliveryWakeups: app.processDeliveries,
          ownedProcessCleanup: app.childOwnedProcessCleanup,
          deadHostEffects: app.phaseDRecovery
        });
        const delResult = await ctx.stopAndDeleteConversation({
          application: app,
          conversations: runner,
          childAgents: coordinator,
          pollMs: 0,
          timeoutMs: 5000
        }, { conversationId: delSeed.conversationId });
        await coordinator.dispose();
        subTimings.deleteMs = round(performance.now() - tDel0);
        subTimings.deletedConversations = delResult.deletedConversationIds.length;
        peakMem = maxMem(peakMem, captureMem());

        assert.check('compression-created-root', Boolean(compRes.rootId), `rootId=${compRes.rootId}`);
        assert.check('subtree-deleted-all-5-convs', delResult.deletedConversationIds.length === 5, `deleted=${delResult.deletedConversationIds.length}`);
      } finally {
        const wallMs = performance.now() - t0;
        const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(`dcr-${i}`);
        const afterInspect = app ? await app.database.inspect().catch(() => null) : null;
        const afterCasCache = app ? app.contentStore.inspectReadCache() : null;
        const dbBytes = await fileSizeOrZero(dbPath);
        const walBytes = await fileSizeOrZero(`${dbPath}-wal`);
        detach();
        if (runner) await runner.close?.().catch(() => undefined);
        if (app) await app.close();
        app = null;

        analyzedSamples.push(mergeAndAnalyzeSample(ctx, {
          wallMs: round(wallMs),
          rawBuckets,
          metricEvents: collector.snapshot().events,
          inspectDelta: computeInspectDelta(null, afterInspect),
          casCacheDelta: computeCasCacheDelta(null, afterCasCache),
          dbPath,
          packedCasPath,
          dbBytes,
          walBytes,
          peakMem,
          assertions: assert.summary(),
          throughput: { unit: 'maintenance-ops', count: 3 },
          extra: subTimings
        }, explainCache));
      }
    } finally {
      if (app) await app.close().catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return summarizeScenario(
    'delete-compress-recovery',
    'Cold recovery scan (50 convs + 2 interrupted) + 160-seg compression + subtree delete (parent + 4 children)',
    analyzedSamples
  );
}

// ===========================================================================
// Scenario 7: Config Authority Burst (200 conv links, 20 read bursts + 10 scoped writes + same-value writes)
// ===========================================================================
async function scenarioConfigAuthorityBurst(ctx, { samples }) {
  const shim = installVscodeShim();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-config-'));
  const workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  const explainCache = new Map();
  const analyzedSamples = [];

  try {
    const { createVscodeStoragePaths } = require(path.join(compiledRoot, 'backend/capabilities/vscodeStorage/paths.js'));
    const { VscodeConfigurationAuthority } = require(path.join(compiledRoot, 'backend/reliableKernel/vscodeConfigurationAuthority.js'));
    const { createDefaultLlmProviderConfig } = require(path.join(compiledRoot, 'backend/capabilities/vscodeStorage/llmProviderConfigs.js'));
    const { saveRecordStore } = require(path.join(compiledRoot, 'backend/capabilities/vscodeStorage/recordStore.js'));

    const configRoot = path.join(dir, 'config-root');
    await fs.mkdir(configRoot, { recursive: true });
    const paths = createVscodeStoragePaths(shim.BenchUri.file(configRoot));
    const authority = new VscodeConfigurationAuthority(() => paths, undefined, []);

    const saveGlobal = async (section, settings) => {
      const current = await authority.loadGlobalSettings(section);
      return authority.saveGlobalSettings(section, settings, current.revision);
    };

    const providers = [1, 2, 3].map((idx) => ({
      ...createDefaultLlmProviderConfig({ name: `bench-provider-${idx}` }),
      id: `bench-provider-${idx}`,
      provider: 'openai-compatible',
      model: 'gpt-4o',
      models: [{ id: 'gpt-4o', name: 'gpt-4o' }, { id: 'o4-mini', name: 'o4-mini' }],
      modelConfigs: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'low' } }
    }));
    await saveGlobal('llmProviderConfigs', { configs: providers });
    await saveGlobal('llm', { activeProviderConfigId: 'bench-provider-1' });
    await saveGlobal('llmCompressionConfigs', {
      configs: [
        { id: 'comp-1', name: 'Summary 1', kind: 'llm_summary', trigger: { mode: 'auto', thresholdPercent: 80 }, llmSummary: { targetTokens: 2000 }, createdAt: 1, updatedAt: 1 },
        { id: 'comp-2', name: 'Segmented 2', kind: 'segmented_summary', trigger: { mode: 'manual' }, llmSummary: { targetTokens: 1500 }, createdAt: 1, updatedAt: 1 }
      ]
    });
    await saveGlobal('llmCompression', { activeConfigId: 'comp-1' });
    await saveGlobal('mcpServers', {
      servers: [
        { id: 'mcp-1', name: 'bench-mcp-1', transport: 'stdio', command: 'echo', args: [], enabled: false, createdAt: 1, updatedAt: 1 },
        { id: 'mcp-2', name: 'bench-mcp-2', transport: 'stdio', command: 'echo', args: [], enabled: false, createdAt: 1, updatedAt: 1 }
      ]
    });
    const workEnv = await authority.mutations.upsertWorkEnvironment({
      id: 'bench-env-1',
      name: 'Bench Workspace',
      kind: 'localFolder',
      source: 'user',
      available: true,
      uri: shim.BenchUri.file(workspaceDir).toString(),
      rootPath: workspaceDir,
      displayPath: workspaceDir,
      createdAt: 1,
      updatedAt: 1
    });

    const convCount = 200;
    const nowMs = Date.now();
    const modelProfiles = [];
    const modelProfileLinks = [];
    const workEnvLinks = [];
    for (let c = 1; c <= convCount; c++) {
      const cid = `cfg-conv-${String(c).padStart(3, '0')}`;
      const profId = `model-profile:conversation:${cid}`;
      modelProfiles.push({
        id: profId,
        name: `Model Profile (conversation:${cid})`,
        providerConfigId: 'bench-provider-1',
        provider: 'openai-compatible',
        model: 'gpt-4o',
        createdAt: nowMs,
        updatedAt: nowMs
      });
      modelProfileLinks.push({
        id: `model-profile-link:conversation:${cid}`,
        scopeKind: 'conversation',
        scopeId: cid,
        modelProfileId: profId,
        role: 'active',
        createdAt: nowMs,
        updatedAt: nowMs
      });
      workEnvLinks.push({
        id: `conversation-work-environment:${cid}`,
        conversationId: cid,
        workEnvironmentId: workEnv.id,
        role: 'active',
        createdAt: nowMs,
        updatedAt: nowMs
      });
    }
    await saveRecordStore(paths.modelProfilesRootUri, paths.modelProfilesIndexUri, modelProfiles, 'modelProfile', (r) => r.name, { pruneMissing: true });
    await saveRecordStore(paths.modelProfileScopeLinksRootUri, paths.modelProfileScopeLinksIndexUri, modelProfileLinks, 'link', (r) => r.id, { pruneMissing: true });
    await saveRecordStore(paths.conversationWorkEnvironmentLinksRootUri, paths.conversationWorkEnvironmentLinksIndexUri, workEnvLinks, 'link', (r) => r.id, { pruneMissing: true });

    const targetModel = { providerConfigId: 'bench-provider-1', provider: 'openai-compatible', model: 'gpt-4o' };
    const capture = authority.mutations.captureModelProfileRoot();

    for (let i = 0; i < samples; i++) {
      const raw = await measureWindow(ctx, {
        windowId: `cfg-${i}`,
        runtimeRoot: configRoot,
        workspaceRoot: workspaceDir,
        app: null,
        async run({ assert }) {
          for (let r = 1; r <= 20; r++) {
            const cid = `cfg-conv-${String((r % convCount) + 1).padStart(3, '0')}`;
            const gen = await authority.loadRequestGenerationSettings(targetModel, cid);
            const comp = await authority.loadRequestCompressionSettings(targetModel);
            assert.check(`read-burst-${r}-valid`, Boolean(gen) && Boolean(comp));
            await authority.previewWorkEnvironment({
              conversationId: cid,
              executorAgentId: 'agent-main',
              workEnvironmentId: workEnv.id
            });
            await authority.mutations.readModelProfileScope(
              capture,
              { scopeKind: 'conversation', scopeId: cid },
              () => authority.effectiveConversationModel(cid, 'agent-main')
            );
          }
          // 10 scoped config writes (5 model profile updates + 5 same-value workEnv selects)
          for (let w = 1; w <= 5; w++) {
            const cid = `cfg-conv-${String(w).padStart(3, '0')}`;
            await authority.mutations.setModelProfile({
              scopeKind: 'conversation',
              scopeId: cid,
              providerConfigId: 'bench-provider-1',
              provider: 'openai-compatible',
              model: w % 2 === 0 ? 'gpt-4o' : 'o4-mini'
            });
            await authority.mutations.selectConversationWorkEnvironment(cid, workEnv.id);
          }
          return {
            extra: { seededConversations: convCount, readBursts: 20, scopedWrites: 10 },
            throughput: { unit: 'config-ops', count: 30 }
          };
        }
      });
      analyzedSamples.push(mergeAndAnalyzeSample(ctx, raw, explainCache));
    }

    return summarizeScenario(
      'config-authority-burst',
      '200 conv config links: 20x (gen+comp+workEnv+modelProfileScope reads) + 10 scoped writes',
      analyzedSamples
    );
  } finally {
    shim.restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario 8: CAS Transfer / Merge (production needsCopyBatch + transferBatch, READ_CHUNK = 250)
// ===========================================================================
async function scenarioCasTransferMerge(ctx, { samples }) {
  const { LocalCasTransferSession } = require(path.join(compiledRoot, 'backend/reliableKernel/runtimeCasTransfer.js'));
  const explainCache = new Map();
  const analyzedSamples = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-cas-xfer-${i}-`));
    const srcRoot = path.join(dir, 'source', 'runtime');
    const dstRoot = path.join(dir, 'target', 'runtime');
    const srcAuth = new ctx.kernel.RootAuthority(() => srcRoot);
    const dstAuth = new ctx.kernel.RootAuthority(() => dstRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(srcAuth);
    await ctx.kernel.initializeEmptyRuntimeRoot(dstAuth);

    let srcDb;
    let dstDb;
    try {
      srcDb = await ctx.kernel.RuntimeDatabase.open(srcAuth, { hostBootId: `xfer-src-${i}` });
      dstDb = await ctx.kernel.RuntimeDatabase.open(dstAuth, { hostBootId: `xfer-dst-${i}` });
      const srcStore = ctx.kernel.ContentAddressedStore.forDatabase(srcAuth, srcDb);

      // 260 small (2KB-4KB -> packed CAS) + 20 medium (32KB -> loose CAS) = 280 distinct objects
      // Crosses production READ_CHUNK = 250 boundary (2 chunks: 250 + 30).
      const smallCount = 260;
      const mediumCount = 20;
      const inputs = [];
      for (let s = 0; s < smallCount; s++) {
        inputs.push({
          content: pseudoText(i * 10_000 + s + 1, 2048 + (s % 5) * 512),
          contentType: 'application/vnd.limcode.message+json'
        });
      }
      for (let m = 0; m < mediumCount; m++) {
        inputs.push({
          content: pseudoText(i * 10_000 + 5000 + m, 32 * 1024),
          contentType: 'text/plain'
        });
      }
      const prepared = await srcStore.prepareBatch(srcDb, inputs);
      await srcDb.transaction(ctx.preparedContentObjectSteps(prepared));
      const objects = prepared.map((p) => p.metadata);

      const dstDbPath = dstDb.binding.paths.databasePath;
      const dstPackedPath = path.join(dstDb.binding.paths.casRootPath, 'limcode.cas-small.sqlite');

      const raw = await measureWindow(ctx, {
        windowId: `xfer-${i}`,
        runtimeRoot: dstRoot,
        app: null,
        dbPath: dstDbPath,
        packedCasPath: dstPackedPath,
        async run({ assert }) {
          const session = await LocalCasTransferSession.open(srcDb.binding, dstDb.binding, {
            verified: new Map(),
            sourceAccess: srcDb.casAccess,
            targetAccess: dstDb.casAccess
          });
          let needCopyCount = 0;
          let chunksProcessed = 0;
          const outcomes = {};
          try {
            // Production path 1: needsCopyBatch in READ_CHUNK=250 chunks
            for (let offset = 0; offset < objects.length; offset += PRODUCTION_CAS_READ_CHUNK) {
              const chunk = objects.slice(offset, offset + PRODUCTION_CAS_READ_CHUNK);
              const flags = await session.needsCopyBatch(chunk);
              for (const needed of flags) if (needed) needCopyCount += 1;
            }
            // Production path 2: transferBatch in READ_CHUNK=250 chunks
            for (let offset = 0; offset < objects.length; offset += PRODUCTION_CAS_READ_CHUNK) {
              const chunk = objects.slice(offset, offset + PRODUCTION_CAS_READ_CHUNK);
              const results = await session.transferBatch(chunk);
              chunksProcessed += 1;
              for (const res of results) outcomes[res] = (outcomes[res] ?? 0) + 1;
            }
            await session.finish();
          } finally {
            await session.close();
          }

          const totalTransferred = (outcomes.copied ?? 0) + (outcomes.linked ?? 0);
          assert.check('all-objects-needed-copy', needCopyCount === objects.length, `needCopy=${needCopyCount}, expected=${objects.length}`);
          assert.check('all-objects-transferred', totalTransferred === objects.length, `transferred=${totalTransferred}, outcomes=${JSON.stringify(outcomes)}`);
          assert.check('crossed-read-chunk-250', chunksProcessed === 2, `chunks=${chunksProcessed}`);

          return {
            extra: {
              readChunk: PRODUCTION_CAS_READ_CHUNK,
              chunksProcessed,
              smallObjects: smallCount,
              mediumObjects: mediumCount,
              needCopyCount,
              outcomes
            },
            throughput: { unit: 'cas-objects', count: objects.length }
          };
        }
      });

      await srcDb.close();
      srcDb = null;
      await dstDb.close();
      dstDb = null;

      analyzedSamples.push(mergeAndAnalyzeSample(ctx, raw, explainCache));
    } finally {
      if (srcDb) await srcDb.close().catch(() => undefined);
      if (dstDb) await dstDb.close().catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return summarizeScenario(
    'cas-transfer-merge',
    `Production LocalCasTransferSession needsCopyBatch + transferBatch (READ_CHUNK=${PRODUCTION_CAS_READ_CHUNK}) for 260 small + 20 medium CAS objects`,
    analyzedSamples
  );
}

// ===========================================================================
// Scenario 9 (NEW): Online backupTo during concurrent read/stop tail-latency
// ===========================================================================
async function scenarioBackupTailLatency(ctx, { samples }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-backup-'));
  const runtimeRoot = path.join(dir, 'runtime');
  const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
  await ctx.kernel.initializeEmptyRuntimeRoot(authority);

  // Seed a sizable DB (~1,200 turns across 3 conversations -> multi-MB SQLite pages)
  // so online backupTo exercises real Backup API page copying and exposes head-of-line queue blocking.
  let seeder = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
  for (let c = 1; c <= 3; c++) {
    await seedLongConversation(ctx, seeder, {
      conversationId: `backup-conv-${c}`,
      turns: 400,
      sidebarCount: c === 1 ? 40 : 0,
      includeTaskList: false,
      includeChildAgents: 0,
      uniqueBodies: true
    });
  }
  // Force a checkpoint so pages live in main DB file for consistent backup measurement
  const dbPath = seeder.database.binding.paths.databasePath;
  const packedCasPath = path.join(seeder.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
  await seeder.close();
  seeder = null;

  const explainCache = new Map();
  const analyzedSamples = [];
  let app;
  try {
    app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));

    // Create one active turn so we can also fire concurrent stop-style/lease-renewal probes
    const activeTurn = await app.turns.input({
      source: { kind: 'command', key: 'backup-active-turn' },
      conversationId: 'backup-conv-1',
      leaseOwnerId: 'backup-bench-owner',
      hostBootId: app.database.hostBootId,
      leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      content: 'Active turn for concurrent backup tail-latency probe'
    });
    const leaseRow = (await app.database.snapshot([
      ctx.repo('ExecutionLease').list({ where: { turn_id: activeTurn.turnId }, limit: 1 })
    ])).snapshot[0][0];
    const activeFence = {
      id: leaseRow.id,
      conversationId: 'backup-conv-1',
      turnId: activeTurn.turnId,
      ownerId: leaseRow.owner_id,
      hostBootId: leaseRow.host_boot_id,
      generation: leaseRow.generation
    };

    for (let i = 0; i < samples; i++) {
      const backupDest = path.join(path.dirname(app.database.binding.paths.dataRootPath), `bench-online-backup-${i}.sqlite`);
      const raw = await measureWindow(ctx, {
        windowId: `backup-${i}`,
        runtimeRoot,
        app,
        async run({ assert }) {
          const probeLatencies = [];
          let probeCount = 0;
          let backupDone = false;
          let backupDurationMs = 0;

          // Fire backupTo and concurrently issue rapid interactive read + lease-renewal/stop-check probes
          const backupPromise = (async () => {
            const tb0 = performance.now();
            await app.database.backupTo(backupDest);
            backupDurationMs = round(performance.now() - tb0);
            backupDone = true;
          })();

          const probeLoop = (async () => {
            // Fire staggered concurrent interactive requests (every 1ms) while backup is in flight
            // so multiple reads & lease renewals genuinely queue behind backupTo on the worker thread.
            const inflightProbes = [];
            while (!backupDone || probeCount < 24) {
              const idx = ++probeCount;
              const p = (async () => {
                const tp0 = performance.now();
                if (idx % 3 === 0) {
                  const renewed = await app.turns.renewExecutionLease({
                    fence: activeFence,
                    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString()
                  });
                  if (!renewed) throw new Error('Concurrent renewExecutionLease returned false.');
                } else {
                  await app.database.snapshot([
                    ctx.repo('Conversation').get('backup-conv-1'),
                    ctx.repo('Turn').get(activeTurn.turnId)
                  ]);
                }
                probeLatencies.push(round(performance.now() - tp0));
              })();
              inflightProbes.push(p);
              if (probeCount >= 60 && backupDone) break;
              await delay(1);
            }
            await Promise.all(inflightProbes);
          })();

          await Promise.all([backupPromise, probeLoop]);

          // Verify backup integrity via PRAGMA quick_check
          const verifyDb = new ctx.Database(backupDest, { readonly: true, fileMustExist: true });
          let quickCheck = 'failed';
          try {
            const row = verifyDb.prepare('PRAGMA quick_check').get();
            quickCheck = String(row?.quick_check ?? '');
          } finally {
            verifyDb.close();
          }
          const backupSizeBytes = await fileSizeOrZero(backupDest);
          await fs.rm(backupDest, { force: true });

          assert.check('backup-quick-check-ok', quickCheck === 'ok', `quick_check=${quickCheck}`);
          assert.check('backup-size-nonzero', backupSizeBytes > 0, `backupSizeBytes=${backupSizeBytes}`);
          assert.check('concurrent-probes-executed', probeLatencies.length >= 20, `probes=${probeLatencies.length}`);

          return {
            extra: {
              backupDurationMs,
              backupSizeMB: round(backupSizeBytes / (1024 * 1024)),
              concurrentProbeCount: probeLatencies.length,
              concurrentProbeLatencyMs: distribution(probeLatencies),
              quickCheck
            },
            throughput: { unit: 'concurrent-probes', count: probeLatencies.length }
          };
        }
      });

      analyzedSamples.push(mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache));
    }

    await app.close();
    app = null;

    return summarizeScenario(
      'backup-tail-latency',
      'Online database.backupTo on multi-MB DB during concurrent interactive reads & lease renewals (tail queueWaitMs)',
      analyzedSamples
    );
  } finally {
    if (app) await app.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario 10 (NEW): Large-attachment base64 RSS/heap + cold worker boot breakdown
// ===========================================================================
async function scenarioAttachmentColdBoot(ctx, { samples }) {
  const explainCache = new Map();
  const analyzedSamples = [];
  const attachmentBytesSize = 8 * 1024 * 1024; // 8 MiB binary payload (~10.67 MiB base64)

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-attach-boot-${i}-`));
    const runtimeRoot = path.join(dir, 'runtime');
    const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(authority);

    let app;
    let dbOnly;
    try {
      const collector = new ctx.RuntimePerformanceMetricCollector(100_000);
      const assert = createAssertionCollector();
      let peakMem = captureMem();

      await globalThis.__limcodeBenchIO.startWindow(`attach-boot-${i}`, { runtimeRoot });
      const t0 = performance.now();
      let detach = () => {};
      let bootBreakdown = {};
      let attachmentMetrics = {};
      let dbPath = null;
      let packedCasPath = null;

      try {
        // Part 1: Cold worker boot breakdown (RuntimeDatabase.open vs ReliableKernelApplication.open)
        const tDbOpen0 = performance.now();
        dbOnly = await ctx.kernel.RuntimeDatabase.open(authority, { hostBootId: `boot-probe-${i}` });
        const runtimeDatabaseOpenMs = round(performance.now() - tDbOpen0);
        // Trigger packed CAS worker boot explicitly via a small prepare
        const tPacked0 = performance.now();
        const bootStore = ctx.kernel.ContentAddressedStore.forDatabase(authority, dbOnly);
        const tiny = await bootStore.prepare(dbOnly, `boot-probe-${i}`, 'text/plain');
        const packedCasFirstWriteMs = round(performance.now() - tPacked0);
        await dbOnly.close();
        dbOnly = null;

        const tAppOpen0 = performance.now();
        app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
        const applicationOpenMs = round(performance.now() - tAppOpen0);
        detach = app.database.attachPerformanceMetrics(collector);
        dbPath = app.database.binding.paths.databasePath;
        packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');

        bootBreakdown = {
          requireReliableKernelMs: ctx.requireReliableKernelMs,
          runtimeDatabaseOpenMs,
          packedCasFirstWriteMs,
          applicationOpenMs,
          tinyContentId: tiny.metadata.id
        };

        // Part 2: Large-attachment (8 MiB binary -> ~10.7 MiB base64) ingest + resolveInlineData RSS/heap peak
        const memBefore = captureMem();
        const rawBytes = crypto.randomBytes(attachmentBytesSize);
        const expectedSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
        const base64Payload = rawBytes.toString('base64');
        const messageJson = JSON.stringify({
          role: 'user',
          parts: [
            { text: 'Analyze this large binary attachment.' },
            {
              inlineData: {
                mimeType: 'application/pdf',
                name: `large-doc-${i}.pdf`,
                data: base64Payload
              }
            }
          ]
        });
        const memAfterBuild = captureMem();
        peakMem = maxMem(peakMem, memAfterBuild);

        const ingestService = new ctx.AttachmentIngestService(app.database, app.contentStore, {
          async loadGlobalSettings() {
            return { section: 'attachments', settings: { maxStoredInlineFileMb: 25 }, filePath: 'unused' };
          }
        });

        const tIngest0 = performance.now();
        const prepared = await ingestService.prepareMessageContent({
          content: messageJson,
          contentType: 'application/vnd.limcode.message+json'
        });
        await app.database.transaction(prepared.storageSteps);
        const ingestMs = round(performance.now() - tIngest0);
        const memAfterIngest = captureMem();
        peakMem = maxMem(peakMem, memAfterIngest);

        const attachmentId = prepared.attachments[0]?.attachmentId;
        const tResolve0 = performance.now();
        const resolved = await ingestService.resolveInlineData(attachmentId);
        const resolveMs = round(performance.now() - tResolve0);
        const memAfterResolve = captureMem();
        peakMem = maxMem(peakMem, memAfterResolve);

        const roundTrippedBuf = Buffer.from(resolved.inlineData.data, 'base64');
        const roundTrippedSha = crypto.createHash('sha256').update(roundTrippedBuf).digest('hex');

        assert.check('attachment-prepared', prepared.attachments.length === 1 && Boolean(attachmentId), `count=${prepared.attachments.length}`);
        assert.check('attachment-size-exact', roundTrippedBuf.byteLength === attachmentBytesSize, `got=${roundTrippedBuf.byteLength}`);
        assert.check('attachment-sha256-exact', roundTrippedSha === expectedSha, `match=${roundTrippedSha === expectedSha}`);

        attachmentMetrics = {
          rawBytes: attachmentBytesSize,
          base64Chars: base64Payload.length,
          ingestMs,
          resolveMs,
          beforeRssMB: round(memBefore.rss / (1024 * 1024)),
          peakRssMB: round(peakMem.rss / (1024 * 1024)),
          deltaRssMB: round((peakMem.rss - memBefore.rss) / (1024 * 1024)),
          beforeHeapUsedMB: round(memBefore.heapUsed / (1024 * 1024)),
          peakHeapUsedMB: round(peakMem.heapUsed / (1024 * 1024)),
          deltaHeapUsedMB: round((peakMem.heapUsed - memBefore.heapUsed) / (1024 * 1024)),
          peakExternalMB: round(peakMem.external / (1024 * 1024)),
          peakArrayBuffersMB: round(peakMem.arrayBuffers / (1024 * 1024))
        };
      } finally {
        const wallMs = performance.now() - t0;
        const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(`attach-boot-${i}`);
        const afterInspect = app ? await app.database.inspect().catch(() => null) : null;
        const afterCasCache = app ? app.contentStore.inspectReadCache() : null;
        const dbBytes = await fileSizeOrZero(dbPath);
        const walBytes = await fileSizeOrZero(dbPath ? `${dbPath}-wal` : null);
        detach();
        if (dbOnly) await dbOnly.close().catch(() => undefined);
        if (app) await app.close().catch(() => undefined);
        app = null;

        const dbWorkerMeta = rawBuckets.find((b) => b.role === 'db-worker')?.threadMeta ?? null;
        bootBreakdown.dbWorkerJsModuleLoads = dbWorkerMeta?.jsModuleLoads ?? 0;
        bootBreakdown.dbWorkerReadFileToolLoaded = Boolean(dbWorkerMeta?.readFileToolLoaded);
        bootBreakdown.dbWorkerPdfLibLoaded = Boolean(dbWorkerMeta?.pdfLibLoaded);

        analyzedSamples.push(mergeAndAnalyzeSample(ctx, {
          wallMs: round(wallMs),
          rawBuckets,
          metricEvents: collector.snapshot().events,
          inspectDelta: computeInspectDelta(null, afterInspect),
          casCacheDelta: computeCasCacheDelta(null, afterCasCache),
          dbPath,
          packedCasPath,
          dbBytes,
          walBytes,
          peakMem,
          assertions: assert.summary(),
          throughput: { unit: 'MiB-roundtrip', count: round((attachmentBytesSize * 2) / (1024 * 1024)) },
          extra: {
            bootBreakdown,
            attachmentMetrics
          }
        }, explainCache));
      }
    } finally {
      if (dbOnly) await dbOnly.close().catch(() => undefined);
      if (app) await app.close().catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return summarizeScenario(
    'attachment-cold-boot',
    'Cold worker boot breakdown (incl. pdf-lib detection) + 8MiB attachment base64 ingest/resolve RSS & heap peak',
    analyzedSamples
  );
}

// ===========================================================================
// Formatting & 6-Decision-Metric Comparison Tables
// ===========================================================================
function printSummaryTable(report) {
  const lines = [];
  lines.push(`\n## Backend IO & Performance Benchmark — 6 Decision Metrics (${report.node}, ${report.platform})`);
  lines.push(`Total wall time: ${(report.totalWallMs / 1000).toFixed(1)}s | Samples: ${report.config.samples} | All Correctness Passed: ${report.allCorrectnessPassed}\n`);
  lines.push('| Scenario | Wall p50/p95/p99/max (ms) | DB QueueWait p95/max (ms) | Throughput | Duplicate Work (Handle/CtxMB/CfgIdxKB/Auth) | Mem/WAL/FS (RSS MB / WAL KB / FS W KB) | Assert |');
  lines.push('|---|---:|---:|---:|---|---|---|');

  for (const [name, sc] of Object.entries(report.scenarios)) {
    const dm = sc.decisionMetrics;
    const w = dm.latency.wallMs;
    const q = dm.latency.dbQueueWaitMs;
    const d = dm.duplicateWork;
    const m = dm.memoryWalFs;
    const tp = dm.throughput ? `${dm.throughput.perSec} ${dm.throughput.unit}/s` : '-';
    const dupStr = `h=${d.handleScanHits}/${d.handleScanCalls} ctx=${round(d.contextPackedTransferBytes / (1024 * 1024))}MB idx=${round(d.configIndexWriteBytes / 1024)}KB auth=${d.authoritySnapshotReads}`;
    const memStr = `${m.peakRssMB}MB / ${round(m.walBytes / 1024)}KB / ${round(m.fsWriteBytes / 1024)}KB`;
    const okStr = dm.correctness.allPassed ? `PASS (${dm.correctness.passed})` : `FAIL (${dm.correctness.failed})`;
    lines.push(
      `| ${name} | ${w.p50}/${w.p95}/${w.p99}/${w.max} | ${q.p95}/${q.max} | ${tp} | ${dupStr} | ${memStr} | ${okStr} |`
    );
  }

  lines.push('\n### Per-Scenario Hotspots (Representative Median Sample)');
  for (const [name, sc] of Object.entries(report.scenarios)) {
    const r = sc.representative;
    const dm = sc.decisionMetrics;
    lines.push(`\n#### ${name} — ${sc.description}`);
    lines.push(`- **Latency**: wall min=${sc.wallMs.min} p50=${sc.wallMs.p50} p95=${sc.wallMs.p95} p99=${sc.wallMs.p99} max=${sc.wallMs.max}ms | dbQueueWait p50=${dm.latency.dbQueueWaitMs.p50} p95=${dm.latency.dbQueueWaitMs.p95} p99=${dm.latency.dbQueueWaitMs.p99} max=${dm.latency.dbQueueWaitMs.max}ms`);
    lines.push(`- **SQL / IPC**: sqlExecs=${r.sqlite.totalExecs} (R=${r.sqlite.readExecs}/W=${r.sqlite.writeExecs}, ret=${r.sqlite.rowsReturned}, mut=${r.sqlite.rowsMutated}) | dbIPC=${r.ipc.dbWorkerTotal} | packedCasIPC=${r.ipc.packedCasWorkerTotal}`);
    lines.push(`- **Duplicate Work**: handleScan=${r.handleScan.hits}h/${r.handleScan.misses}m | ctxPacked=${r.contextTransfer.calls}x (${round(r.contextTransfer.packedBytes / 1024)}KB) | configReads=${r.config.storeReads} idxWrites=${r.config.indexWriteCount}(${round(r.config.indexWriteBytes / 1024)}KB) lockWait=${r.config.lockWaitMs}ms(max=${r.config.maxLockWaitMs}ms) | authReads=${dm.duplicateWork.authoritySnapshotReads} | sha256=${r.sha256.calls}(${round(r.sha256.bytes / 1024)}KB)`);
    lines.push(`- **Memory / WAL / FS**: peakRSS=${r.memoryWalFs.peakRssMB}MB heap=${r.memoryWalFs.peakHeapUsedMB}MB ext=${r.memoryWalFs.peakExternalMB}MB | db=${round(r.memoryWalFs.dbBytes / 1024)}KB wal=${round(r.memoryWalFs.walBytes / 1024)}KB | fsRuntimeOps=${r.fs.runtimeOps} (W=${round(r.fs.writeBytes / 1024)}KB, R=${round(r.fs.readBytes / 1024)}KB)`);
    if (dm.scaleRatio) {
      lines.push(`- **Scale Ratio (1x vs 10x unrelated history)**: wall=${dm.scaleRatio.wallRatio}x (${dm.scaleRatio.baseWallMs}→${dm.scaleRatio.scaledWallMs}ms) | sqlExecs=${dm.scaleRatio.sqlExecRatio}x | rowsReturned=${dm.scaleRatio.rowsReturnedRatio}x`);
    }
    lines.push(`- **Extra**: ${JSON.stringify(r.extra)}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printComparisonTable(baseline, current) {
  const lines = [];
  lines.push('\n## Comparison vs Baseline (6 Decision Metrics)');
  lines.push('| Scenario | Wall p50 | DB QueueWait max | SQL Stmts | DB IPC | Ctx Packed KB | Cfg Idx W KB | Handle Misses | Peak RSS MB |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const name of Object.keys(current.scenarios)) {
    const b = baseline.scenarios?.[name];
    const c = current.scenarios[name];
    if (!b) continue;
    const br = b.representative;
    const cr = c.representative;
    const bQueueMax = b.decisionMetrics?.latency?.dbQueueWaitMs?.max ?? 0;
    const cQueueMax = c.decisionMetrics?.latency?.dbQueueWaitMs?.max ?? 0;
    const bCtxKB = round((br.contextTransfer?.packedBytes ?? 0) / 1024);
    const cCtxKB = round((cr.contextTransfer?.packedBytes ?? 0) / 1024);
    const bIdxKB = round((br.config?.indexWriteBytes ?? 0) / 1024);
    const cIdxKB = round((cr.config?.indexWriteBytes ?? 0) / 1024);
    lines.push(
      `| ${name} | ${fmtDelta(b.wallMs.p50, c.wallMs.p50, 'ms')} | ${fmtDelta(bQueueMax, cQueueMax, 'ms')} | ${fmtDelta(br.sqlite.totalExecs, cr.sqlite.totalExecs)} | ${fmtDelta(br.ipc.dbWorkerTotal, cr.ipc.dbWorkerTotal)} | ${fmtDelta(bCtxKB, cCtxKB)} | ${fmtDelta(bIdxKB, cIdxKB)} | ${fmtDelta(br.handleScan?.misses ?? 0, cr.handleScan?.misses ?? 0)} | ${fmtDelta(br.memoryWalFs?.peakRssMB ?? 0, cr.memoryWalFs?.peakRssMB ?? 0)} |`
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function fmtDelta(before, after, unit = '') {
  if (before === 0 && after === 0) return `0${unit} (0%)`;
  if (before === 0) return `0→${after}${unit} (+∞)`;
  const pct = ((after - before) / before) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${before}→${after}${unit} (${sign}${pct.toFixed(1)}%)`;
}

// ===========================================================================
// Small utilities
// ===========================================================================
function captureMem() {
  const m = process.memoryUsage();
  return { rss: m.rss, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers };
}

function maxMem(a, b) {
  return {
    rss: Math.max(a.rss, b.rss),
    heapUsed: Math.max(a.heapUsed, b.heapUsed),
    external: Math.max(a.external, b.external),
    arrayBuffers: Math.max(a.arrayBuffers, b.arrayBuffers)
  };
}

function zeroDist() {
  return { min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
}

function computeInspectDelta(before, after) {
  if (!after) return null;
  const sub = (a, b) => (typeof a === 'number' && typeof b === 'number') ? a - b : a;
  const diffStmt = (b, a) => ({
    prepares: sub(a.prepares, b?.prepares ?? 0),
    hits: sub(a.hits, b?.hits ?? 0),
    misses: sub(a.misses, b?.misses ?? 0),
    uncached: sub(a.uncached, b?.uncached ?? 0),
    busyBypasses: sub(a.busyBypasses, b?.busyBypasses ?? 0)
  });
  return {
    durableCommits: sub(after.durableCommitCount, before?.durableCommitCount ?? 0),
    contextCasCache: {
      hits: sub(after.contextCasCache.hits, before?.contextCasCache?.hits ?? 0),
      misses: sub(after.contextCasCache.misses, before?.contextCasCache?.misses ?? 0),
      evictions: sub(after.contextCasCache.evictions, before?.contextCasCache?.evictions ?? 0)
    },
    statementCache: {
      writer: diffStmt(before?.statementCache?.writer, after.statementCache.writer),
      reader: diffStmt(before?.statementCache?.reader, after.statementCache.reader)
    }
  };
}

function computeCasCacheDelta(before, after) {
  if (!after) return null;
  return {
    hits: after.hits - (before?.hits ?? 0),
    misses: after.misses - (before?.misses ?? 0),
    evictions: after.evictions - (before?.evictions ?? 0),
    entries: after.entries,
    bytes: after.bytes
  };
}

function pseudoText(seed, length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,';
  let state = ((seed + 1) * 2654435761) >>> 0;
  let out = '';
  for (let i = 0; i < length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out += alphabet[state % alphabet.length];
  }
  return out;
}

function distribution(values) {
  if (!values || values.length === 0) return zeroDist();
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (r) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * r) - 1))];
  return {
    min: round(sorted[0]),
    p50: round(pick(0.5)),
    p95: round(pick(0.95)),
    p99: round(pick(0.99)),
    max: round(sorted[sorted.length - 1])
  };
}

function sumField(arr, key) {
  return arr.reduce((s, item) => s + (typeof item[key] === 'number' ? item[key] : 0), 0);
}

function round(v) {
  return Math.round(Number(v) * 1000) / 1000;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function option(name) {
  const prefix = `--${name}=`;
  const arg = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function positiveInt(value, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError(`--${label} must be a positive integer.`);
  return n;
}
