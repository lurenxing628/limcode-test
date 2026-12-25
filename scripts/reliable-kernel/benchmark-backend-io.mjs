#!/usr/bin/env node
import { spawn } from 'node:child_process';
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
  'cas-transfer-merge'
];

const USAGE = [
  'Usage: node scripts/reliable-kernel/benchmark-backend-io.mjs [options]',
  '  --scenarios=all|idle,long-conv-load,active-streaming,context-assembly,subagent-delivery,delete-compress-recovery,config-authority-burst,cas-transfer-merge',
  '  --samples=3                  Number of measured samples per scenario (idle always runs 1 window)',
  '  --idle-ms=5500               Idle measurement duration in ms (scenario a, covers 5s heartbeat)',
  '  --turns=200                  Turn count for long conversation (scenarios b, d)',
  '  --deltas=200                 Stream delta count (scenario c)',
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

  const report = {
    kind: 'limcode-backend-io-benchmark',
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    config: { samples, idleMs, turns, deltas, compiledRoot },
    totalWallMs: round(performance.now() - totalStart),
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

  const kernel = require(path.join(compiledRoot, 'backend/reliableKernel/index.js'));
  const { RuntimePerformanceMetricCollector } = require(path.join(compiledRoot, 'backend/reliableKernel/runtimePerformanceMetrics.js'));
  const { emptyConversationContextHandleStateStep } = require(path.join(compiledRoot, 'backend/reliableKernel/conversationContextHandleState.js'));
  const { preparedContentObjectSteps } = require(path.join(compiledRoot, 'backend/reliableKernel/contentObjectTransaction.js'));
  const { ReliableChildAgentCoordinator } = require(path.join(compiledRoot, 'backend/reliableKernel/childAgentCoordinator.js'));
  const { ReliableConversationRunner } = require(path.join(compiledRoot, 'backend/application/reliableKernel/ReliableConversationRunner.js'));
  const { createRuntimeDeliveryWakeHandler } = require(path.join(compiledRoot, 'backend/application/reliableKernel/runtimeDeliveryWakeHandler.js'));
  const { stopAndDeleteConversation } = require(path.join(compiledRoot, 'backend/application/reliableKernel/conversationDeleteCommand.js'));
  const { ReliableContextTokenEstimator } = require(path.join(compiledRoot, 'backend/reliableKernel/contextTokenEstimator.js'));
  const { runAgentTool } = require(path.join(compiledRoot, 'backend/world/modules/tools/definitions/runAgent/index.js'));
  const { taskListTool } = require(path.join(compiledRoot, 'backend/world/modules/tools/definitions/taskList/index.js'));
  const Database = require('better-sqlite3');

  const ctx = {
    kernel,
    RuntimePerformanceMetricCollector,
    emptyConversationContextHandleStateStep,
    preparedContentObjectSteps,
    ReliableChildAgentCoordinator,
    ReliableConversationRunner,
    createRuntimeDeliveryWakeHandler,
    stopAndDeleteConversation,
    ReliableContextTokenEstimator,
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
    default:
      throw new Error(`Unsupported scenario: ${name}`);
  }

  process.stdout.write(`__LIMCODE_BENCH_RESULT__${JSON.stringify(result)}\n`);
}

// ===========================================================================
// Shared Fixture & Measurement Harness
// ===========================================================================
function createDeps(ctx, { provider, toolHost, holdRuntimeConvergence = false } = {}) {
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
        async cancelTurnWaits() {},
        async quiesce() {},
        async dispose() {}
      }
    })
  };
}

