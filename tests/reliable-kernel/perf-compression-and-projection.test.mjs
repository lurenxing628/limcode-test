import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { projectionDatabase, projection } from './ui-history-fixture.mjs';
import { createBehaviorRuntime } from './fixtures/runtime-behavior-fixture.mjs';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const load = (file) => require(path.join(compiled, file));

const kernel = load('backend/reliableKernel/index.js');
const {
  createLlmProviderCapability,
  planCompressionSummaryCalls
} = load('backend/capabilities/llmProvider.js');
const {
  projectSummaryModelSegments,
  projectSummaryModelWindow,
  withSummaryDispatchRefs
} = load('backend/reliableKernel/modelFacingContextProjection.js');
const { estimateTextTokens, estimateJsonTokens } = load('backend/reliableKernel/modelTokenEstimator.js');
const { applyReliableKernelDataMessage, createEmptyReliableKernelClientState } = load('shared/reliableKernelClientFeed.js');
const { toStructuredClonePlainData } = load('shared/plainData.js');
const { sliceTextFile, READ_SLICE_MAX_BYTES } = load('backend/capabilities/textFileSlice.js');

function summaryProviderSettings(baseUrl, contextWindowTokens = 65_536) {
  return {
    id: 'perf-summary-provider',
    name: 'Perf Summary Provider',
    provider: 'openai-compatible',
    baseUrl,
    model: 'summary-model',
    models: [{ id: 'summary-model', name: 'summary-model' }],
    apiKey: 'dummy-key',
    toolCallFormat: 'function-call',
    openaiResponsesTransport: 'http',
    stream: false,
    retryOnError: false,
    retryForceAllErrors: false,
    retryMaxAttempts: 0,
    retryDelaySeconds: 0,
    enableMultimodalTools: true,
    contextWindowTokens,
    systemPromptPrefix: '',
    promptCache: { enabled: false, mode: 'key', ttl: '30m' },
    modelConfigs: [],
    createdAt: 1,
    updatedAt: 1
  };
}

async function withMockChatServer(responder, run) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    requests.push({ url: req.url, body, text: JSON.stringify(body) });
    const content = await responder(body, requests.length);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `chatcmpl-${requests.length}`,
      object: 'chat.completion',
      created: 1,
      model: 'summary-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    await run(baseUrl, requests);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runCompact(settings, request) {
  const capability = createLlmProviderCapability({
    settings: async () => settings,
    compressionSettings: async () => undefined
  });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Compact timed out')), 10_000);
      capability.compact(request, (event) => {
        if (event.type !== 'llm:compactDone' && event.type !== 'llm:compactError') return;
        clearTimeout(timer);
        resolve(event);
      });
    });
  } finally {
    capability.dispose();
  }
}

test('单窗口容纳旧摘要与新增片段时 segmented_summary 单通完成，不再额外发起二次合并请求', async () => {
  const methodConfig = {
    id: 'seg-single-pass',
    name: '分段摘要单通快径',
    kind: 'segmented_summary',
    trigger: { mode: 'manual' },
    llmSummary: { targetTokens: 1_200, reasoning: { mode: 'provider_default' } },
    createdAt: 1,
    updatedAt: 1
  };
  const request = {
    id: 'compact-single-pass',
    blockId: 'block-single-pass',
    conversationId: 'conv-single-pass',
    methodKind: 'segmented_summary',
    methodConfigSnapshot: methodConfig,
    priorSummaryContents: [{
      role: 'user',
      parts: [{ text: '[Context Summary]\n\n目标\n- 保持旧摘要锚点 OLD_ANCHOR_99\n\n下一步\n- 继续优化查询' }]
    }],
    contents: [{ role: 'user', parts: [{ text: '新增变更 DELTA_MARKER_77' }] }],
    segments: [[{ role: 'user', parts: [{ text: '新增变更 DELTA_MARKER_77' }] }]]
  };

  const plan = planCompressionSummaryCalls(request, { contextWindowTokens: 65_536 });
  assert.deepEqual(plan, { summaryCalls: 1, mergeCalls: 0 });

  await withMockChatServer(
    () => [
      '<analysis>先核对旧摘要与新增记录，确认只需保留最新状态。</analysis>',
      '<summary>',
      'Goal',
      '- Preserve OLD_ANCHOR_99 and apply DELTA_MARKER_77',
      '',
      'Constraints & Key Decisions',
      '- Epoch 7 schema remains frozen',
      '',
      'Work Status',
      '  - In Progress',
      '    - Updating compression single-pass path',
      '',
      'Next Steps',
      '- Run verification suite',
      '</summary>'
    ].join('\n'),
    async (baseUrl, requests) => {
      const settings = summaryProviderSettings(baseUrl, 65_536);
      const event = await runCompact(settings, {
        ...request,
        contents: [
          ...request.contents,
          {
            role: 'model',
            parts: [{
              functionCall: {
                name: 'edit_file',
                args: { filePath: 'backend/capabilities/llmProvider.ts' }
              }
            }]
          }
        ],
        segments: [[
          ...request.contents,
          {
            role: 'model',
            parts: [{
              functionCall: {
                name: 'edit_file',
                args: { filePath: 'backend/capabilities/llmProvider.ts' }
              }
            }]
          }
        ]]
      });
      assert.equal(event.type, 'llm:compactDone');
      assert.equal(requests.length, 1, 'single-window segmented_summary with priorSummary should issue 1 LLM call');
      const outputText = event.payload.result.contents[0].parts[0].text;
      assert.doesNotMatch(outputText, /<analysis>/, '<analysis> scratchpad must be stripped');
      assert.match(outputText, /OLD_ANCHOR_99/);
      assert.match(outputText, /DELTA_MARKER_77/);
      assert.match(outputText, /backend\/capabilities\/llmProvider\.ts/, 'omitted files section should retain touched file paths');
    }
  );
});

test('模型纯拒答文本仍回退到确定性摘要，不把拒答话术写入压缩结果', async () => {
  const methodConfig = {
    id: 'llm-refusal-fallback',
    name: '拒答回退校验',
    kind: 'llm_summary',
    trigger: { mode: 'manual' },
    llmSummary: { targetTokens: 1_000, reasoning: { mode: 'provider_default' } },
    createdAt: 1,
    updatedAt: 1
  };
  await withMockChatServer(
    () => 'Sorry, I cannot assist with summarizing this transcript.',
    async (baseUrl, requests) => {
      const event = await runCompact(summaryProviderSettings(baseUrl), {
        id: 'compact-refusal',
        blockId: 'block-refusal',
        conversationId: 'conv-refusal',
        methodKind: 'llm_summary',
        methodConfigSnapshot: methodConfig,
        contents: [{ role: 'user', parts: [{ text: '必须保留 EXACT_FALLBACK_FACT_404' }] }]
      });
      assert.equal(event.type, 'llm:compactDone');
      assert.equal(requests.length, 1);
      const outputText = event.payload.result.contents[0].parts[0].text;
      assert.doesNotMatch(outputText, /Sorry, I cannot assist/);
      assert.match(outputText, /EXACT_FALLBACK_FACT_404/);
    }
  );
});