async function seedLongConversation(ctx, app, {
  conversationId,
  turns,
  sidebarCount = 0,
  includeTaskList = true,
  includeChildAgents = 0
}) {
  const { repo, emptyConversationContextHandleStateStep, preparedContentObjectSteps } = ctx;
  const baseTs = Date.parse('2026-10-01T00:00:00.000Z');
  let tick = 0;
  const nextIso = () => new Date(baseTs + (++tick) * 1000).toISOString();

  // Seed extra sidebar conversations in one batch
  if (sidebarCount > 0) {
    const sidebarBody = await app.contentStore.prepare(
      app.database,
      JSON.stringify({ role: 'user', parts: [{ text: 'Sidebar conversation seed message for history listing.' }] }),
      'application/vnd.limcode.message+json'
    );
    const steps = [...preparedContentObjectSteps([sidebarBody])];
    for (let i = 1; i <= sidebarCount; i++) {
      const cid = `sidebar-conv-${String(i).padStart(3, '0')}`;
      const ts = nextIso();
      steps.push(
        repo('Conversation').insert({ id: cid, title: `Sidebar ${i}`, status: 'active', created_at: ts, updated_at: ts }),
        emptyConversationContextHandleStateStep(cid, ts),
        repo('AgentConversationLink').insert({ id: `${cid}-agent`, conversation_id: cid, agent_id: 'agent-main', role: 'default', created_at: ts, updated_at: ts }),
        repo('Message').insert({ id: `${cid}-m1`, created_at: ts, updated_at: ts, deleted_at: null }),
        repo('MessageRevision').insert({ id: `${cid}-r1`, message_id: `${cid}-m1`, revision_seq: 1n, role: 'user', content_object_id: sidebarBody.metadata.id, created_at: ts }),
        repo('MessageCurrentRevisionLink').insert({ id: `${cid}-c1`, message_id: `${cid}-m1`, revision_id: `${cid}-r1`, updated_at: ts }),
        repo('MessagePartOfConversation').insert({ id: `${cid}-p1`, conversation_id: cid, message_id: `${cid}-m1`, message_seq: 1n, created_at: ts })
      );
    }
    await app.database.transaction(steps);
  }

  const convTs = nextIso();
  await app.database.transaction([
    repo('Conversation').insert({ id: conversationId, title: `Long Conversation (${turns} turns)`, status: 'active', created_at: convTs, updated_at: convTs }),
    emptyConversationContextHandleStateStep(conversationId, convTs),
    repo('AgentConversationLink').insert({ id: `${conversationId}-agent`, conversation_id: conversationId, agent_id: 'agent-main', role: 'default', created_at: convTs, updated_at: convTs })
  ]);

  // Prepare distinct synthetic bodies in batches so CAS dedup doesn't hide real read work.
  const distinctCount = Math.min(turns, 80);
  const userInputs = [];
  const modelInputs = [];
  for (let i = 0; i < distinctCount; i++) {
    userInputs.push({
      content: JSON.stringify({
        role: 'user',
        parts: [{ text: `User turn #${i + 1}: Please inspect module_${i}.ts and explain the storage query path. ${pseudoText(i * 2 + 1, 320)}` }]
      }),
      contentType: 'application/vnd.limcode.message+json'
    });
    modelInputs.push({
      content: JSON.stringify({
        role: 'model',
        parts: [
          { thought: true, text: `Reasoning for turn #${i + 1}: checking indexes and cache keys. ${pseudoText(i * 2 + 2, 240)}` },
          { text: `Answer for turn #${i + 1}: completed analysis of module_${i}.ts. ${pseudoText(i * 2 + 3, 512)}` }
        ]
      }),
      contentType: 'application/vnd.limcode.message+json'
    });
  }
  const preparedUsers = await app.contentStore.prepareBatch(app.database, userInputs);
  const preparedModels = await app.contentStore.prepareBatch(app.database, modelInputs);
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

  await app.database.transaction(preparedContentObjectSteps([...preparedUsers, ...preparedModels, authDoc, presetDoc]));

  // Insert turns, messages, and context sequence nodes in chunks of 40 turns per tx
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
        // User message
        repo('Message').insert({ id: uMsgId, created_at: ts, updated_at: ts, deleted_at: null }),
        repo('MessageRevision').insert({ id: uRevId, message_id: uMsgId, revision_seq: 1n, role: 'user', content_object_id: uContent.id, created_at: ts }),
        repo('MessageCurrentRevisionLink').insert({ id: `${uMsgId}-cur`, message_id: uMsgId, revision_id: uRevId, updated_at: ts }),
        repo('MessagePartOfConversation').insert({ id: `${uMsgId}-part`, conversation_id: conversationId, message_id: uMsgId, message_seq: ++msgSeq, created_at: ts }),
        repo('MessageTurnLink').insert({ id: `${uMsgId}-tl`, message_id: uMsgId, turn_id: turnId, role: 'input', created_at: ts }),
        // Model message
        repo('Message').insert({ id: mMsgId, created_at: ts, updated_at: ts, deleted_at: null }),
        repo('MessageRevision').insert({ id: mRevId, message_id: mMsgId, revision_seq: 1n, role: 'model', content_object_id: mContent.id, created_at: ts }),
        repo('MessageCurrentRevisionLink').insert({ id: `${mMsgId}-cur`, message_id: mMsgId, revision_id: mRevId, updated_at: ts }),
        repo('MessagePartOfConversation').insert({ id: `${mMsgId}-part`, conversation_id: conversationId, message_id: mMsgId, message_seq: ++msgSeq, created_at: ts }),
        repo('MessageTurnLink').insert({ id: `${mMsgId}-tl`, message_id: mMsgId, turn_id: turnId, role: 'output', created_at: ts }),
        // Context segments & chain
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
  const presetId = `${conversationId}-preset-last`;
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

  return { conversationId, rootId, lastTurnId, authoritySnapshotId: authId, messageCount: Number(msgSeq), children };
}