test('摘要窗口对远期普通工具输出分级瘦身并消除双重转义，同时保留 dispatchRef、skills 与近端工具完整度', () => {
  const largePayload = Array.from({ length: 400 }, (_, i) => `line-${i}: const value_${i} = "${'x'.repeat(30)}";`).join('\n');
  const buildExchange = (turnIndex, toolName = 'grep') => {
    const callContent = withSummaryDispatchRefs([{
      role: 'model',
      parts: [{
        id: `call-${turnIndex}`,
        functionCall: { name: toolName, args: { query: `pattern_${turnIndex}`, context: largePayload } }
      }]
    }], { kind: 'context_segment', id: `seg-call-${turnIndex}` });
    const resultContent = withSummaryDispatchRefs([{
      role: 'user',
      parts: [{
        id: `call-${turnIndex}`,
        functionResponse: {
          name: toolName,
          response: { status: 'succeeded', matches: largePayload }
        }
      }]
    }], { kind: 'tool_call', id: `tool-${turnIndex}` });
    return [...callContent, ...resultContent];
  };

  const segments = [
    buildExchange(1, 'grep'),
    buildExchange(2, 'skills'),
    buildExchange(3, 'grep'),
    buildExchange(4, 'grep'),
    buildExchange(5, 'grep')
  ];
  const projected = projectSummaryModelSegments(segments);
  assert.deepEqual(projected.window.contents, projectSummaryModelWindow(segments.flat()).contents);

  const descriptors = projected.window.contents.flatMap((content) =>
    content.parts.map((part) => JSON.parse(part.text))
  );
  const oldGrepResult = descriptors.find((d) => d.kind === 'historical_tool_result' && d.callId === 'call-1');
  const skillResult = descriptors.find((d) => d.kind === 'historical_tool_result' && d.callId === 'call-2');
  const recentGrepResult = descriptors.find((d) => d.kind === 'historical_tool_result' && d.callId === 'call-5');

  assert.ok(oldGrepResult && /^D[\da-f]{64}$/.test(oldGrepResult.dispatchRef));
  assert.ok(skillResult && /^D[\da-f]{64}$/.test(skillResult.dispatchRef));
  assert.ok(recentGrepResult && /^D[\da-f]{64}$/.test(recentGrepResult.dispatchRef));

  assert.equal(typeof oldGrepResult.result, 'object');
  assert.equal(oldGrepResult.result.truncated, true);
  assert.equal(typeof oldGrepResult.result.preview, 'string');
  assert.equal(oldGrepResult.result.preview.includes('\\"truncated\\":true'), false, 'must not double-wrap truncated preview JSON');

  const oldTokens = estimateTextTokens(JSON.stringify(oldGrepResult.result));
  const skillTokens = estimateTextTokens(JSON.stringify(skillResult.result));
  const recentTokens = estimateTextTokens(JSON.stringify(recentGrepResult.result));
  assert.ok(oldTokens <= 550, `expected old grep result <= 550 tokens, got ${oldTokens}`);
  assert.ok(skillTokens > oldTokens * 2, `expected skills result (${skillTokens}) to keep full budget over old tool (${oldTokens})`);
  assert.ok(recentTokens > oldTokens * 2, `expected recent tool result (${recentTokens}) to keep richer detail over old tool (${oldTokens})`);
});