async function measureWindow(ctx, { windowId, runtimeRoot, workspaceRoot = '', app, dbPath, packedCasPath, run }) {
  const collector = app ? new ctx.RuntimePerformanceMetricCollector(200_000) : null;
  const detach = app ? app.database.attachPerformanceMetrics(collector) : () => {};
  const beforeInspect = app ? await app.database.inspect() : null;
  const beforeCasCache = app ? app.contentStore.inspectReadCache() : null;

  await globalThis.__limcodeBenchIO.startWindow(windowId, { runtimeRoot, workspaceRoot });
  const t0 = performance.now();
  let extra = {};
  let afterInspect = null;
  let afterCasCache = null;
  let postApp = app;
  try {
    const out = await run({
      attachApp(openedApp) {
        postApp = openedApp;
        if (!collector) return;
      }
    });
    if (out && typeof out === 'object') {
      extra = out.extra ?? out;
      if (out.app) postApp = out.app;
    }
  } finally {
    // Capture wallMs strictly around workload, before stopWindow overhead
  }
  const wallMs = performance.now() - t0;
  const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(windowId);
  if (postApp) {
    afterInspect = await postApp.database.inspect().catch(() => null);
    afterCasCache = postApp.contentStore.inspectReadCache();
  }
  detach();
  const metricEvents = collector ? collector.snapshot().events : [];

  return {
    wallMs: round(wallMs),
    rawBuckets,
    metricEvents,
    inspectDelta: computeInspectDelta(beforeInspect, afterInspect),
    casCacheDelta: computeCasCacheDelta(beforeCasCache, afterCasCache),
    dbPath: dbPath ?? postApp?.database?.binding?.paths?.databasePath ?? null,
    packedCasPath: packedCasPath ?? (postApp?.database?.binding?.paths?.casRootPath
      ? path.join(postApp.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite')
      : null),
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
  const fsMap = new Map();

  for (const bucket of sample.rawBuckets) {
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

  // Classify SQLite query plans on the real populated database
  const statements = Array.from(sqlMap.values());
  annotateExplainPlans(ctx, statements, sample.dbPath, sample.packedCasPath, explainCache);

  let totalSqlExecs = 0;
  let totalReadExecs = 0;
  let totalWriteExecs = 0;
  let totalRowsReturned = 0;
  let totalRowsMutated = 0;
  let totalSqlExecMs = 0;
  let fullScanExecs = 0;
  let estimatedFullScanRows = 0;
  const fullScans = [];

  for (const st of statements) {
    totalSqlExecs += st.execCount;
    if (st.reader) totalReadExecs += st.execCount;
    else totalWriteExecs += st.execCount;
    totalRowsReturned += st.rowsReturned;
    totalRowsMutated += st.rowsMutated;
    totalSqlExecMs += st.execMs;
    if (st.planKind === 'FULL_SCAN') {
      fullScanExecs += st.execCount;
      const estRows = (st.scannedTableRows ?? 0) * st.execCount;
      estimatedFullScanRows += estRows;
      fullScans.push({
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

  fullScans.sort((a, b) => b.estimatedRowsScanned - a.estimatedRowsScanned || b.execCount - a.execCount);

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
  for (const f of fsOpsList) {
    fsByCategory[f.category] = (fsByCategory[f.category] ?? 0) + f.count;
    fsByOp[f.op] = (fsByOp[f.op] ?? 0) + f.count;
  }
  const fsRuntimeOps = fsTotal - (fsByCategory['module-load'] ?? 0);

  // Summarize RuntimePerformanceMetricCollector events
  const finishedDb = sample.metricEvents.filter((e) => e.kind === 'database.request' && e.phase === 'finished');
  const rootValidates = sample.metricEvents.filter((e) => e.kind === 'database.root_validate');
  const commitListeners = sample.metricEvents.filter((e) => e.kind === 'database.commit_listeners');
  const casPrepareEvents = sample.metricEvents.filter((e) => e.kind === 'cas.prepare');
  const feedSnapshots = sample.metricEvents.filter((e) => e.kind === 'client_feed.snapshot');

  return {
    wallMs: sample.wallMs,
    sqlite: {
      totalExecs: totalSqlExecs,
      readExecs: totalReadExecs,
      writeExecs: totalWriteExecs,
      distinctTemplates: statements.length,
      rowsReturned: totalRowsReturned,
      rowsMutated: totalRowsMutated,
      totalExecMs: round(totalSqlExecMs),
      fullScanExecs,
      estimatedFullScanRows,
      fullScans: fullScans.slice(0, 10),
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
    fs: {
      totalOps: fsTotal,
      runtimeOps: fsRuntimeOps,
      byCategory: fsByCategory,
      byOp: fsByOp,
      topOps: fsOpsList.slice(0, 12)
    },
    inspectDelta: sample.inspectDelta,
    casCacheDelta: sample.casCacheDelta,
    extra: sample.extra
  };
}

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
        // Bind dummy parameters for named (@foo / :foo / $foo) or positional (?) placeholders
        const namedMatches = [...trimmed.matchAll(/[@:$]([a-zA-Z_][a-zA-Z0-9_]*)/g)];
        let rows;
        if (namedMatches.length > 0) {
          const bindObj = {};
          for (const m of namedMatches) bindObj[m[1]] = 1;
          rows = explainStmt.all(bindObj);
        } else {
          // Strip single-quoted string literals before counting positional '?'
          const stripped = trimmed.replace(/'(?:''|[^'])*'/g, "''");
          const qCount = (stripped.match(/\?/g) || []).length;
          rows = qCount > 0 ? explainStmt.all(...Array(qCount).fill(1)) : explainStmt.all();
        }
        const details = rows.map((r) => String(r.detail ?? '')).filter(Boolean);
        const planStr = details.join(' | ');
        const scanMatches = [...planStr.matchAll(/\bSCAN\s+(?:TABLE\s+)?([a-zA-Z0-9_]+)(?:\s+AS\s+[a-zA-Z0-9_]+)?(?:\s+USING\s+([A-Z\s]+))?/gi)];
        const fullScanTables = [];
        for (const m of scanMatches) {
          const table = m[1];
          const usingClause = (m[2] || '').toUpperCase();
          if (table.toUpperCase() === 'CONSTANT' || table.toUpperCase() === 'SUBQUERY') continue;
          // SCAN table USING COVERING INDEX is still a full index scan; SCAN table with no index is a full table scan.
          if (!usingClause || usingClause.includes('INDEX')) {
            fullScanTables.push(table);
          }
        }
        let planKind = 'INDEX_SCAN';
        let scannedTableRows = 0;
        if (fullScanTables.length > 0) {
          planKind = 'FULL_SCAN';
          for (const tbl of new Set(fullScanTables)) {
            scannedTableRows += getTableCount(db, targetPath, tbl);
          }
        } else if (/\bUSE TEMP B-TREE\b/i.test(planStr)) {
          planKind = 'INDEX_WITH_TEMP_BTREE';
        } else if (!st.reader) {
          planKind = 'WRITE';
        }
        const annotated = { planKind, plan: planStr, scannedTables: [...new Set(fullScanTables)], scannedTableRows };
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
  // Pick median sample by wallMs as representative detailed breakdown
  const sortedByWall = [...analyzedSamples].sort((a, b) => a.wallMs - b.wallMs);
  const rep = sortedByWall[Math.floor(sortedByWall.length / 2)];
  return {
    name,
    description,
    sampleCount: analyzedSamples.length,
    wallMs: distribution(walls),
    representative: rep,
    allWallMs: walls
  };
}

// ===========================================================================
// Scenario (a): Idle runtime for N seconds
// ===========================================================================
async function scenarioIdle(ctx, { idleMs }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-idle-'));
  const runtimeRoot = path.join(dir, 'runtime');
  const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
  await ctx.kernel.initializeEmptyRuntimeRoot(authority);
  let app;
  let feedConn;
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
    const frames = [];
    feedConn = await app.runtime.clientFeed.connect({
      activeConversationId: 'idle-main',
      send(frame) { frames.push(frame); }
    });
    if (frames[0]) {
      app.runtime.clientFeed.acknowledge({
        sessionId: feedConn.sessionId,
        hostBootId: feedConn.hostBootId,
        messageSeq: frames[0].messageSeq
      });
    }
    // Let initial startup convergence settle before starting idle measurement
    await delay(400);

    const raw = await measureWindow(ctx, {
      windowId: 'idle-0',
      runtimeRoot,
      app,
      async run() {
        const beforeFrames = frames.length;
        await delay(idleMs);
        return { idleMs, framesReceivedWhileIdle: frames.length - beforeFrames };
      }
    });
    const dbPath = app.database.binding.paths.databasePath;
    const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
    if (feedConn) app.runtime.clientFeed.disconnect(feedConn.sessionId);
    await app.close();
    app = null;
    const analyzed = mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache);
    return summarizeScenario('idle', `Idle runtime with active feed + 10 conversations + 3 settled children for ${idleMs}ms`, [analyzed]);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario (b): Long conversation (200+ turns) cold initial load & Client Feed projection
// ===========================================================================
async function scenarioLongConvLoad(ctx, { samples, turns }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-bench-load-'));
  const runtimeRoot = path.join(dir, 'runtime');
  const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
  await ctx.kernel.initializeEmptyRuntimeRoot(authority);

  // Seed once, then cold-reopen for each measured sample
  let seeder = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
  const seeded = await seedLongConversation(ctx, seeder, {
    conversationId: 'long-conv',
    turns,
    sidebarCount: 50,
    includeTaskList: true,
    includeChildAgents: 0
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
      let feedConn;
      const collector = new ctx.RuntimePerformanceMetricCollector(200_000);
      await globalThis.__limcodeBenchIO.startWindow(`load-${i}`, { runtimeRoot });
      const t0 = performance.now();
      let detach = () => {};
      let snapshotBytes = 0;
      let pageMessages = 0;
      let historyEntries = 0;
      let bodyBytesRead = 0;
      try {
        app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
        detach = app.database.attachPerformanceMetrics(collector);

        // 1. Connect Client Feed -> triggers initial clientProjectionSnapshot
        const frames = [];
        feedConn = await app.runtime.clientFeed.connect({
          activeConversationId: seeded.conversationId,
          send(frame) { frames.push(frame); }
        });
        const snap = frames[0];
        snapshotBytes = snap ? Buffer.byteLength(JSON.stringify(snap), 'utf8') : 0;

        // 2. Sidebar history projection page (50 conversations)
        const history = await app.database.conversationHistoryProjection({
          scopeKind: 'all',
          pageIndex: 0,
          limit: 50
        });
        historyEntries = history.conversations.length;

        // 3. Backward keyset page of visible messages
        const windowMsgs = snap?.projections?.activeConversationWindow?.messages ?? [];
        const oldestMsg = windowMsgs[0];
        const olderPage = await app.database.clientVisibleMessageHistoryPage({
          conversationId: seeded.conversationId,
          beforeMessageSeq: oldestMsg ? String(oldestMsg.message_seq) : String(seeded.messageCount),
          beforeId: oldestMsg ? String(oldestMsg.id) : `${seeded.conversationId}-mm-${turns}`,
          limit: 50
        });
        pageMessages = olderPage.records?.Message?.length ?? 0;

        // 4. Hydrate message bodies for the visible window (simulating panel render)
        const contentIds = [...new Set(windowMsgs.slice(-40).map((m) => m.content_object_id).filter(Boolean))];
        if (contentIds.length > 0) {
          const metaRows = (await app.database.snapshot(
            contentIds.map((id) => ctx.repo('ContentObject').get(id))
          )).snapshot.filter(Boolean);
          const bufs = await app.contentStore.readMany(metaRows);
          bodyBytesRead = bufs.reduce((s, b) => s + b.byteLength, 0);
        }
      } finally {
        const wallMs = performance.now() - t0;
        const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(`load-${i}`);
        const afterInspect = app ? await app.database.inspect().catch(() => null) : null;
        const afterCasCache = app ? app.contentStore.inspectReadCache() : null;
        detach();
        if (feedConn && app) app.runtime.clientFeed.disconnect(feedConn.sessionId);
        if (app) await app.close();

        const analyzed = mergeAndAnalyzeSample(ctx, {
          wallMs: round(wallMs),
          rawBuckets,
          metricEvents: collector.snapshot().events,
          inspectDelta: computeInspectDelta(null, afterInspect),
          casCacheDelta: computeCasCacheDelta(null, afterCasCache),
          dbPath,
          packedCasPath,
          extra: { turns, snapshotBytes, historyEntries, olderPageMessages: pageMessages, hydratedBodyBytes: bodyBytesRead }
        }, explainCache);
        analyzedSamples.push(analyzed);
      }
    }
    return summarizeScenario(
      'long-conv-load',
      `Cold open + feed connect + sidebar 50 + backward page + 40-msg body hydrate (${turns} turns / ${seeded.messageCount} msgs)`,
      analyzedSamples
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario (c): Active Turn streaming (200 deltas + 5 tool calls + feed attached)
// ===========================================================================
async function scenarioActiveStreaming(ctx, { samples, deltas }) {
  const explainCache = new Map();
  const analyzedSamples = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-stream-${i}-`));
    const runtimeRoot = path.join(dir, 'runtime');
    const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(authority);

    const provider = {
      providerId: 'bench-provider',
      async sendFullRequest(request, controls) {
        const roundNum = Number(request.recipe?.round ?? 1);
        let seq = 0;
        if (roundNum === 1) {
          // Stream half the deltas as thought + text, then emit 5 tool calls (3 parallel readonly + 2 sequential)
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
                { id: `call-r1-${i}`, functionCall: { name: 'bench_read', args: { file: 'a.ts', scheduling: 'parallel' } } },
                { id: `call-r2-${i}`, functionCall: { name: 'bench_read', args: { file: 'b.ts', scheduling: 'parallel' } } },
                { id: `call-r3-${i}`, functionCall: { name: 'bench_read', args: { file: 'c.ts', scheduling: 'parallel' } } },
                { id: `call-w1-${i}`, functionCall: { name: 'bench_write', args: { note: 'step1' } } },
                { id: `call-w2-${i}`, functionCall: { name: 'bench_write', args: { note: 'step2' } } }
              ]
            },
            usage: { input_tokens: 1500, output_tokens: 400, total_tokens: 1900 }
          });
          return;
        }
        // Round 2: stream remaining deltas and finish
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
        await controls.onEvent({
          kind: 'completed',
          streamSeq: String(++seq),
          content: { role: 'model', parts: [{ text: finalText }] },
          usage: { input_tokens: 2200, output_tokens: 600, total_tokens: 2800 }
        });
      }
    };

    let app;
    let feed1;
    let feed2;
    try {
      app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { provider, holdRuntimeConvergence: true }));
      const convId = `stream-conv-${i}`;
      const now = new Date().toISOString();
      await app.database.transaction([
        ctx.repo('Conversation').insert({ id: convId, title: 'Stream bench', status: 'active', created_at: now, updated_at: now }),
        ctx.emptyConversationContextHandleStateStep(convId, now),
        ctx.repo('AgentConversationLink').insert({ id: `${convId}-agent`, conversation_id: convId, agent_id: 'agent-main', role: 'default', created_at: now, updated_at: now })
      ]);

      // Attach 2 Client Feed subscribers (simulating main panel + sidebar/secondary)
      let feedFrames = 0;
      const onFrame = (connRef) => (frame) => {
        feedFrames += 1;
        if (connRef.current) {
          app.runtime.clientFeed.acknowledge({
            sessionId: connRef.current.sessionId,
            hostBootId: connRef.current.hostBootId,
            messageSeq: frame.messageSeq
          });
        }
      };
      const ref1 = { current: null };
      const ref2 = { current: null };
      feed1 = await app.runtime.clientFeed.connect({ activeConversationId: convId, send: onFrame(ref1) });
      ref1.current = feed1;
      feed2 = await app.runtime.clientFeed.connect({ activeConversationId: null, send: onFrame(ref2) });
      ref2.current = feed2;

      const raw = await measureWindow(ctx, {
        windowId: `stream-${i}`,
        runtimeRoot,
        app,
        async run() {
          const framesBefore = feedFrames;
          const outcome = await app.agentLoop.runInput({
            source: { kind: 'command', key: `stream-input-${i}` },
            conversationId: convId,
            leaseOwnerId: `stream-owner-${i}`,
            hostBootId: app.database.hostBootId,
            leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            content: 'Execute multi-tool streaming turn.'
          });
          if (outcome.terminalStatus !== 'completed') {
            throw new Error(`Streaming turn ended with ${outcome.terminalStatus}`);
          }
          return { deltas, toolCalls: 5, feedFramesSent: feedFrames - framesBefore };
        }
      });

      const dbPath = app.database.binding.paths.databasePath;
      const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
      app.runtime.clientFeed.disconnect(feed1.sessionId);
      app.runtime.clientFeed.disconnect(feed2.sessionId);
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
    `Active Turn: ${deltas} text/thought deltas + 5 tool calls (3 parallel + 2 seq) with 2 feed subscribers`,
    analyzedSamples
  );
}

// ===========================================================================
// Scenario (d): Multi-turn context assembly & model request preparation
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
      includeChildAgents: 0
    });
    const estimator = new ctx.ReliableContextTokenEstimator(app.database, app.contentStore);

    for (let i = 0; i < samples; i++) {
      const raw = await measureWindow(ctx, {
        windowId: `ctx-${i}`,
        runtimeRoot,
        app,
        async run() {
          // Run 5 consecutive turns on the 200-turn conversation (exercises full context assembly,
          // token estimation, model request recipe creation, CAS reuse, and context head updates).
          const rounds = 5;
          let lastTurnId;
          for (let r = 1; r <= rounds; r++) {
            const outcome = await app.agentLoop.runInput({
              source: { kind: 'command', key: `ctx-s${i}-r${r}` },
              conversationId: seeded.conversationId,
              leaseOwnerId: `ctx-owner-${i}`,
              hostBootId: app.database.hostBootId,
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              content: `Follow-up question sample ${i} round ${r}: verify context reuse.`
            });
            if (outcome.terminalStatus !== 'completed') {
              throw new Error(`Context assembly turn failed: ${outcome.terminalStatus}`);
            }
            lastTurnId = outcome.turnId;
          }
          // Also explicitly exercise token estimation prefix anchor & resumeRequestSequence
          const headRootId = await app.context.currentHeadRootId(seeded.conversationId);
          const materialized = await app.database.materializeContext(headRootId);
          const anchor = await estimator.findObservedPrefix(
            seeded.conversationId,
            materialized.snapshot.records.map((rec) => ({ segmentId: rec.segment.id }))
          );
          const nextSeq = await app.agentLoop.resumeRequestSequence(lastTurnId);
          return {
            baseTurns: turns,
            roundsRun: rounds,
            segmentsInHead: materialized.snapshot.records.length,
            anchorFound: Boolean(anchor),
            nextSeq: nextSeq.toString()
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
      `5 consecutive turns + context materialization + token prefix anchor on ${turns}-turn conversation`,
      analyzedSamples
    );
  } finally {
    if (app) await app.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario (e): Subagent / delivery fan-out & task list updates
// ===========================================================================
async function scenarioSubagentDelivery(ctx, { samples }) {
  const explainCache = new Map();
  const analyzedSamples = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-subagent-${i}-`));
    const runtimeRoot = path.join(dir, 'runtime');
    const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(authority);

    let app;
    let feedConn;
    try {
      app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
      const convId = `subagent-parent-${i}`;
      const now = new Date().toISOString();
      await app.database.transaction([
        ctx.repo('Conversation').insert({ id: convId, title: 'Subagent parent', status: 'active', created_at: now, updated_at: now }),
        ctx.emptyConversationContextHandleStateStep(convId, now),
        ctx.repo('AgentConversationLink').insert({ id: `${convId}-agent`, conversation_id: convId, agent_id: 'agent-main', role: 'default', created_at: now, updated_at: now })
      ]);

      const parentTurn = await app.turns.input({
        source: { kind: 'command', key: `subagent-parent-turn-${i}` },
        conversationId: convId,
        leaseOwnerId: `subagent-owner-${i}`,
        hostBootId: app.database.hostBootId,
        leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        content: 'Coordinate 6 subagents and 10 task updates.'
      });

      const frames = [];
      feedConn = await app.runtime.clientFeed.connect({
        activeConversationId: convId,
        send(frame) {
          frames.push(frame);
          if (feedConn) {
            app.runtime.clientFeed.acknowledge({
              sessionId: feedConn.sessionId,
              hostBootId: feedConn.hostBootId,
              messageSeq: frame.messageSeq
            });
          }
        }
      });
      if (frames[0]) {
        app.runtime.clientFeed.acknowledge({
          sessionId: feedConn.sessionId,
          hostBootId: feedConn.hostBootId,
          messageSeq: frames[0].messageSeq
        });
      }

      const raw = await measureWindow(ctx, {
        windowId: `subagent-${i}`,
        runtimeRoot,
        app,
        async run() {
          const childCount = 6;
          const spawnedChildren = [];
          // 1. Spawn 6 background children + record receipts + reconcile
          for (let c = 1; c <= childCount; c++) {
            const tcId = `sub-spawn-tc-${i}-${c}`;
            await app.runtime.effects.createToolCall({
              source: { kind: 'internal', key: `create:${tcId}` },
              toolCallId: tcId,
              turnId: parentTurn.turnId,
              toolName: 'run_agent',
              arguments: { operation: 'spawn', taskName: `worker-${c}`, prompt: `Investigate shard ${c}` }
            });
            const spawned = await app.runtime.children.spawn({
              sourceToolCallId: tcId,
              childAgentId: 'agent-main',
              modelFallback: { providerConfigId: 'bench-provider', model: 'bench-model' },
              title: `worker-${c}`,
              prompt: `Investigate shard ${c}`,
              completionPolicy: 'background',
              sourceSettlement: 'child_handle',
              leaseOwnerId: `child-owner-${i}-${c}`,
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString()
            });
            await app.runtime.children.claimSpawnDispatch(spawned.effectIntentId);
            const receipt = await app.runtime.children.recordSpawnReceipt({
              sourceKey: `spawn-rcpt-${i}-${c}`,
              attemptId: spawned.attemptId,
              outcome: 'succeeded',
              detail: { adapter: 'bench' }
            });
            await app.runtime.children.reconcileSpawnReceipt(receipt.effectReceiptId);
            await app.database.transaction([
              ctx.repo('ToolCall').update(tcId, { status: 'terminal', updated_at: new Date().toISOString() })
            ]);
            spawnedChildren.push(spawned);
          }

          // 2. Complete all 6 children & observe turn terminal -> routes answer/delivery
          for (let c = 0; c < spawnedChildren.length; c++) {
            const ch = spawnedChildren[c];
            await app.turns.terminal({
              source: { kind: 'internal', key: `child-done-${i}-${c}` },
              turnId: ch.childTurnId,
              terminalStatus: 'completed',
              reason: 'completed'
            });
            await app.runtime.children.observeTurnTerminal(ch.childExecutionId, ch.childTurnId);
          }

          // 3. Read parent runtime status card + perform 10 task list updates + project client task list
          const statusCard = await app.agentLoop.readRuntimeStatusCard(parentTurn.turnId);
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
              turnId: parentTurn.turnId,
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
          const finalSnap = await app.database.clientProjectionSnapshot(convId);
          return {
            childrenSpawned: childCount,
            statusCardChildren: statusCard.statusCard.totalChildCount,
            taskUpdates: 10,
            currentTaskCount: finalSnap.snapshot.activeConversationWindow?.currentTaskList?.items?.length ?? 0
          };
        }
      });

      const dbPath = app.database.binding.paths.databasePath;
      const packedCasPath = path.join(app.database.binding.paths.casRootPath, 'limcode.cas-small.sqlite');
      app.runtime.clientFeed.disconnect(feedConn.sessionId);
      await app.close();
      app = null;

      analyzedSamples.push(mergeAndAnalyzeSample(ctx, { ...raw, dbPath, packedCasPath }, explainCache));
    } finally {
      if (app) await app.close().catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  return summarizeScenario(
    'subagent-delivery',
    '6 background subagents spawn/settle/delivery + parent status card + 10 task-list updates with feed connected',
    analyzedSamples
  );
}

// ===========================================================================
// Scenario (f): Conversation delete / compression / recovery scan
// ===========================================================================
async function scenarioDeleteCompressRecovery(ctx, { samples }) {
  const explainCache = new Map();
  const analyzedSamples = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `limcode-bench-dcr-${i}-`));
    const runtimeRoot = path.join(dir, 'runtime');
    const authority = new ctx.kernel.RootAuthority(() => runtimeRoot);
    await ctx.kernel.initializeEmptyRuntimeRoot(authority);

    // Seed: 50 sidebar conversations + 1 compress target (100 turns) + 1 delete target (50 turns + 4 children) + 2 interrupted active turns
    let seeder = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
    const compSeed = await seedLongConversation(ctx, seeder, {
      conversationId: `compress-target-${i}`,
      turns: 100,
      sidebarCount: 50,
      includeTaskList: false,
      includeChildAgents: 0
    });
    const delSeed = await seedLongConversation(ctx, seeder, {
      conversationId: `delete-target-${i}`,
      turns: 25,
      sidebarCount: 0,
      includeTaskList: true,
      includeChildAgents: 4
    });
    // Create 2 active (interrupted) turns for recovery scan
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
      await globalThis.__limcodeBenchIO.startWindow(`dcr-${i}`, { runtimeRoot });
      const t0 = performance.now();
      let detach = () => {};
      let subTimings = {};
      try {
        // (f1) Cold reopen + full recovery scan
        const tRec0 = performance.now();
        app = await ctx.kernel.ReliableKernelApplication.open(authority, createDeps(ctx, { holdRuntimeConvergence: true }));
        detach = app.database.attachPerformanceMetrics(collector);
        const recReport = await app.recover();
        subTimings.recoveryMs = round(performance.now() - tRec0);
        subTimings.phaseDCount = recReport.phaseD.length;
        subTimings.phaseFCount = recReport.phaseF.length;

        // (f2) Context compression commit on 100-turn conversation (compress first 160 of 200 segments)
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

        // (f3) Stop & delete parent conversation + 4 child conversations + 50+ messages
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
        subTimings.deleteMs = round(performance.now() - tDel0);
        subTimings.deletedConversations = delResult.deletedConversationIds.length;
      } finally {
        const wallMs = performance.now() - t0;
        const rawBuckets = await globalThis.__limcodeBenchIO.stopWindow(`dcr-${i}`);
        const afterInspect = app ? await app.database.inspect().catch(() => null) : null;
        const afterCasCache = app ? app.contentStore.inspectReadCache() : null;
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
    'Cold recovery scan (50 convs + 2 interrupted) + 160-seg compression commit + subtree delete (parent + 4 children + 50 msgs)',
    analyzedSamples
  );
}

// ===========================================================================
// Scenario (g): Config Authority Burst (200 conv links, 20 read bursts + 10 scoped writes)
// ===========================================================================
async function scenarioConfigAuthorityBurst(ctx, { samples }) {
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
    const paths = createVscodeStoragePaths(BenchUri.file(configRoot));
    const authority = new VscodeConfigurationAuthority(() => paths, undefined, []);

    const saveGlobal = async (section, settings) => {
      const current = await authority.loadGlobalSettings(section);
      return authority.saveGlobalSettings(section, settings, current.revision);
    };

    // Seed 3 provider configs, 2 compression configs, 2 MCP servers, 1 work environment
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
      uri: BenchUri.file(workspaceDir).toString(),
      rootPath: workspaceDir,
      displayPath: workspaceDir,
      createdAt: 1,
      updatedAt: 1
    });

    // Seed 200 conversation modelProfileScopeLinks + modelProfiles + conversationWorkEnvironmentLinks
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
    await saveRecordStore(
      paths.modelProfilesRootUri, paths.modelProfilesIndexUri, modelProfiles, 'modelProfile', (r) => r.name, { pruneMissing: true }
    );
    await saveRecordStore(
      paths.modelProfileScopeLinksRootUri, paths.modelProfileScopeLinksIndexUri, modelProfileLinks, 'link', (r) => r.id, { pruneMissing: true }
    );
    await saveRecordStore(
      paths.conversationWorkEnvironmentLinksRootUri, paths.conversationWorkEnvironmentLinksIndexUri, workEnvLinks, 'link', (r) => r.id, { pruneMissing: true }
    );

    const targetModel = { providerConfigId: 'bench-provider-1', provider: 'openai-compatible', model: 'gpt-4o' };
    const capture = authority.mutations.captureModelProfileRoot();

    for (let i = 0; i < samples; i++) {
      const raw = await measureWindow(ctx, {
        windowId: `cfg-${i}`,
        runtimeRoot: configRoot,
        workspaceRoot: workspaceDir,
        app: null,
        async run() {
          // 20 consecutive read bursts
          for (let r = 1; r <= 20; r++) {
            const cid = `cfg-conv-${String((r % convCount) + 1).padStart(3, '0')}`;
            await authority.loadRequestGenerationSettings(targetModel, cid);
            await authority.loadRequestCompressionSettings(targetModel);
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
          // 10 scoped config writes (5 model profiles + 5 work environment links)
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
          return { seededConversations: convCount, readBursts: 20, scopedWrites: 10 };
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
    Module._load = origLoad;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ===========================================================================
// Scenario (h): CAS Transfer / Merge (100 small <=4KB + 10 medium 32KB objects)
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

      // Seed 100 small (2KB–4KB -> packed CAS) + 10 medium (32KB -> loose CAS) distinct objects
      const inputs = [];
      for (let s = 0; s < 100; s++) {
        inputs.push({
          content: pseudoText(i * 1000 + s + 1, 2048 + (s % 5) * 512),
          contentType: 'application/vnd.limcode.message+json'
        });
      }
      for (let m = 0; m < 10; m++) {
        inputs.push({
          content: pseudoText(i * 1000 + 500 + m, 32 * 1024),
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
        async run() {
          const session = await LocalCasTransferSession.open(srcDb.binding, dstDb.binding, {
            verified: new Map(),
            sourceAccess: srcDb.casAccess,
            targetAccess: dstDb.casAccess
          });
          let needCopyCount = 0;
          const outcomes = {};
          try {
            for (const obj of objects) {
              if (await session.needsCopy(obj)) needCopyCount += 1;
            }
            for (const obj of objects) {
              const res = await session.transfer(obj);
              outcomes[res] = (outcomes[res] ?? 0) + 1;
            }
            await session.finish();
          } finally {
            await session.close();
          }
          return { smallObjects: 100, mediumObjects: 10, needCopyCount, outcomes };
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
    'LocalCasTransferSession needsCopy + transfer + finish for 100 small (<=4KB) + 10 medium (32KB) CAS objects',
    analyzedSamples
  );
}

// ===========================================================================
// Formatting & Comparison Tables
// ===========================================================================
function printSummaryTable(report) {
  const lines = [];
  lines.push(`\n## Backend IO & Performance Benchmark (${report.node}, ${report.platform})`);
  lines.push(`Total benchmark wall time: ${(report.totalWallMs / 1000).toFixed(1)}s | Samples: ${report.config.samples}\n`);
  lines.push('| Scenario | Wall p50 / p95 (ms) | SQL Stmts (R/W) | Rows Ret/Mut | FULL_SCAN (est rows) | DB IPC | CAS-P IPC | CAS Read/Write (KB) | SHA256 (KB) | FS Ops |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');

  for (const [name, sc] of Object.entries(report.scenarios)) {
    const r = sc.representative;
    const casReadCalls = r.cas.physicalLooseReads + r.cas.physicalPackedReadHits;
    const casReadKB = round((r.cas.physicalLooseReadBytes + r.cas.physicalPackedReadBytes) / 1024);
    const casWriteCalls = r.cas.physicalLooseWrites + r.cas.physicalPackedWriteEntries;
    const casWriteKB = round((r.cas.physicalLooseWriteBytes + r.cas.physicalPackedWriteBytes) / 1024);
    const shaKB = round(r.sha256.bytes / 1024);
    lines.push(
      `| ${name} | ${sc.wallMs.p50} / ${sc.wallMs.p95} | ${r.sqlite.totalExecs} (${r.sqlite.readExecs}/${r.sqlite.writeExecs}) | ${r.sqlite.rowsReturned}/${r.sqlite.rowsMutated} | ${r.sqlite.fullScanExecs} (${r.sqlite.estimatedFullScanRows}) | ${r.ipc.dbWorkerTotal} | ${r.ipc.packedCasWorkerTotal} | ${casReadCalls}r/${casWriteCalls}w (${casReadKB}/${casWriteKB}) | ${r.sha256.calls} (${shaKB}) | ${r.fs.runtimeOps} (${r.fs.totalOps} tot) |`
    );
  }

  lines.push('\n### Per-Scenario Hotspots (Representative Median Sample)');
  for (const [name, sc] of Object.entries(report.scenarios)) {
    const r = sc.representative;
    lines.push(`\n#### ${name} — ${sc.description}`);
    lines.push(`- **Wall**: min=${sc.wallMs.min}ms p50=${sc.wallMs.p50}ms p95=${sc.wallMs.p95}ms max=${sc.wallMs.max}ms | **Extra**: ${JSON.stringify(r.extra)}`);
    lines.push(`- **DB IPC (${r.ipc.dbWorkerTotal})**: ${formatTopCounts(r.ipc.dbWorkerByKind, 8)}`);
    const topDomains = Object.entries(r.ipc.dbWorkerDomains || {})
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 8)
      .map(([k, v]) => v.sampleCaller ? `${k}:${v.count}[${v.sampleCaller}]` : `${k}:${v.count}`);
    if (topDomains.length > 0) {
      lines.push(`- **Top DB IPC Domains**: ${topDomains.join(', ')}`);
    }
    lines.push(`- **Runtime Timings**: workerExec=${r.ipc.runtimeMetrics.workerExecuteMs}ms queueWait=${r.ipc.runtimeMetrics.workerQueueWaitMs}ms writeLockHold=${r.ipc.runtimeMetrics.writeLockHoldMs}ms rootValidate=${r.ipc.runtimeMetrics.rootValidateCount} (${r.ipc.runtimeMetrics.rootValidateMs}ms) commitListeners=${r.ipc.runtimeMetrics.commitListenerCount} (${r.ipc.runtimeMetrics.commitListenerMs}ms)`);
    lines.push(`- **CAS**: logicalReads=${r.cas.logicalReadCalls} (${r.cas.logicalReadObjects} objs, ${round(r.cas.logicalReadBytes / 1024)}KB) | physicalLoose=${r.cas.physicalLooseReads}r/${r.cas.physicalLooseWrites}w | physicalPacked=${r.cas.physicalPackedReads}r(${r.cas.physicalPackedReadHits} hits)/${r.cas.physicalPackedWriteEntries}w | verify=${r.cas.verifyCalls} | cacheHits/Misses=${r.casCacheDelta?.hits ?? '-'}/${r.casCacheDelta?.misses ?? '-'}`);
    lines.push(`- **FS Ops (${r.fs.runtimeOps} runtime / ${r.fs.totalOps} total)**: byCategory=${JSON.stringify(r.fs.byCategory)} | byOp=${JSON.stringify(r.fs.byOp)}`);
    if (r.sqlite.fullScans.length > 0) {
      lines.push(`- **FULL_SCAN Offenders (${r.sqlite.fullScanExecs} execs, ~${r.sqlite.estimatedFullScanRows} rows)**:`);
      for (const fsItem of r.sqlite.fullScans.slice(0, 8)) {
        lines.push(`  - [${fsItem.db}] x${fsItem.execCount} (tblRows=${fsItem.scannedTableRows}, est=${fsItem.estimatedRowsScanned}, ${fsItem.execMs}ms) \`${fsItem.sql}\` | plan: ${fsItem.plan}`);
      }
    } else {
      lines.push(`- **FULL_SCAN Offenders**: none`);
    }
    lines.push(`- **Top SQL by Exec Count**:`);
    for (const st of r.sqlite.topByExec.slice(0, 5)) {
      lines.push(`  - [${st.db}/${st.method}/${st.planKind}] x${st.execCount} (ret=${st.rowsReturned}, mut=${st.rowsMutated}, ${st.execMs}ms) \`${st.sql}\``);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printComparisonTable(baseline, current) {
  const lines = [];
  lines.push('\n## Comparison vs Baseline');
  lines.push('| Scenario | Wall p50 | SQL Stmts | FULL_SCANs | DB IPC | CAS-P IPC | CAS Phys R+W | SHA256 | FS Ops |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const name of Object.keys(current.scenarios)) {
    const b = baseline.scenarios?.[name];
    const c = current.scenarios[name];
    if (!b) continue;
    const br = b.representative;
    const cr = c.representative;
    const bCas = br.cas.physicalLooseReads + br.cas.physicalPackedReadHits + br.cas.physicalLooseWrites + br.cas.physicalPackedWriteEntries;
    const cCas = cr.cas.physicalLooseReads + cr.cas.physicalPackedReadHits + cr.cas.physicalLooseWrites + cr.cas.physicalPackedWriteEntries;
    lines.push(
      `| ${name} | ${fmtDelta(b.wallMs.p50, c.wallMs.p50, 'ms')} | ${fmtDelta(br.sqlite.totalExecs, cr.sqlite.totalExecs)} | ${fmtDelta(br.sqlite.fullScanExecs, cr.sqlite.fullScanExecs)} | ${fmtDelta(br.ipc.dbWorkerTotal, cr.ipc.dbWorkerTotal)} | ${fmtDelta(br.ipc.packedCasWorkerTotal, cr.ipc.packedCasWorkerTotal)} | ${fmtDelta(bCas, cCas)} | ${fmtDelta(br.sha256.calls, cr.sha256.calls)} | ${fmtDelta(br.fs.runtimeOps ?? br.fs.totalOps, cr.fs.runtimeOps ?? cr.fs.totalOps)} |`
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

function formatTopCounts(obj, limit) {
  return Object.entries(obj)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, limit)
    .map(([k, v]) => `${k}:${v.count}(${v.totalMs}ms)`)
    .join(', ') || 'none';
}

// ===========================================================================
// Small utilities
// ===========================================================================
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
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (r) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * r) - 1))];
  return {
    min: round(sorted[0]),
    p50: round(pick(0.5)),
    p95: round(pick(0.95)),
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