test('BoundedClientFeed 跨 210 轮命令收据与主回合滚动淘汰，不触发 commit_scope 全量快照风暴', async (t) => {
  const fixture = await createBehaviorRuntime('feed-turn-receipt-rollover');
  t.after(() => fixture.close());
  const scope = await fixture.scope('rollover-conv');
  const database = fixture.app.database;
  const repo = (domain) => kernel.DOMAIN_REPOSITORIES.domain(domain);
  const frames = [];
  let clientState = createEmptyReliableKernelClientState();

  const feed = new kernel.BoundedClientFeed(database);
  t.after(() => feed.close());
  const connection = await feed.connect({
    activeConversationId: scope.id,
    send: (frame) => {
      frames.push(frame);
      const applied = applyReliableKernelDataMessage(clientState, frame);
      assert.equal(applied.snapshotRequired, false);
      clientState = applied.state;
      setImmediate(() => {
        try {
          feed.acknowledge(applied.ack);
        } catch {
          // Ignore acknowledgements after test teardown.
        }
      });
    }
  });

  const body = await fixture.app.contentStore.ingest(
    database,
    JSON.stringify({ role: 'user', parts: [{ text: 'rollover message' }] }),
    'application/vnd.limcode.message+json'
  );

  for (let i = 1; i <= 210; i += 1) {
    const ts = new Date(Date.UTC(2026, 10, 18, 0, 0, i)).toISOString();
    const pad = String(i).padStart(4, '0');
    const turnId = `turn-${pad}`;
    const msgId = `msg-${pad}`;
    const revId = `rev-${pad}`;
    await database.transaction([
      repo('CommandReceipt').insert({
        id: `cmd-receipt-${pad}`,
        source_kind: 'command',
        source_key: `cmd-${pad}`,
        conversation_id: scope.id,
        turn_id: turnId,
        created_at: ts
      }),
      repo('Turn').insert({
        id: turnId,
        conversation_id: scope.id,
        status: 'terminated',
        created_at: ts,
        updated_at: ts,
        terminal_at: ts
      }),
      repo('TurnTermination').insert({
        id: `term-${pad}`,
        turn_id: turnId,
        terminal_status: 'completed',
        reason: 'done',
        created_at: ts
      }),
      repo('Message').insert({ id: msgId, created_at: ts, updated_at: ts, deleted_at: null }),
      repo('MessageRevision').insert({
        id: revId,
        message_id: msgId,
        revision_seq: 1n,
        role: 'user',
        content_object_id: body.id,
        created_at: ts
      }),
      repo('MessageCurrentRevisionLink').insert({
        id: `cur-${pad}`,
        message_id: msgId,
        revision_id: revId,
        updated_at: ts
      }),
      repo('MessagePartOfConversation').insert({
        id: `mem-${pad}`,
        conversation_id: scope.id,
        message_id: msgId,
        message_seq: BigInt(i),
        created_at: ts
      }),
      repo('MessageTurnLink').insert({
        id: `mtl-${pad}`,
        message_id: msgId,
        turn_id: turnId,
        role: 'input',
        created_at: ts
      })
    ]);
    await new Promise((resolve) => setImmediate(resolve));
  }

  const deadline = Date.now() + 5_000;
  while (feed.inspectSession(connection.sessionId).inflightMessageSeq !== null || feed.inspectSession(connection.sessionId).queuedBatches > 0) {
    if (Date.now() > deadline) throw new Error('Client feed did not drain in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const snapshotFrames = frames.filter((frame) => frame.type === 'reliable-kernel.snapshot');
  assert.equal(snapshotFrames.length, 1, 'must not trigger commit_scope full snapshots past 200 turns/receipts');
  const sessionView = feed.inspectSession(connection.sessionId);
  assert.ok(sessionView.maxMaterializedRecordsPerType <= 200, `expected max <= 200, got ${sessionView.maxMaterializedRecordsPerType}`);
  assert.equal(Object.keys(clientState.records.ConversationCommandReceipt ?? {}).length, 200);
  assert.equal(Object.keys(clientState.records.Turn ?? {}).length, 200);
  assert.equal(Object.keys(clientState.records.Message ?? {}).length, 200);
});

test('BoundedClientFeed 在 200 消息窗口含 >200 Process 或基线超 200 的根域时不陷入 commit_scope 全量快照风暴', async (t) => {
  const fixture = await createBehaviorRuntime('feed-process-baseline-no-storm');
  t.after(() => fixture.close());
  const scope = await fixture.scope('process-storm-conv');
  const database = fixture.app.database;
  const repo = (domain) => kernel.DOMAIN_REPOSITORIES.domain(domain);

  const msgBody = await fixture.app.contentStore.ingest(
    database,
    JSON.stringify({ role: 'model', parts: [{ text: 'ran bash commands' }] }),
    'application/vnd.limcode.message+json'
  );
  const argsBody = await fixture.app.contentStore.ingest(
    database,
    JSON.stringify({ command: 'echo ok' }),
    'application/json'
  );
  const reqBody = await fixture.app.contentStore.ingest(
    database,
    JSON.stringify({}),
    'application/json'
  );

  // 1) Seed 1 Turn + 1 Message + 1 ModelRequest + 205 completed Process records in the live window.
  const baseTs = '2026-11-28T00:00:00.000Z';
  const seedSteps = [
    repo('Turn').insert({
      id: 'turn-seed',
      conversation_id: scope.id,
      status: 'terminated',
      created_at: baseTs,
      updated_at: baseTs,
      terminal_at: baseTs
    }),
    repo('TurnTermination').insert({
      id: 'term-seed',
      turn_id: 'turn-seed',
      terminal_status: 'completed',
      reason: 'done',
      created_at: baseTs
    }),
    repo('Message').insert({ id: 'msg-seed', created_at: baseTs, updated_at: baseTs, deleted_at: null }),
    repo('MessageRevision').insert({
      id: 'rev-seed',
      message_id: 'msg-seed',
      revision_seq: 1n,
      role: 'model',
      content_object_id: msgBody.id,
      created_at: baseTs
    }),
    repo('MessageCurrentRevisionLink').insert({
      id: 'cur-seed',
      message_id: 'msg-seed',
      revision_id: 'rev-seed',
      updated_at: baseTs
    }),
    repo('MessagePartOfConversation').insert({
      id: 'mem-seed',
      conversation_id: scope.id,
      message_id: 'msg-seed',
      message_seq: 200n,
      created_at: baseTs
    }),
    repo('MessageTurnLink').insert({
      id: 'mtl-seed',
      message_id: 'msg-seed',
      turn_id: 'turn-seed',
      role: 'output',
      created_at: baseTs
    }),
    repo('AuthoritySnapshot').insert({
      id: 'auth-seed',
      turn_id: 'turn-seed',
      content_object_id: reqBody.id,
      created_at: baseTs
    }),
    repo('ModelRequest').insert({
      id: 'req-seed',
      turn_id: 'turn-seed',
      request_seq: 1n,
      status: 'prepared',
      terminal_state: null,
      provider_id: 'openai',
      model_id: 'test-model',
      context_window_tokens: 128000n,
      compression_threshold_tokens: 100000n,
      estimated_context_tokens: 1000n,
      authority_snapshot_id: 'auth-seed',
      settings_snapshot_object_id: null,
      recipe_object_id: reqBody.id,
      usage_json: null,
      stream_stats_json: { attemptSeq: '1', socketGeneration: '0', retryReason: null },
      created_at: baseTs,
      updated_at: baseTs
    }),
    repo('Operation').insert({
      id: 'op-seed',
      owner_kind: 'model_request',
      owner_id: 'req-seed',
      operation_seq: 1n,
      tool_call_id: null,
      status: 'pending',
      created_at: baseTs,
      updated_at: baseTs
    }),
    repo('Attempt').insert({
      id: 'att-seed',
      operation_id: 'op-seed',
      attempt_seq: 1n,
      status: 'pending',
      created_at: baseTs,
      updated_at: baseTs,
      completed_at: null
    }),
    repo('ModelRequestMessageLink').insert({
      id: 'mrml-seed',
      model_request_id: 'req-seed',
      message_id: 'msg-seed',
      created_at: baseTs
    })
  ];
  for (let i = 1; i <= 199; i += 1) {
    const pad = String(i).padStart(4, '0');
    const ts = new Date(Date.UTC(2026, 10, 27, 23, 0, i)).toISOString();
    seedSteps.push(
      repo('Turn').insert({
        id: `turn-hist-${pad}`,
        conversation_id: scope.id,
        status: 'terminated',
        created_at: ts,
        updated_at: ts,
        terminal_at: ts
      }),
      repo('TurnTermination').insert({
        id: `term-hist-${pad}`,
        turn_id: `turn-hist-${pad}`,
        terminal_status: 'completed',
        reason: 'done',
        created_at: ts
      })
    );
    // Keep the oldest 2 parent turns unreferenced so evictOverflowLeafAndTurnWindows drops Turn
    // from 205 -> 203 on the first commit, letting us verify snapshotBaselineCounts ratchets down.
    if (i > 2) {
      seedSteps.push(
        repo('Message').insert({ id: `msg-hist-${pad}`, created_at: ts, updated_at: ts, deleted_at: null }),
        repo('MessageRevision').insert({
          id: `rev-hist-${pad}`,
          message_id: `msg-hist-${pad}`,
          revision_seq: 1n,
          role: 'model',
          content_object_id: msgBody.id,
          created_at: ts
        }),
        repo('MessageCurrentRevisionLink').insert({
          id: `cur-hist-${pad}`,
          message_id: `msg-hist-${pad}`,
          revision_id: `rev-hist-${pad}`,
          updated_at: ts
        }),
        repo('MessagePartOfConversation').insert({
          id: `mem-hist-${pad}`,
          conversation_id: scope.id,
          message_id: `msg-hist-${pad}`,
          message_seq: BigInt(i),
          created_at: ts
        }),
        repo('MessageTurnLink').insert({
          id: `mtl-hist-${pad}`,
          message_id: `msg-hist-${pad}`,
          turn_id: `turn-hist-${pad}`,
          role: 'output',
          created_at: ts
        })
      );
    }
  }
  for (let i = 1; i <= 205; i += 1) {
    const pad = String(i).padStart(4, '0');
    const ts = new Date(Date.UTC(2026, 10, 28, 0, 0, i)).toISOString();
    seedSteps.push(
      repo('ToolCall').insert({
        id: `tc-${pad}`,
        turn_id: 'turn-seed',
        call_seq: BigInt(i),
        tool_name: 'bash',
        status: 'terminal',
        arguments_object_id: argsBody.id,
        created_at: ts,
        updated_at: ts
      }),
      repo('ToolCallSourceLink').insert({
        id: `tcsl-${pad}`,
        tool_call_id: `tc-${pad}`,
        model_request_id: 'req-seed',
        message_id: 'msg-seed',
        provider_call_id: `call-${pad}`,
        provider_ordinal: BigInt(i - 1),
        batch_id: 'batch-seed',
        batch_ordinal: BigInt(i - 1),
        thought_signature: null,
        created_at: ts
      }),
      repo('Process').insert({
        id: `proc-${pad}`,
        status: 'exited',
        wrapper_nonce: `nonce-${pad}`,
        wrapper_pid: BigInt(1000 + i),
        child_pid: BigInt(2000 + i),
        process_group_id: null,
        start_fingerprint: `fp-${pad}`,
        command_digest: `digest-${pad}`,
        spool_locator: `spool-${pad}`,
        retained_bytes: 0n,
        retained_chunks: 0n,
        dropped_bytes: 0n,
        truncated: 0n,
        started_at: ts,
        updated_at: ts,
        completed_at: ts
      }),
      repo('ProcessOriginLink').insert({
        id: `pol-${pad}`,
        process_id: `proc-${pad}`,
        tool_call_id: `tc-${pad}`,
        created_at: ts
      })
    );
  }
  for (let i = 1; i <= 5; i += 1) {
    const pad = String(i).padStart(4, '0');
    const ts = new Date(Date.UTC(2026, 10, 28, 0, 4, i)).toISOString();
    const childScope = await fixture.scope(`process-storm-child-${i}`);
    seedSteps.push(
      repo('ChildExecution').insert({
        id: `ce-${pad}`,
        child_conversation_id: childScope.id,
        status: 'running',
        created_at: ts,
        updated_at: ts
      }),
      repo('ChildExecutionParentLink').insert({
        id: `cepl-${pad}`,
        child_execution_id: `ce-${pad}`,
        source_tool_call_id: `tc-${pad}`,
        parent_child_execution_id: null,
        parent_turn_id: 'turn-seed',
        created_at: ts
      }),
      repo('Turn').insert({
        id: `child-turn-${pad}`,
        conversation_id: childScope.id,
        status: 'terminated',
        created_at: ts,
        updated_at: ts,
        terminal_at: ts
      }),
      repo('TurnTermination').insert({
        id: `child-term-${pad}`,
        turn_id: `child-turn-${pad}`,
        terminal_status: 'completed',
        reason: 'done',
        created_at: ts
      }),
      repo('ChildExecutionTurnLink').insert({
        id: `cetl-${pad}`,
        child_execution_id: `ce-${pad}`,
        turn_seq: 1n,
        turn_id: `child-turn-${pad}`,
        created_at: ts
      })
    );
  }
  await database.transaction(seedSteps);

  // 2) Connect feed and verify initial snapshot delivers all 205 processes.
  const frames = [];
  let clientState = createEmptyReliableKernelClientState();
  const feed = new kernel.BoundedClientFeed(database);
  t.after(() => feed.close());
  const connection = await feed.connect({
    activeConversationId: scope.id,
    send: (frame) => {
      frames.push(frame);
      const applied = applyReliableKernelDataMessage(clientState, frame);
      assert.equal(applied.snapshotRequired, false);
      clientState = applied.state;
      setImmediate(() => {
        try {
          feed.acknowledge(applied.ack);
        } catch {
          // Ignore ack after close.
        }
      });
    }
  });

  // 3) Commit 5 subsequent updates (including new Process #206..#210 and ordinary Conversation touches).
  for (let i = 206; i <= 210; i += 1) {
    const pad = String(i).padStart(4, '0');
    const ts = new Date(Date.UTC(2026, 10, 28, 0, 5, i - 200)).toISOString();
    await database.transaction([
      repo('ToolCall').insert({
        id: `tc-${pad}`,
        turn_id: 'turn-seed',
        call_seq: BigInt(i),
        tool_name: 'bash',
        status: 'terminal',
        arguments_object_id: argsBody.id,
        created_at: ts,
        updated_at: ts
      }),
      repo('ToolCallSourceLink').insert({
        id: `tcsl-${pad}`,
        tool_call_id: `tc-${pad}`,
        model_request_id: 'req-seed',
        message_id: 'msg-seed',
        provider_call_id: `call-${pad}`,
        provider_ordinal: BigInt(i - 1),
        batch_id: 'batch-seed',
        batch_ordinal: BigInt(i - 1),
        thought_signature: null,
        created_at: ts
      }),
      repo('Process').insert({
        id: `proc-${pad}`,
        status: 'exited',
        wrapper_nonce: `nonce-${pad}`,
        wrapper_pid: BigInt(1000 + i),
        child_pid: BigInt(2000 + i),
        process_group_id: null,
        start_fingerprint: `fp-${pad}`,
        command_digest: `digest-${pad}`,
        spool_locator: `spool-${pad}`,
        retained_bytes: 0n,
        retained_chunks: 0n,
        dropped_bytes: 0n,
        truncated: 0n,
        started_at: ts,
        updated_at: ts,
        completed_at: ts
      }),
      repo('ProcessOriginLink').insert({
        id: `pol-${pad}`,
        process_id: `proc-${pad}`,
        tool_call_id: `tc-${pad}`,
        created_at: ts
      }),
      repo('Conversation').update(scope.id, { updated_at: ts })
    ]);
    await new Promise((resolve) => setImmediate(resolve));
  }

  const waitFeedDrained = async (predicate = () => true) => {
    const deadline = Date.now() + 5_000;
    while (
      !predicate()
      || feed.inspectSession(connection.sessionId).inflightMessageSeq !== null
      || feed.inspectSession(connection.sessionId).queuedBatches > 0
    ) {
      if (Date.now() > deadline) throw new Error('Client feed did not drain in time');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  await waitFeedDrained(() => Object.keys(clientState.records.Process ?? {}).length === 210);

  assert.equal(
    frames.filter((frame) => frame.type === 'reliable-kernel.snapshot').length,
    1,
    'initial >200 Process & Turn baseline + Process growth must stay incremental without extra snapshots'
  );
  assert.ok(
    frames.filter((frame) => frame.type === 'reliable-kernel.changes').length >= 1,
    'subsequent commits must flow as incremental changes'
  );
  assert.equal(Object.keys(clientState.records.Process ?? {}).length, 210);
  // 205 initial turns minus 2 unreferenced historical turns evicted on first commit -> baseline ratchets to 203.
  assert.equal(Object.keys(clientState.records.Turn ?? {}).length, 203);

  // 4) Adding a 6th referenced child Turn grows Turn from 203 -> 204 (< original 205 baseline,
  // but > ratcheted 203 baseline), so commit_scope must trigger a fresh snapshot; afterwards,
  // another unrelated commit must remain incremental against the updated 204 baseline.
  const childScope6 = await fixture.scope('process-storm-child-6');
  const growthTs = new Date(Date.UTC(2026, 10, 28, 0, 6, 1)).toISOString();
  await database.transaction([
    repo('ChildExecution').insert({
      id: 'ce-0006',
      child_conversation_id: childScope6.id,
      status: 'running',
      created_at: growthTs,
      updated_at: growthTs
    }),
    repo('ChildExecutionParentLink').insert({
      id: 'cepl-0006',
      child_execution_id: 'ce-0006',
      source_tool_call_id: 'tc-0006',
      parent_child_execution_id: null,
      parent_turn_id: 'turn-seed',
      created_at: growthTs
    }),
    repo('Turn').insert({
      id: 'child-turn-0006',
      conversation_id: childScope6.id,
      status: 'terminated',
      created_at: growthTs,
      updated_at: growthTs,
      terminal_at: growthTs
    }),
    repo('TurnTermination').insert({
      id: 'child-term-0006',
      turn_id: 'child-turn-0006',
      terminal_status: 'completed',
      reason: 'done',
      created_at: growthTs
    }),
    repo('ChildExecutionTurnLink').insert({
      id: 'cetl-0006',
      child_execution_id: 'ce-0006',
      turn_seq: 1n,
      turn_id: 'child-turn-0006',
      created_at: growthTs
    })
  ]);
  await waitFeedDrained(() => Boolean(clientState.records.ChildExecution?.['ce-0006']));
  assert.equal(
    frames.filter((frame) => frame.type === 'reliable-kernel.snapshot').length,
    2,
    'growing Turn above the ratcheted baseline (203 -> 204) must trigger a single commit_scope snapshot'
  );

  const followUpTs = new Date(Date.UTC(2026, 10, 28, 0, 6, 2)).toISOString();
  await database.transaction([
    repo('Conversation').update(scope.id, { updated_at: followUpTs })
  ]);
  await waitFeedDrained(() => clientState.records.Conversation?.[scope.id]?.updated_at === followUpTs);
  assert.equal(
    frames.filter((frame) => frame.type === 'reliable-kernel.snapshot').length,
    2,
    'unrelated commit after the refreshed snapshot must remain incremental'
  );
  // Refreshed snapshot loads 206 turns (200 parent + 6 child); follow-up commit evicts the 2 unreferenced parent turns -> 204.
  assert.equal(Object.keys(clientState.records.Turn ?? {}).length, 204);
});

test('SQLite 关键投影查询无全表扫描，且消息计数支持带序号增量推进', (t) => {
  const f = projectionDatabase(t);
  f.conversation('conv-a');
  f.db.transaction(() => {
    for (let i = 1; i <= 500; i += 1) f.message(`m-${i}`, 'conv-a', i);
  })();

  const cache = new projection.ConversationHistoryMessageCounts(f.db);
  const fullSummarySql = () => f.queries.filter((sql) => sql.includes('COUNT(*) AS message_count'));
  const firstHistory = projection.executeConversationHistoryProjection(f.db, { scopeKind: 'all', pageIndex: 0, limit: 20 }, cache);
  assert.equal(Number(firstHistory.messageSummaries[0].message_count), 500);
  assert.equal(fullSummarySql().length, 1);

  // Appending message #501 with an explicit message_seq advances the cached frontier without a full recount.
  cache.beforeMutation({
    kind: 'insert',
    domain: 'MessagePartOfConversation',
    row: { conversation_id: 'conv-a', message_seq: 501n }
  });
  f.message('m-501', 'conv-a', 501);
  const secondHistory = projection.executeConversationHistoryProjection(f.db, { scopeKind: 'all', pageIndex: 0, limit: 20 }, cache);
  assert.equal(Number(secondHistory.messageSummaries[0].message_count), 501);
  assert.equal(fullSummarySql().length, 1, 'incremental message_seq > throughSeq must not trigger full history recount');

  const explainDetails = (sql, params = {}) =>
    f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => String(row.detail)).join('\n');

  const mcpPlan = explainDetails(`
    SELECT * FROM model_context_projection
     WHERE owner_kind = 'model_request' AND owner_id IN (@id0)
     ORDER BY id ASC
  `, { id0: 'req-1' });
  assert.doesNotMatch(mcpPlan, /SCAN model_context_projection\b/);
  assert.match(mcpPlan, /ux_model_context_projection_01/);

  const inboxPlan = explainDetails(`
    SELECT * FROM runtime_inbox_item
     WHERE source_kind = 'answer_submission' AND source_id IN (@id0)
     ORDER BY id ASC
  `, { id0: 'sub-1' });
  assert.doesNotMatch(inboxPlan, /SCAN runtime_inbox_item\b/);
  assert.match(inboxPlan, /ix_runtime_inbox_item_02/);

  const pageConvPlan = explainDetails(`
    WITH seed(id) AS (VALUES (@seed0)),
         page_conversation(id) AS (
           SELECT id FROM seed
           UNION
           SELECT origin.source_conversation_id
             FROM conversation_origin_link AS origin
             JOIN seed ON seed.id = origin.conversation_id
            WHERE origin.source_conversation_id IS NOT NULL
              AND origin.source_tool_call_id IS NOT NULL
         )
    SELECT conversation.id, conversation.title, conversation.status,
           conversation.created_at, conversation.updated_at
      FROM page_conversation
      CROSS JOIN conversation ON conversation.id = page_conversation.id
     ORDER BY conversation.updated_at DESC, conversation.id DESC
  `, { seed0: 'conv-a' });
  assert.doesNotMatch(pageConvPlan, /SCAN conversation\b/);

  const nonterminalToolsPlan = explainDetails(`
    SELECT call.*
      FROM tool_call AS call INDEXED BY ix_tool_call_02
      CROSS JOIN turn ON turn.id = call.turn_id
     WHERE (call.status < 'terminal' OR call.status > 'terminal')
       AND turn.conversation_id = @conversationId
     ORDER BY turn.created_at ASC, call.call_seq ASC, call.id ASC
  `, { conversationId: 'conv-a' });
  assert.match(nonterminalToolsPlan, /MULTI-INDEX OR/);
  assert.match(nonterminalToolsPlan, /SEARCH call USING INDEX ix_tool_call_02/);
  assert.doesNotMatch(nonterminalToolsPlan, /\bSCAN call\b|ix_turn_01/);

  const activeChildrenPlan = explainDetails(`
    WITH active_children(id) AS (
      SELECT id FROM child_execution INDEXED BY ix_child_execution_02 WHERE status < 'closed'
      UNION ALL
      SELECT id FROM child_execution INDEXED BY ix_child_execution_02 WHERE status > 'closed' AND status < 'needs_human'
      UNION ALL
      SELECT id FROM child_execution INDEXED BY ix_child_execution_02 WHERE status > 'needs_human'
    )
    SELECT active.id
      FROM active_children AS active
      CROSS JOIN child_execution_parent_link AS parent_link ON parent_link.child_execution_id = active.id
      CROSS JOIN tool_call AS source_call ON source_call.id = parent_link.source_tool_call_id
      CROSS JOIN turn AS source_turn ON source_turn.id = source_call.turn_id
     WHERE source_turn.conversation_id = @conversationId
  `, { conversationId: 'conv-a' });
  assert.match(activeChildrenPlan, /SEARCH child_execution USING INDEX ix_child_execution_02 \(status<\?\)/);
  assert.match(activeChildrenPlan, /SEARCH child_execution USING INDEX ix_child_execution_02 \(status>\? AND status<\?\)/);
  assert.match(activeChildrenPlan, /SEARCH child_execution USING INDEX ix_child_execution_02 \(status>\?\)/);
  assert.doesNotMatch(activeChildrenPlan, /\bSCAN child_execution\b|ix_turn_01/);

  // Verify CompressionBlock anchor resolution preserves exact highest-position anchor (never flattened to segment_id order).
  const ts = '2026-11-18T00:00:00.000Z';
  f.insert('content_object', {
    id: 'co-summary', content_type: 'text/plain', sha256: 'a'.repeat(64), byte_length: 4, storage_key: 'k', created_at: ts
  });
  for (const segId of ['seg-z-early', 'seg-a-late']) {
    f.insert('context_segment', { id: segId, content_object_id: 'co-summary', segment_kind: 'message', created_at: ts });
  }
  f.insert('context_segment_source', {
    id: 'css-early', segment_id: 'seg-z-early', source_kind: 'message_revision', source_id: 'r-m-1', source_revision: 0, created_at: ts
  });
  f.insert('context_segment_source', {
    id: 'css-late', segment_id: 'seg-a-late', source_kind: 'message_revision', source_id: 'r-m-500', source_revision: 0, created_at: ts
  });
  f.insert('turn', { id: 't-anchor', conversation_id: 'conv-a', status: 'terminated', created_at: ts, updated_at: ts, terminal_at: ts });
  f.insert('authority_snapshot', { id: 'auth-anchor', turn_id: 't-anchor', content_object_id: 'co-summary', created_at: ts });
  f.insert('compression_block', {
    id: 'cb-anchor', conversation_id: 'conv-a', status: 'committed', authority_snapshot_id: 'auth-anchor',
    title_object_id: 'co-summary', summary_object_id: 'co-summary', created_at: ts, updated_at: ts
  });
  // `seg-z-early` sorts first in ux_compression_block_source_01(compression_block_id, segment_id, position) if DESC were flattened,
  // while `seg-a-late` has higher position=1 and must win as anchor_message_id.
  f.insert('compression_block_source', { id: 'cbs-0', compression_block_id: 'cb-anchor', segment_id: 'seg-z-early', position: 0, created_at: ts });
  f.insert('compression_block_source', { id: 'cbs-1', compression_block_id: 'cb-anchor', segment_id: 'seg-a-late', position: 1, created_at: ts });

  const projectedBlock = projection.projectCompressionBlockRecord(f.db, 'cb-anchor');
  assert.equal(projectedBlock.anchor_message_id, 'm-500', 'anchor_message_id must resolve the highest position source');

  // Verify `executeClientProjectionSnapshot` pins older messages (>200 messages back) without column alias errors
  // and preserves exact `revision_id` / `item_index_revision_id` / `display_seq`.
  const convId = 'conv-pinned-old';
  f.conversation(convId);
  f.insert('content_object', {
    id: 'co-recipe', content_type: 'application/json', sha256: 'b'.repeat(64), byte_length: 2, storage_key: 'k2', created_at: ts
  });
  f.db.transaction(() => {
    for (let i = 1; i <= 220; i += 1) f.message(`pm-${i}`, convId, i);
    // Give pm-2 a second revision so `revision_seq = 2` executes the correlated fallback branch of `messageItemIndexRevisionSql`.
    f.insert('message_revision', {
      id: 'r-pm-2-v2', message_id: 'pm-2', revision_seq: 2, role: 'user',
      content_object_id: 'co-recipe', created_at: ts
    });
    f.db.prepare('UPDATE message_current_revision_link SET revision_id = ? WHERE message_id = ?').run('r-pm-2-v2', 'pm-2');
    f.insert('turn', { id: 't-old-pinned', conversation_id: convId, status: 'terminated', created_at: ts, updated_at: ts, terminal_at: ts });
    f.insert('authority_snapshot', { id: 'auth-old-pinned', turn_id: 't-old-pinned', content_object_id: 'co-recipe', created_at: ts });
    f.insert('model_request', {
      id: 'req-old-pinned', turn_id: 't-old-pinned', request_seq: 1, status: 'terminal',
      terminal_state: 'completed', provider_id: 'p', model_id: 'm', context_window_tokens: 128000,
      compression_threshold_tokens: 100000, estimated_context_tokens: 1000,
      authority_snapshot_id: 'auth-old-pinned', recipe_object_id: 'co-recipe',
      usage_json: '{}', stream_stats_json: '{}', created_at: ts, updated_at: ts
    });
    f.insert('tool_call', {
      id: 'tc-old-pinned', turn_id: 't-old-pinned', call_seq: 1, tool_name: 'bash', status: 'terminal',
      arguments_object_id: 'co-recipe', created_at: ts, updated_at: ts
    });
    f.insert('tool_call_source_link', {
      id: 'tcsl-old-pinned', tool_call_id: 'tc-old-pinned', model_request_id: 'req-old-pinned',
      message_id: 'pm-2', provider_ordinal: 0, batch_id: 'batch-1', batch_ordinal: 0, created_at: ts
    });
    f.insert('process', {
      id: 'proc-old-pinned', status: 'running', wrapper_nonce: 'nonce-1', wrapper_pid: 1234,
      start_fingerprint: 'fp-1', command_digest: 'cd-1', spool_locator: 'spool-1',
      retained_bytes: 0, retained_chunks: 0, dropped_bytes: 0, truncated: 0,
      started_at: ts, updated_at: ts
    });
    f.insert('process_origin_link', {
      id: 'pol-old-pinned', process_id: 'proc-old-pinned', tool_call_id: 'tc-old-pinned', created_at: ts
    });
  })();
  const pinnedSnapshot = projection.executeClientProjectionSnapshot(f.db, convId, 1n, {
    readVerifiedBytes: () => Buffer.from('{}')
  });
  const pinnedMsg = pinnedSnapshot.snapshot.activeConversationWindow.messages.find((row) => row.id === 'pm-2');
  assert.ok(pinnedMsg, 'pinned historical message outside 200-message window must be materialized');
  assert.equal(pinnedMsg.revision_id, 'r-pm-2-v2');
  assert.equal(pinnedMsg.item_index_revision_id, null);
  assert.equal(Number(pinnedMsg.display_seq), 2);
});

test('sqlite_stat1 空闲偏态 (INDEX_ONE_VALUE) 下关键状态与恢复查询仍走 B-tree SEARCH 索引', async (t) => {
  const f = projectionDatabase(t);
  f.db.exec('ANALYZE');
  // Simulate a large idle database where ANALYZE recorded `stat = "N N"` (avg_eq == total),
  // which triggers SQLite `where.c`'s INDEX_ONE_VALUE rule against ordinary `=` / `IN` predicates.
  const poisonedStats = [
    ['tool_call', 'ix_tool_call_02', '25913 25913'],
    ['child_execution', 'ix_child_execution_02', '5000 5000'],
    ['operation', 'ix_operation_03', '25913 25913'],
    ['effect_intent', 'ix_effect_intent_02', '15575 15575'],
    ['runtime_delivery_wake', 'ix_runtime_delivery_wake_02', '416 416 416'],
    ['turn', 'ix_turn_02', '3038 3038'],
    ['child_interruption_turn_link', null, '15'],
    ['process_completion_source_link', 'ix_process_completion_source_link_03', '21764 2']
  ];
  const insertStat = f.db.prepare('INSERT OR REPLACE INTO sqlite_stat1(tbl, idx, stat) VALUES (?, ?, ?)');
  for (const [tbl, idx, stat] of poisonedStats) insertStat.run(tbl, idx, stat);
  f.db.exec('ANALYZE sqlite_master');

  const explainDetails = (sql, params = {}) =>
    f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => String(row.detail)).join('\n');

  // 1. Closed-range status/state/dispatch_state predicates must use B-tree SEARCH, never full SCAN.
  for (const [table, column, indexName, val] of [
    ['tool_call', 'status', 'ix_tool_call_02', 'executing'],
    ['operation', 'status', 'ix_operation_03', 'waiting_answer'],
    ['effect_intent', 'dispatch_state', 'ix_effect_intent_02', 'dispatched'],
    ['runtime_delivery_wake', 'state', 'ix_runtime_delivery_wake_02', 'pending'],
    ['turn', 'status', 'ix_turn_02', 'active']
  ]) {
    const plan = explainDetails(
      `SELECT * FROM "${table}" WHERE ("${column}" >= @v AND "${column}" <= @v) ORDER BY "id" ASC LIMIT 16`,
      { v: val }
    );
    assert.match(plan, new RegExp(`SEARCH ${table} USING INDEX ${indexName}`));
    assert.doesNotMatch(plan, new RegExp(`SCAN ${table}\\b`));
  }

  // 2. Effect receipt reconciliation CTE + closed-range join must SEARCH ix_tool_call_02 & ix_operation_03.
  const effectReconcilePlan = explainDetails(`
    WITH active_tool_status(status) AS (
      VALUES ('pending'), ('executing'), ('waiting_approval'), ('waiting_answer')
    ), active_op_status(status) AS (
      VALUES ('pending'), ('executing'), ('waiting_answer')
    )
    SELECT intent.id AS effect_intent_id, receipt.id AS effect_receipt_id
      FROM active_tool_status
      CROSS JOIN tool_call AS tool_call_row INDEXED BY ix_tool_call_02
        ON tool_call_row.status >= active_tool_status.status
       AND tool_call_row.status <= active_tool_status.status
      CROSS JOIN operation AS operation_row
      CROSS JOIN attempt AS attempt_row
      CROSS JOIN effect_intent AS intent
      CROSS JOIN effect_receipt AS receipt
     WHERE operation_row.tool_call_id = tool_call_row.id
       AND operation_row.owner_kind <> 'interaction_request'
       AND attempt_row.operation_id = operation_row.id
       AND intent.attempt_id = attempt_row.id
       AND receipt.attempt_id = attempt_row.id
       AND intent.dispatch_state = 'receipt_written'
       AND intent.effect_kind <> 'subagent_spawn'
    UNION ALL
    SELECT intent.id AS effect_intent_id, receipt.id AS effect_receipt_id
      FROM active_op_status
      CROSS JOIN operation AS operation_row INDEXED BY ix_operation_03
        ON operation_row.status >= active_op_status.status
       AND operation_row.status <= active_op_status.status
      CROSS JOIN attempt AS attempt_row
      CROSS JOIN effect_intent AS intent
      CROSS JOIN effect_receipt AS receipt
     WHERE operation_row.tool_call_id IS NULL
       AND operation_row.owner_kind NOT IN ('model_request', 'answer_bridge', 'child_execution')
       AND attempt_row.operation_id = operation_row.id
       AND intent.attempt_id = attempt_row.id
       AND receipt.attempt_id = attempt_row.id
       AND intent.dispatch_state = 'receipt_written'
       AND intent.effect_kind <> 'subagent_spawn'
     ORDER BY effect_intent_id ASC
  `);
  assert.match(effectReconcilePlan, /SEARCH tool_call_row USING INDEX ix_tool_call_02/);
  assert.match(effectReconcilePlan, /SEARCH operation_row USING INDEX ix_operation_03/);
  assert.doesNotMatch(effectReconcilePlan, /SCAN tool_call_row\b|SCAN operation_row\b/);

  // 3. Child process cleanup materialization must drive from small `turn_link` and SEARCH `source_link`.
  const cleanupPlan = explainDetails(`
    SELECT turn_link.id AS turn_link_id, source_link.id AS source_link_id
      FROM child_interruption_turn_link AS turn_link
      CROSS JOIN process_completion_source_link AS source_link
        ON source_link.source_turn_id = turn_link.turn_id
      LEFT JOIN child_interruption_process_cleanup AS cleanup
        ON cleanup.interruption_request_id = turn_link.interruption_request_id
       AND cleanup.process_id = source_link.process_id
     WHERE cleanup.id IS NULL
     ORDER BY turn_link.id ASC, source_link.id ASC
  `);
  assert.match(cleanupPlan, /SEARCH source_link USING INDEX/);
  assert.doesNotMatch(cleanupPlan, /SCAN source_link\b/);

  // 3b. Snapshot nonterminal ToolCall and active ChildExecution split-range queries must keep
  // MULTI-INDEX OR B-tree SEARCH even under poisoned sqlite_stat1 (INDEX_ONE_VALUE).
  const poisonedNonterminalPlan = explainDetails(`
    SELECT call.*
      FROM tool_call AS call INDEXED BY ix_tool_call_02
      CROSS JOIN turn ON turn.id = call.turn_id
     WHERE (call.status < 'terminal' OR call.status > 'terminal')
       AND turn.conversation_id = @conversationId
     ORDER BY turn.created_at ASC, call.call_seq ASC, call.id ASC
  `, { conversationId: 'conv-a' });
  assert.match(poisonedNonterminalPlan, /MULTI-INDEX OR/);
  assert.match(poisonedNonterminalPlan, /SEARCH call USING INDEX ix_tool_call_02/);
  assert.doesNotMatch(poisonedNonterminalPlan, /\bSCAN call\b|ix_turn_01/);

  const poisonedChildrenPlan = explainDetails(`
    WITH active_children(id) AS (
      SELECT id FROM child_execution INDEXED BY ix_child_execution_02 WHERE status < 'closed'
      UNION ALL
      SELECT id FROM child_execution INDEXED BY ix_child_execution_02 WHERE status > 'closed' AND status < 'needs_human'
      UNION ALL
      SELECT id FROM child_execution INDEXED BY ix_child_execution_02 WHERE status > 'needs_human'
    )
    SELECT active.id
      FROM active_children AS active
      CROSS JOIN child_execution_parent_link AS parent_link ON parent_link.child_execution_id = active.id
      CROSS JOIN tool_call AS source_call ON source_call.id = parent_link.source_tool_call_id
      CROSS JOIN turn AS source_turn ON source_turn.id = source_call.turn_id
     WHERE source_turn.conversation_id = @conversationId
  `, { conversationId: 'conv-a' });
  assert.match(poisonedChildrenPlan, /SEARCH child_execution USING INDEX ix_child_execution_02 \(status<\?\)/);
  assert.match(poisonedChildrenPlan, /SEARCH child_execution USING INDEX ix_child_execution_02 \(status>\? AND status<\?\)/);
  assert.match(poisonedChildrenPlan, /SEARCH child_execution USING INDEX ix_child_execution_02 \(status>\?\)/);
  assert.doesNotMatch(poisonedChildrenPlan, /\bSCAN child_execution\b|ix_turn_01/);

  // 4. End-to-end runtime database worker smoke check for executeRead closed-range & reconciliation queries.
  const rt = await createBehaviorRuntime('perf-stat1');
  try {
    assert.deepEqual(await rt.app.database.effectReceiptReconciliationCandidates(), []);
    assert.deepEqual(await rt.app.database.childProcessCleanupMaterializationCandidates(), []);
    const snap = await rt.app.database.snapshot([
      kernel.DOMAIN_REPOSITORIES.domain('ToolCall').list({ where: { status: 'executing' }, limit: 10 }),
      kernel.DOMAIN_REPOSITORIES.domain('EffectIntent').list({
        where: { effect_kind: 'subagent_spawn', dispatch_state: 'dispatched' },
        limit: 10
      }),
      kernel.DOMAIN_REPOSITORIES.domain('RuntimeDeliveryWake').list({ where: { state: 'pending' }, limit: 10 })
    ]);
    assert.deepEqual(snap.snapshot, [[], [], []]);
  } finally {
    await rt.close();
  }
});

test('toStructuredClonePlainData、sliceTextFile 与冻结 JSON Token 缓存保持精确契约一致', () => {
  const input = {
    str: 'hello',
    num: 42,
    bool: false,
    nil: null,
    omitted: undefined,
    arr: [1, undefined, { nested: 'ok', drop: undefined }]
  };
  assert.deepEqual(toStructuredClonePlainData(input, 'root'), {
    str: 'hello',
    num: 42,
    bool: false,
    nil: null,
    arr: [1, null, { nested: 'ok' }]
  });

  assert.throws(
    () => toStructuredClonePlainData({ a: [{ b: Number.NaN }] }, 'msg'),
    { name: 'TypeError', message: 'msg.a[0].b contains a non-finite number.' }
  );
  assert.throws(
    () => toStructuredClonePlainData(undefined, 'top'),
    { name: 'TypeError', message: 'top contains undefined outside an optional object field.' }
  );
  assert.throws(
    () => toStructuredClonePlainData({ fn: () => {} }, 'msg'),
    { name: 'TypeError', message: 'msg.fn contains unsupported function.' }
  );
  assert.throws(
    () => toStructuredClonePlainData({ items: [new Map()] }, 'msg'),
    { name: 'TypeError', message: 'msg.items[0] contains a forbidden class instance.' }
  );
  class CustomBox {}
  assert.throws(
    () => toStructuredClonePlainData({ box: new CustomBox() }, 'msg'),
    { name: 'TypeError', message: 'msg.box contains a non-plain class instance.' }
  );
  const cyclic = { inner: {} };
  cyclic.inner.self = cyclic;
  assert.throws(
    () => toStructuredClonePlainData(cyclic, 'cycleRoot'),
    { name: 'TypeError', message: 'cycleRoot.inner.self contains a cycle.' }
  );

  // Reference split(/\r?\n/) comparison for sliceTextFile across edge cases.
  const referenceSlice = (p, content, startLine, endLine) => {
    const fileLines = content.split(/\r?\n/);
    const from = typeof startLine === 'number' && Number.isFinite(startLine) ? Math.max(1, Math.floor(startLine)) : 1;
    const to = typeof endLine === 'number' && Number.isFinite(endLine)
      ? Math.min(fileLines.length, Math.max(1, Math.floor(endLine)))
      : fileLines.length;
    const lines = [];
    let budget = READ_SLICE_MAX_BYTES;
    for (let i = from; i <= to; i += 1) {
      const text = fileLines[i - 1] ?? '';
      const cost = Buffer.byteLength(`${i} ${text}`, 'utf8') + (lines.length > 0 ? 1 : 0);
      if (cost > budget && lines.length > 0) break;
      budget -= cost;
      lines.push({ line: i, text });
    }
    return {
      path: p,
      startLine: from,
      endLine: lines.length > 0 ? lines[lines.length - 1].line : to,
      totalLines: fileLines.length,
      lines,
      content: lines.map((l) => `${l.line} ${l.text}`).join('\n')
    };
  };

  for (const sample of [
    '',
    'single-line',
    'a\n',
    'a\r\nb\r\n',
    'bare\rcarriage\nnext',
    Array.from({ length: 400 }, (_, idx) => `line-${idx + 1}-${'x'.repeat(900)}`).join('\n')
  ]) {
    for (const [s, e] of [[undefined, undefined], [1, 1], [2, 3], [10, 5], [999, undefined], [1, 0]]) {
      assert.deepEqual(sliceTextFile('f.txt', sample, s, e), referenceSlice('f.txt', sample, s, e));
    }
  }

  // Deeply frozen tool declaration schema caches exact token count without mutability hazard.
  const frozenSchema = Object.freeze({
    name: 'read',
    description: 'Read a file slice from the workspace',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        path: Object.freeze({ type: 'string' }),
        startLine: Object.freeze({ type: 'integer' })
      }),
      required: Object.freeze(['path'])
    })
  });
  const firstTokens = estimateJsonTokens(frozenSchema);
  assert.ok(firstTokens > 0);
  assert.equal(estimateJsonTokens(frozenSchema), firstTokens);
});
