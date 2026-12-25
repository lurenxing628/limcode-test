import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { BOOT_CRITICAL_WORKERS } from '../../scripts/reliable-kernel/bundle-workers.mjs';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const load = (relative) => require(path.join(compiled, relative));

const kernel = load('backend/reliableKernel/index.js');
const repo = (domain) => kernel.DOMAIN_REPOSITORIES.domain(domain);
const {
  CONTEXT_HANDLE_STATE_DOMAIN,
  conversationContextHandleStateId,
  emptyConversationContextHandleStateStep
} = load('backend/reliableKernel/conversationContextHandleState.js');
const { preparedContentObjectSteps } = load('backend/reliableKernel/contentObjectTransaction.js');
const {
  MESSAGE_CONTENT_TYPE,
  NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE,
  prepareNativeMessageComposition,
  serializeNativeMessageItem
} = load('backend/reliableKernel/logicalMessageContent.js');
const { LlmEventType } = load('backend/world/modules/llm/events.js');
const { createDefaultLlmCompressionConfig } = load('shared/protocol.js');
const {
  resolveCompressionExecutionPlan,
  resolveProviderModelCapabilities,
  resolveSummaryReasoning
} = load('shared/modelCapabilities.js');
const modelHandleCatalog = load('backend/reliableKernel/modelHandleCatalog.js');
const { ReliableConversationRunner } = load('backend/application/reliableKernel/ReliableConversationRunner.js');

const NOW = '2026-10-22T12:00:00.000Z';

function measureTransferredBytes(records) {
  const seenBuffers = new Set();
  let total = 0;
  for (const record of records) {
    if (record.contentOmitted) continue;
    const buf = record.content?.buffer;
    if (!buf || seenBuffers.has(buf)) continue;
    seenBuffers.add(buf);
    total += buf.byteLength;
  }
  return total;
}

function spyMaterializeContextContent(database) {
  const calls = [];
  const original = database.materializeContextContent.bind(database);
  database.materializeContextContent = async (rootId, options) => {
    const result = await original(rootId, options);
    calls.push({
      rootId,
      knownIds: options?.knownBodyContentObjectIds ? [...options.knownBodyContentObjectIds] : [],
      omittedIds: result.snapshot.omittedBodyContentObjectIds ? [...result.snapshot.omittedBodyContentObjectIds] : [],
      segmentCount: result.snapshot.records.length,
      transferredBytes: measureTransferredBytes(result.snapshot.records)
    });
    return result;
  };
  return {
    calls,
    restore() {
      database.materializeContextContent = original;
    }
  };
}

function createCapturingLlmCapability(onStart, onCompact) {
  return {
    start(request, emit) {
      const done = Promise.resolve().then(async () => {
        const replyText = (await onStart?.(request)) ?? 'capturing-ok';
        emit({
          type: LlmEventType.Delta,
          payload: {
            requestId: request.id,
            text: replyText
          }
        });
        emit({
          type: LlmEventType.Done,
          payload: {
            requestId: request.id,
            content: { role: 'model', parts: [{ text: replyText }] },
            usage: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }
          }
        });
      });
      return {
        cancel() {},
        done
      };
    },
    compact(request, emit) {
      const done = Promise.resolve().then(async () => {
        const summaryText = (await onCompact?.(request)) ?? '[Context Summary]\nCompressed summary anchor.';
        emit({
          type: LlmEventType.CompactDone,
          payload: {
            requestId: request.id,
            result: {
              id: `summary-${request.blockId}`,
              methodKind: request.methodKind,
              contents: [{ role: 'user', parts: [{ text: summaryText }] }]
            }
          }
        });
      });
      return {
        cancel() {},
        done
      };
    },
    abort() {},
    dispose() {}
  };
}

function makeAuthorityCompiler(providerId, modelId, options = {}) {
  const providerKind = options.providerKind ?? 'openai-responses';
  const compressionConfig = {
    ...createDefaultLlmCompressionConfig('Stage C test compression'),
    kind: 'llm_summary',
    fallbacks: [],
    trigger: { mode: 'manual', thresholdUnit: 'tokens', thresholdTokens: 120000 }
  };
  const capabilities = resolveProviderModelCapabilities(
    {
      id: providerId,
      name: providerId,
      provider: providerKind,
      baseUrl: 'http://127.0.0.1:1/v1',
      model: modelId,
      models: [{ id: modelId, name: modelId }],
      modelConfigs: [],
      apiKey: 'offline',
      toolCallFormat: 'function-call',
      stream: true,
      retryOnError: false,
      retryMaxAttempts: 0,
      enableMultimodalTools: true,
      promptCache: { enabled: false, mode: 'key', ttl: '30m' },
      createdAt: 1,
      updatedAt: 1
    },
    modelId,
    'verified_only'
  );
  const summaryReasoning = resolveSummaryReasoning({
    mode: 'provider_default',
    capabilities
  });
  const executionPlan = resolveCompressionExecutionPlan(compressionConfig, capabilities);
  return {
    async compile(request) {
      const document = {
        kind: 'effective-turn-authority',
        turnId: request.turnId,
        conversationId: request.conversationId,
        executorAgentId: request.executorAgentId,
        model: {
          providerConfigId: providerId,
          provider: providerKind,
          modelId,
          baseUrl: 'http://127.0.0.1:1/v1',
          openaiResponsesTransport: 'http',
          ...(options.nativeResponses ? { nativeResponses: options.nativeResponses } : {}),
          retryPolicy: { enabled: false, maxRetries: 0 }
        },
        modelProfile: {
          compressionThresholdTokens: 120000,
          contextWindowTokens: 128000,
          tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
        },
        compression: {
          enabled: true,
          methodKind: 'llm_summary',
          thresholdTokens: 120000,
          config: compressionConfig,
          executionPlan,
          trigger: compressionConfig.trigger,
          provider: {
            providerConfigId: providerId,
            provider: providerKind,
            modelId,
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            capabilities,
            summaryReasoning,
            retryPolicy: { enabled: false, maxRetries: 0 }
          }
        },
        toolPolicy: {
          id: 'stage-c-tools',
          allowedTools: ['read_file', 'counter'],
          preset: 'custom',
          toolConfigs: {},
          sourceConfigs: {}
        },
        planReviewPolicy: { mode: 'never' },
        systemPrompt: { id: 'stage-c-prompt', text: 'Stage C equivalence prompt.' },
        runtimeContext: { id: null, name: '', template: '' },
        workEnvironmentPolicy: {
          id: null,
          enabled: false,
          allowedWorkEnvironmentIds: [],
          defaultWorkEnvironmentId: null
        }
      };
      return {
        turnId: request.turnId,
        executorAgentId: request.executorAgentId,
        executionPreset: { content: JSON.stringify({ providerConfigId: providerId, modelId }) },
        authoritySnapshot: { content: JSON.stringify(document) }
      };
    }
  };
}

async function openStageCApp(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-stage-c-body-'));
  const authority = new kernel.RootAuthority(() => path.join(directory, 'runtime'));
  await kernel.initializeEmptyRuntimeRoot(authority);
  const providerId = options.providerId ?? 'stage-c-provider';
  const modelId = options.modelId ?? 'gpt-6-astra';
  const capturedStarts = [];
  const capturedCompacts = [];
  const capability = createCapturingLlmCapability(
    async (req) => {
      capturedStarts.push(structuredClone(req));
      return options.onStart ? options.onStart(req, capturedStarts.length) : `assistant-reply-${capturedStarts.length} work-env-reply-${capturedStarts.length}`;
    },
    async (req) => {
      capturedCompacts.push(structuredClone(req));
      return `[Context Summary]\nSummary #${capturedCompacts.length} work-env-summary-${capturedCompacts.length}`;
    }
  );
  const adapter = new kernel.LlmCapabilityFullRequestAdapter(providerId, capability);
  const open = () => kernel.ReliableKernelApplication.open(authority, {
    authorityCompiler: makeAuthorityCompiler(providerId, modelId, options),
    ...(options.compressionSettingsAuthority ? { compressionSettingsAuthority: options.compressionSettingsAuthority } : {}),
    resolveWorkEnvironment: async () => undefined,
    mcpConnections: {
      async toolAnnotations() { return {}; },
      async callTool() { throw new Error('Unexpected MCP call'); }
    },
    mcpPolicyGate: {
      async authorize() { return { toolPolicyAllowed: true, planReviewAllowed: true }; }
    },
    attachmentSettings: {
      async loadGlobalSettings() {
        return { section: 'attachments', settings: { maxStoredInlineFileMb: 25 }, filePath: 'unused' };
      }
    },
    providers: {
      resolve(id) {
        assert.equal(id, providerId);
        return adapter;
      }
    },
    createToolDispatcher: (deps) => new kernel.ReliableToolDispatcher({
      ...deps,
      effects: deps.runtime.effects,
      host: {
        definitions() {
          return [{
            declaration: {
              name: 'counter',
              description: 'Deterministic offline probe',
              parameters: { type: 'object', properties: { tag: { type: 'string' } } },
              metadata: { readonly: true, defaultAutoApproveExecution: true, defaultAutoSubmitResult: true }
            }
          }];
        },
        async cancelTurnWaits() {},
        async dispose() {},
        async executeNoEffect() {
          return { ok: true, output: 'counter-ok' };
        }
      }
    })
  });
  let app = await open();
  t.after(async () => {
    await app?.close().catch(() => undefined);
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  });
  return {
    directory,
    authority,
    providerId,
    modelId,
    adapter,
    capturedStarts,
    capturedCompacts,
    get app() { return app; },
    async reopenCold() {
      await app.close();
      app = await open();
      return app;
    },
    async createConversation(id, title = id) {
      await app.database.transaction([
        repo('Conversation').insert({ id, title, status: 'active', created_at: NOW, updated_at: NOW }),
        emptyConversationContextHandleStateStep(id, NOW),
        repo('AgentConversationLink').insert({
          id: `${id}:agent`,
          conversation_id: id,
          agent_id: 'stage-c-agent',
          role: 'default',
          created_at: NOW,
          updated_at: NOW
        })
      ]);
      const ownerId = `${id}:owner`;
      const lease = () => ({
        conversationId: id,
        leaseOwnerId: ownerId,
        hostBootId: app.database.hostBootId,
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString()
      });
      let seq = 0;
      return {
        id,
        ownerId,
        lease,
        runInput(text) {
          seq += 1;
          return app.agentLoop.runInput({
            source: { kind: 'command', key: `${id}:cmd:${seq}` },
            ...lease(),
            content: JSON.stringify({ role: 'user', parts: [{ text }] })
          });
        }
      };
    }
  };
}

async function projectRequestBytes(modelProvider, adapter, modelRequestId) {
  const full = await modelProvider.replay(modelRequestId);
  const prepared = await adapter.prepareFullRequestAsync(full);
  let captured;
  const probeCapability = {
    start(req, emit) {
      captured = req;
      queueMicrotask(() => {
        emit({
          type: LlmEventType.Done,
          payload: {
            requestId: req.id,
            content: { role: 'model', parts: [{ text: 'probe-done' }] }
          }
        });
      });
      return { cancel() {}, done: Promise.resolve() };
    },
    abort() {},
    compact() { throw new Error('Unexpected compact'); },
    dispose() {}
  };
  const probeAdapter = new kernel.LlmCapabilityFullRequestAdapter(adapter.providerId, probeCapability);
  const probePrepared = await probeAdapter.prepareFullRequestAsync(full);
  await probePrepared.send({
    signal: new AbortController().signal,
    onEvent: async () => {},
    onActivity: () => {}
  });
  return {
    full,
    breakdown: prepared.breakdown,
    projectedJson: JSON.stringify(captured)
  };
}

test('Stage C (a+b): 多轮普通追加中 knownBodyContentObjectIds 显著降低搬运字节，且冷热 Provider 请求与句柄逐字节一致', async (t) => {
  const h = await openStageCApp(t);
  const conv = await h.createConversation('conv_ordinary_incremental');
  const spy = spyMaterializeContextContent(h.app.database);
  t.after(() => spy.restore());

  const bigChunk = (round) => `Round ${round} payload work-env-round-${round} ` + 'A'.repeat(12_000);
  const modelRequestIds = [];
  for (let round = 1; round <= 4; round += 1) {
    const res = await conv.runInput(bigChunk(round));
    assert.equal(res.terminalStatus, 'completed');
    assert.equal(res.modelRequestIds.length, 1);
    modelRequestIds.push(res.modelRequestIds[0]);
  }

  // Round 1 is cold (0 known/omitted); rounds 2..4 omit previously cached ordinary segments.
  assert.ok(spy.calls.length >= 4, `Expected >=4 materializeContextContent calls, got ${spy.calls.length}`);
  const firstCall = spy.calls[0];
  const lastCall = spy.calls[spy.calls.length - 1];
  assert.equal(firstCall.knownIds.length, 0);
  assert.equal(firstCall.omittedIds.length, 0);
  assert.ok(firstCall.transferredBytes > 12_000, `Round 1 should transfer full body, got ${firstCall.transferredBytes}`);

  assert.ok(lastCall.knownIds.length >= 5, `Round 4 should supply cached IDs, got ${lastCall.knownIds.length}`);
  assert.ok(lastCall.omittedIds.length >= 5, `Round 4 should omit prior segments, got ${lastCall.omittedIds.length}`);
  // Round 4 has 7 segments (>48KB total ordinary bodies), yet only the newest segment (~12KB) + last assistant reply (~150B) transfer.
  assert.ok(
    lastCall.transferredBytes < 20_000,
    `Expected round 4 transferred bytes to stay bounded to newly appended bodies (<20KB), got ${lastCall.transferredBytes}`
  );

  // Warm replay of the final request should omit 100% of ordinary bodies (0 transferred bytes!).
  const warmCallIndex = spy.calls.length;
  const warmProjection = await projectRequestBytes(h.app.modelProvider, h.adapter, modelRequestIds.at(-1));
  const warmReplayCall = spy.calls[warmCallIndex];
  assert.equal(warmReplayCall.transferredBytes, 0, 'Warm replay of already-cached ordinary root should transfer 0 body bytes');
  assert.ok(warmReplayCall.omittedIds.length >= 7);

  // Reopen cold RuntimeDatabase (fresh process-local LRU) and verify bit-for-bit identical Provider projection & handle catalog.
  const coldApp = await h.reopenCold();
  const coldSpy = spyMaterializeContextContent(coldApp.database);
  const coldProjection = await projectRequestBytes(coldApp.modelProvider, h.adapter, modelRequestIds.at(-1));
  assert.equal(coldSpy.calls[0].knownIds.length, 0);
  assert.ok(coldSpy.calls[0].transferredBytes > 48_000, 'Cold replay must transfer all >48KB bodies');

  assert.equal(
    warmProjection.projectedJson,
    coldProjection.projectedJson,
    'Warm vs cold LlmCapabilityFullRequestAdapter projected request bytes must be bit-for-bit identical'
  );
  assert.deepEqual(
    warmProjection.full.resolvedModelHandleCatalog,
    coldProjection.full.resolvedModelHandleCatalog,
    'Warm vs cold handle allocations must be bit-for-bit identical'
  );
  assert.deepEqual(warmProjection.full.context, coldProjection.full.context);
});

test('Stage C (a): 压缩根与 Fork 后删源对话的冷热投影逐字节一致，且关闭 RuntimeDatabase 后释放正文缓存', async (t) => {
  const h = await openStageCApp(t);
  const source = await h.createConversation('conv_compress_fork_source');

  await source.runInput('first-turn-work work-env-src-1 ' + 'X'.repeat(4096));
  await source.runInput('second-turn-work work-env-src-2 ' + 'Y'.repeat(4096));

  // Compress the source conversation into a real compressed root.
  const [headBefore] = (await h.app.database.snapshot([
    repo('ConversationContextHeadLink').list({ where: { conversation_id: source.id }, limit: 2 })
  ])).snapshot[0];
  const structureBefore = await h.app.context.materializeStructure(headBefore.root_id);
  const runner = new ReliableConversationRunner(h.app, source.ownerId, () => {});
  t.after(async () => {
    runner.dispose();
    await runner.waitForIdle();
  });
  const compressed = await runner.manualCompression({
    commandId: 'stage-c-manual-compress',
    conversationId: source.id,
    compressSegmentCount: structureBefore.records.length,
    target: { kind: 'current_head', expectedRootId: headBefore.root_id }
  });
  assert.equal(compressed.compression.status, 'compressed');

  // Append one more turn on top of the compressed root (summary + tail).
  const postCompress = await source.runInput('post-compression-tail work-env-tail-1 ' + 'Z'.repeat(4096));
  assert.equal(postCompress.terminalStatus, 'completed');
  const compressedReqId = postCompress.modelRequestIds[0];

  // Fork the compressed conversation and then delete the source conversation.
  const [headAfterCompress] = (await h.app.database.snapshot([
    repo('ConversationContextHeadLink').list({ where: { conversation_id: source.id }, limit: 2 })
  ])).snapshot[0];
  const sourceMessages = (await h.app.database.snapshotAll(repo('MessagePartOfConversation').list({
    where: { conversation_id: source.id },
    orderBy: { column: 'id', direction: 'asc' },
    limit: 100
  }))).snapshot;
  const lastMsg = sourceMessages.sort((a, b) => Number(a.message_seq - b.message_seq)).at(-1);
  const [currentRevLink] = (await h.app.database.snapshot([
    repo('MessageCurrentRevisionLink').list({ where: { message_id: lastMsg.message_id }, limit: 2 })
  ])).snapshot[0];
  const [lastMsgSource] = (await h.app.database.snapshot([
    repo('ContextSegmentSource').list({
      where: { source_kind: 'message_revision', source_id: currentRevLink.revision_id },
      limit: 2
    })
  ])).snapshot[0];
  const forkControl = new kernel.ConversationForkControlPlane(
    h.app.database,
    h.app.contentStore,
    {
      copySettings: async () => {},
      clearCopiedSettings: async () => {}
    }
  );
  const forked = await forkControl.fork({
    idempotencyKey: 'stage-c-fork-compressed',
    reuseKey: 'stage-c-fork-compressed',
    sourceConversationId: source.id,
    sourceContextRootId: headAfterCompress.root_id,
    sourceContextEndSegmentId: lastMsgSource.segment_id,
    sourceMessageRevisionId: currentRevLink.revision_id,
    targetConversationId: 'conv_compress_fork_target',
    targetTitle: 'Forked Compressed',
    targetAgentId: 'stage-c-agent'
  });
  assert.equal(forked.targetConversationId, 'conv_compress_fork_target');

  // Delete source conversation so source provenance changes!
  const deleted = await new kernel.ConversationDeletionControlPlane(h.app.database, h.app.contentStore).delete(source.id);
  assert.ok(deleted && deleted.deletedConversationIds.includes(source.id));

  // Run a turn on the forked conversation (warm decoded-string cache still holds shared bodies!).
  const forkLease = () => ({
    conversationId: forked.targetConversationId,
    leaseOwnerId: 'fork-owner',
    hostBootId: h.app.database.hostBootId,
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString()
  });
  const spy = spyMaterializeContextContent(h.app.database);
  const forkTurn = await h.app.agentLoop.runInput({
    source: { kind: 'command', key: 'fork:after-source-delete' },
    ...forkLease(),
    content: JSON.stringify({ role: 'user', parts: [{ text: 'continue-on-fork-after-delete work-env-fork-1' }] })
  });
  if (forkTurn.terminalStatus !== 'completed') {
    const [term] = (await h.app.database.snapshot([
      repo('TurnTermination').list({ where: { turn_id: forkTurn.turnId }, limit: 2 })
    ])).snapshot[0];
    assert.fail(`forkTurn failed: ${JSON.stringify(term, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`);
  }
  assert.equal(forkTurn.terminalStatus, 'completed');
  const forkReqId = forkTurn.modelRequestIds[0];

  // Warm replay of the forked request after source deletion must use omitted cache hits yet read fresh provenance!
  const warmIdx = spy.calls.length;
  const warmFork = await projectRequestBytes(h.app.modelProvider, h.adapter, forkReqId);
  assert.ok(spy.calls[warmIdx].omittedIds.length > 0, 'Warm fork replay should reuse cached immutable bodies');
  assert.equal(spy.calls[warmIdx].transferredBytes, 0);
  spy.restore();

  // Verify database.onClose clears the decoded-string cache.
  const oldDb = h.app.database;
  const oldProvider = h.app.modelProvider;
  assert.ok(oldProvider.pinDecodedContextBodies().size > 0);
  const coldApp = await h.reopenCold();
  assert.equal(oldProvider.pinDecodedContextBodies().size, 0, 'database.onClose must clear decoded context body cache');
  assert.ok(oldDb !== coldApp.database);

  // Cold replay of the exact same forked request after source deletion.
  const coldFork = await projectRequestBytes(coldApp.modelProvider, h.adapter, forkReqId);
  assert.equal(warmFork.projectedJson, coldFork.projectedJson, 'Fork after source delete must project bit-for-bit identically warm vs cold');
  assert.deepEqual(warmFork.full.resolvedModelHandleCatalog, coldFork.full.resolvedModelHandleCatalog);
  assert.deepEqual(warmFork.full.context, coldFork.full.context);
  assert.ok(compressedReqId.length > 0);
});

test('Stage C (a): 晚到 native 工具结果重排与 NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE 永不缓存跳过，冷热投影逐字节一致', async (t) => {
  const h = await openStageCApp(t, {
    nativeResponses: { enabled: true, asyncTools: true, steering: true, reasoningUpdates: true, multiplexing: false }
  });
  const database = h.app.database;
  const store = h.app.contentStore;
  const convId = 'conv_native_reorder';
  const turnId = 'turn_native_reorder';
  const reqId = 'req_native_reorder';
  const authId = 'auth_native_reorder';

  // Prepare an ordinary user message, a NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE assistant message,
  // and out-of-order late native partial tool_pair segments (call A, call B, assistant msg, result B, result A).
  const userPayload = JSON.stringify({ role: 'user', parts: [{ text: 'Trigger native async tools ' + 'U'.repeat(2048) }] });
  const userObj = await store.prepare(database, userPayload, MESSAGE_CONTENT_TYPE);

  const item0 = serializeNativeMessageItem({
    text: 'Native composed item 0',
    outputItem: { id: 'item-0', ordinal: 0, providerResponseId: 'resp-1' }
  });
  const item1 = serializeNativeMessageItem({
    text: 'Native composed item 1',
    outputItem: { id: 'item-1', ordinal: 1, providerResponseId: 'resp-1' }
  });
  const item0Obj = await store.prepare(database, item0.content, MESSAGE_CONTENT_TYPE);
  const item1Obj = await store.prepare(database, item1.content, MESSAGE_CONTENT_TYPE);
  const comp1 = await prepareNativeMessageComposition(database, store, null, {
    revisionId: 'rev_native_item_0',
    contentObjectId: item0Obj.metadata.id,
    partByteLength: item0.partByteLength,
    partByteOffset: item0.partByteOffset,
    outputItem: item0.outputItem
  });
  await database.transaction(preparedContentObjectSteps([item0Obj, item1Obj, ...comp1.relatedContentObjects, comp1.content], 'native_comp_1'));
  const comp2 = await prepareNativeMessageComposition(database, store, comp1.content.metadata, {
    revisionId: 'rev_native_item_1',
    contentObjectId: item1Obj.metadata.id,
    partByteLength: item1.partByteLength,
    partByteOffset: item1.partByteOffset,
    outputItem: item1.outputItem
  });
  assert.equal(comp2.content.metadata.content_type, NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE);

  const callAObj = await store.prepare(database, JSON.stringify({
    kind: 'tool_pair',
    native: true,
    toolCall: {
      id: 'tc_native_a',
      providerCallId: 'call_a',
      callSeq: '1',
      toolName: 'counter',
      async: true,
      argumentsContentType: 'application/json',
      arguments: JSON.stringify({ tag: 'alpha' })
    }
  }), 'application/vnd.limcode.context-tool-pair+json');
  const callBObj = await store.prepare(database, JSON.stringify({
    kind: 'tool_pair',
    native: true,
    toolCall: {
      id: 'tc_native_b',
      providerCallId: 'call_b',
      callSeq: '2',
      toolName: 'counter',
      async: true,
      argumentsContentType: 'application/json',
      arguments: JSON.stringify({ tag: 'beta' })
    }
  }), 'application/vnd.limcode.context-tool-pair+json');
  const interveningObj = await store.prepare(database, JSON.stringify({
    role: 'model',
    parts: [{ text: 'Intervening model note before late results ' + 'M'.repeat(2048) }]
  }), MESSAGE_CONTENT_TYPE);
  // Late results arrive in reversed order: B first, then A!
  const resBObj = await store.prepare(database, JSON.stringify({
    kind: 'tool_pair',
    native: true,
    toolCall: {
      id: 'tc_native_b',
      providerCallId: 'call_b',
      callSeq: '2',
      toolName: 'counter',
      argumentsContentType: 'application/json',
      arguments: JSON.stringify({ tag: 'beta' })
    },
    toolModelResult: {
      id: 'tmr_native_b',
      messageRevisionId: 'rev_tmr_b',
      resultContentType: 'application/json',
      result: JSON.stringify({ ok: true, output: 'late-result-B' })
    }
  }), 'application/vnd.limcode.context-tool-pair+json');
  const resAObj = await store.prepare(database, JSON.stringify({
    kind: 'tool_pair',
    native: true,
    toolCall: {
      id: 'tc_native_a',
      providerCallId: 'call_a',
      callSeq: '1',
      toolName: 'counter',
      argumentsContentType: 'application/json',
      arguments: JSON.stringify({ tag: 'alpha' })
    },
    toolModelResult: {
      id: 'tmr_native_a',
      messageRevisionId: 'rev_tmr_a',
      resultContentType: 'application/json',
      result: JSON.stringify({ ok: true, output: 'late-result-A' })
    }
  }), 'application/vnd.limcode.context-tool-pair+json');

  const compiledAuth = await makeAuthorityCompiler(h.providerId, h.modelId, {
    nativeResponses: { enabled: true, asyncTools: true, steering: true, reasoningUpdates: true, multiplexing: false }
  }).compile({ turnId, conversationId: convId, executorAgentId: 'stage-c-agent' });
  const authObj = await store.prepare(database, compiledAuth.authoritySnapshot.content, 'application/vnd.limcode.authority-snapshot+json');
  const recipeObj = await store.prepare(database, JSON.stringify({
    round: '2',
    tools: [],
    attachmentCatalogState: { catalog: [], placements: [] },
    modelHandleCatalog: { entries: [] }
  }), 'application/vnd.limcode.model-request-recipe+json');

  const segDefs = [
    { id: 'seg_user', kind: 'message', obj: userObj.metadata.id, msgId: 'msg_user', revId: 'rev_user', role: 'user' },
    { id: 'seg_comp', kind: 'message', obj: comp2.content.metadata.id, msgId: 'msg_comp', revId: 'rev_comp', role: 'model' },
    { id: 'seg_call_a', kind: 'tool_pair', obj: callAObj.metadata.id },
    { id: 'seg_call_b', kind: 'tool_pair', obj: callBObj.metadata.id },
    { id: 'seg_intervening', kind: 'message', obj: interveningObj.metadata.id, msgId: 'msg_inter', revId: 'rev_inter', role: 'model' },
    { id: 'seg_res_b', kind: 'tool_pair', obj: resBObj.metadata.id },
    { id: 'seg_res_a', kind: 'tool_pair', obj: resAObj.metadata.id }
  ];

  const steps = [
    ...preparedContentObjectSteps([
      userObj, ...comp2.relatedContentObjects, comp2.content,
      callAObj, callBObj, interveningObj, resBObj, resAObj, authObj, recipeObj
    ], 'native_reorder_seed'),
    repo('Conversation').insert({ id: convId, title: 'Native Reorder', status: 'active', created_at: NOW, updated_at: NOW }),
    emptyConversationContextHandleStateStep(convId, NOW),
    repo('Turn').insert({ id: turnId, conversation_id: convId, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('AuthoritySnapshot').insert({ id: authId, turn_id: turnId, content_object_id: authObj.metadata.id, created_at: NOW })
  ];
  let parentNodeId = null;
  const nodes = [];
  for (let i = 0; i < segDefs.length; i += 1) {
    const def = segDefs[i];
    if (def.msgId) {
      steps.push(
        repo('Message').insert({ id: def.msgId, created_at: NOW, updated_at: NOW, deleted_at: null }),
        repo('MessageRevision').insert({
          id: def.revId, message_id: def.msgId, revision_seq: 1n, role: def.role,
          content_object_id: def.obj, created_at: NOW
        }),
        repo('ContextSegment').insert({ id: def.id, content_object_id: def.obj, segment_kind: def.kind, created_at: NOW }),
        repo('ContextSegmentSource').insert({
          id: `src_${def.id}`, segment_id: def.id, source_kind: 'message_revision',
          source_id: def.revId, source_revision: 1n, created_at: NOW
        })
      );
    } else {
      steps.push(
        repo('ContextSegment').insert({ id: def.id, content_object_id: def.obj, segment_kind: def.kind, created_at: NOW })
      );
    }
    const nodeId = `node_native_${i}`;
    nodes.push({ id: nodeId, parent_node_id: parentNodeId, segment_id: def.id, created_at: NOW });
    parentNodeId = nodeId;
  }
  const rootId = 'root_native_reorder';
  steps.push(
    repo('ContextSequenceNode').ensureContextSequenceNodes(nodes),
    repo('ContextSequenceRoot').insertWithNextSequence({
      id: rootId, conversation_id: convId, root_node_id: parentNodeId, tail_node_id: null,
      tail_segment_count: 0n, segment_count: BigInt(segDefs.length), estimated_tokens: 1000n, created_at: NOW
    }, { column: 'root_seq', scope: { conversation_id: convId } }),
    repo('ModelRequest').insert({
      id: reqId, turn_id: turnId, request_seq: 1n, authority_snapshot_id: authId,
      settings_snapshot_object_id: null, provider_id: h.providerId, model_id: h.modelId,
      context_window_tokens: 128000n, compression_threshold_tokens: 90000n, estimated_context_tokens: 1000n,
      recipe_object_id: recipeObj.metadata.id, status: 'prepared', terminal_state: null,
      usage_json: null, stream_stats_json: { attemptSeq: '1', socketGeneration: '0', retryReason: null },
      created_at: NOW, updated_at: NOW
    }),
    repo('Operation').insert({
      id: 'op_native_reorder', owner_kind: 'model_request', owner_id: reqId, operation_seq: 1n,
      tool_call_id: null, status: 'pending', created_at: NOW, updated_at: NOW
    }),
    repo('Attempt').insert({
      id: 'att_native_reorder', operation_id: 'op_native_reorder', attempt_seq: 1n,
      status: 'pending', created_at: NOW, updated_at: NOW, completed_at: null
    }),
    repo('ModelContextProjection').insert({
      id: 'proj_native_reorder', owner_kind: 'model_request', owner_id: reqId, root_id: rootId, purpose: 'request', created_at: NOW
    })
  );
  await database.transaction(steps);

  const spy = spyMaterializeContextContent(database);
  // First call: cold populate ordinary segments; native composition must NOT enter cache.
  const firstProjection = await projectRequestBytes(h.app.modelProvider, h.adapter, reqId);
  assert.equal(spy.calls[0].omittedIds.length, 0);

  // Second call: warm — ordinary segments omitted, native composition NEVER omitted or passed in knownIds!
  const warmProjection = await projectRequestBytes(h.app.modelProvider, h.adapter, reqId);
  const secondCall = spy.calls[1];
  assert.ok(secondCall.omittedIds.includes(userObj.metadata.id), 'Ordinary user message should be omitted on warm call');
  assert.ok(secondCall.omittedIds.includes(interveningObj.metadata.id), 'Ordinary assistant message should be omitted on warm call');
  assert.ok(secondCall.omittedIds.includes(callAObj.metadata.id), 'Ordinary tool_pair call should be omitted on warm call');
  assert.ok(secondCall.omittedIds.includes(resAObj.metadata.id), 'Ordinary tool_pair result should be omitted on warm call');
  assert.ok(
    !secondCall.knownIds.includes(comp2.content.metadata.id),
    'NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE must NEVER be cached in knownBodyContentObjectIds'
  );
  assert.ok(
    !secondCall.omittedIds.includes(comp2.content.metadata.id),
    'NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE must NEVER be omitted from transfer'
  );
  assert.ok(
    secondCall.transferredBytes < spy.calls[0].transferredBytes,
    `Warm transfer bytes (${secondCall.transferredBytes}) must drop sharply below cold (${spy.calls[0].transferredBytes})`
  );
  spy.restore();

  // Compare against a fresh cold database!
  const coldApp = await h.reopenCold();
  const coldProjection = await projectRequestBytes(coldApp.modelProvider, h.adapter, reqId);

  assert.equal(firstProjection.projectedJson, coldProjection.projectedJson);
  assert.equal(
    warmProjection.projectedJson,
    coldProjection.projectedJson,
    'Late native tool-result reordering & native composition projection must be bit-for-bit identical warm vs cold'
  );
  assert.deepEqual(warmProjection.full.context, coldProjection.full.context);
});

test('Stage C (c): 2049 段 agentLoop 句柄扫描命中 2048/2049 且第二轮正文搬运降至 0 字节', async (t) => {
  const h = await openStageCApp(t);
  const database = h.app.database;
  const store = h.app.contentStore;
  const convId = 'conv_2049_scan';
  const turnId = 'turn_2049_scan';
  const authId = 'auth_2049_scan';
  const total = 2049;

  // Build 2049 unique ordinary segments containing canonical work-env handles.
  const payloads = Array.from({ length: total }, (_, index) => ({
    content: JSON.stringify({ role: 'user', parts: [{ text: `seg-${index} work-env-agent-${index}` }] }),
    contentType: MESSAGE_CONTENT_TYPE
  }));
  const prepared = [];
  for (let offset = 0; offset < payloads.length; offset += 256) {
    prepared.push(...await store.prepareBatch(database, payloads.slice(offset, offset + 256)));
  }
  const compiledAuth = await makeAuthorityCompiler(h.providerId, h.modelId).compile({
    turnId, conversationId: convId, executorAgentId: 'stage-c-agent'
  });
  const authObj = await store.prepare(database, compiledAuth.authoritySnapshot.content, 'application/vnd.limcode.authority-snapshot+json');

  await database.transaction([
    repo('Conversation').insert({ id: convId, title: '2049 Scan', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: turnId, conversation_id: convId, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    ...preparedContentObjectSteps([authObj], 'auth_2049'),
    repo('AuthoritySnapshot').insert({ id: authId, turn_id: turnId, content_object_id: authObj.metadata.id, created_at: NOW })
  ]);

  // Commit the 2049 ContentObjects, ContextSegments, and ContextSequenceNodes in bounded transactions (<=128 nodes/batch).
  let parentNodeId = null;
  for (let offset = 0; offset < total; offset += 128) {
    const end = Math.min(total, offset + 128);
    const slice = prepared.slice(offset, end);
    const steps = [...preparedContentObjectSteps(slice, `co_2049_${offset}`)];
    const nodes = [];
    for (let i = offset; i < end; i += 1) {
      const segId = `seg_2049_${i}`;
      const nodeId = `node_2049_${i}`;
      steps.push(
        repo('ContextSegment').insert({
          id: segId,
          content_object_id: prepared[i].metadata.id,
          segment_kind: 'system',
          created_at: NOW
        }),
        repo('ContextSegmentSource').insert({
          id: `src_2049_${i}`,
          segment_id: segId,
          source_kind: 'system',
          source_id: segId,
          source_revision: 0n,
          created_at: NOW
        })
      );
      nodes.push({ id: nodeId, parent_node_id: parentNodeId, segment_id: segId, created_at: NOW });
      parentNodeId = nodeId;
    }
    steps.push(repo('ContextSequenceNode').ensureContextSequenceNodes(nodes));
    await database.transaction(steps);
  }
  const rootId = 'root_2049_scan';
  await database.transaction([
    repo('ContextSequenceRoot').insertWithNextSequence({
      id: rootId, conversation_id: convId, root_node_id: parentNodeId, tail_node_id: null,
      tail_segment_count: 0n, segment_count: BigInt(total), estimated_tokens: BigInt(total * 20), created_at: NOW
    }, { column: 'root_seq', scope: { conversation_id: convId } }),
    repo('ConversationContextHeadLink').insert({
      id: `head_${convId}`, conversation_id: convId, root_id: rootId, updated_at: NOW
    }),
    repo(CONTEXT_HANDLE_STATE_DOMAIN).insert({
      id: conversationContextHandleStateId(convId),
      conversation_id: convId,
      context_root_id: rootId,
      state: 'ready',
      revision: 0n,
      provenance_revision: 0n,
      content_object_id: null,
      requires_native_reset: 0n,
      created_at: NOW,
      updated_at: NOW
    })
  ]);

  // Spy on scanContextSegmentModelHandlesBatch on the shared CommonJS module to count hits vs misses!
  const spyBody = spyMaterializeContextContent(database);
  t.after(() => spyBody.restore());

  const originalBatchScan = modelHandleCatalog.scanContextSegmentModelHandlesBatch;
  const batchInvocations = [];
  modelHandleCatalog.scanContextSegmentModelHandlesBatch = (scope, items) => {
    const wrappedResult = originalBatchScan(scope, items);
    batchInvocations.push({ scope, count: items.length });
    return wrappedResult;
  };
  t.after(() => {
    modelHandleCatalog.scanContextSegmentModelHandlesBatch = originalBatchScan;
  });

  // Pass 1 through real agentLoop.freezeOrdinaryRequestRecipe (cold).
  const recipe1 = await h.app.agentLoop.freezeOrdinaryRequestRecipe({
    turnId,
    conversationId: convId,
    round: '1',
    headRootId: rootId,
    authoritySnapshotId: authId,
    tools: [],
    includeOpenTaskCompletionCheck: false
  });
  assert.equal(batchInvocations.length, 1);
  assert.equal(batchInvocations[0].count, total);
  assert.equal(spyBody.calls[0].omittedIds.length, 0);
  assert.ok(spyBody.calls[0].transferredBytes > 100_000);

  // Measure actual hit/miss count on Pass 2 directly against the exact same database scope!
  let pass2Misses = 0;
  const probeItems = payloads.map((entry, index) => ({
    segmentId: `seg_2049_${index}`,
    contentObjectId: prepared[index].metadata.id,
    content: () => {
      pass2Misses += 1;
      return entry.content;
    }
  }));
  const probeFacts = originalBatchScan(database, probeItems);
  assert.equal(pass2Misses, 1, 'After agentLoop round 1, hit-first batch scan over 2049 segments must hit 2048/2049 (1 miss)');
  assert.equal(probeFacts.length, total);

  // Pass 2 through real agentLoop.freezeOrdinaryRequestRecipe (warm): 0 body bytes transferred & identical recipe!
  const recipe2 = await h.app.agentLoop.freezeOrdinaryRequestRecipe({
    turnId,
    conversationId: convId,
    round: '1',
    headRootId: rootId,
    authoritySnapshotId: authId,
    tools: [],
    includeOpenTaskCompletionCheck: false
  });
  assert.equal(batchInvocations.length, 2);
  assert.equal(spyBody.calls[1].omittedIds.length, total, 'All 2049 ordinary bodies fit inside 4096-entry / 24 MiB LRU');
  assert.equal(spyBody.calls[1].transferredBytes, 0, 'Round 2 over 2049 cached segments transfers 0 body bytes');
  assert.deepEqual(recipe2, recipe1, 'Warm vs cold 2049-segment frozen recipe and handle catalog must be identical');
});

test('Stage C (d): openSocketGeneration、readFinalOutputFenceBundle 与合并配置读取调用方接通且语义等价', async (t) => {
  // 1. Verify shared loadRequestGenerationAndCompressionSettings caller wiring on ModelProviderControlPlane.
  let combinedCalls = 0;
  let separateGenCalls = 0;
  let separateCompCalls = 0;
  const mockCompressionSettings = {
    model: { providerConfigId: 'stage-c-provider', provider: 'openai-responses', model: 'gpt-6-astra' },
    modelProfile: {
      compressionThresholdTokens: 90000,
      contextWindowTokens: 128000,
      tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
    },
    compression: {
      enabled: false,
      methodKind: 'disabled',
      thresholdTokens: 90000,
      config: { id: 'disabled', name: 'Disabled', kind: 'disabled', trigger: { mode: 'manual' }, createdAt: 1, updatedAt: 1 }
    }
  };
  const mockGenerationSettings = {
    model: { providerConfigId: 'stage-c-provider', provider: 'openai-responses', model: 'gpt-6-astra' },
    generationConfig: { maxOutputTokens: 4096 },
    requestBody: {},
    thinkingControlledByBody: false
  };
  const combinedAuthority = {
    async loadRequestGenerationAndCompressionSettings() {
      combinedCalls += 1;
      return { generation: mockGenerationSettings, compression: mockCompressionSettings };
    },
    async loadRequestGenerationSettings() {
      separateGenCalls += 1;
      return mockGenerationSettings;
    },
    async loadRequestCompressionSettings() {
      separateCompCalls += 1;
      return mockCompressionSettings;
    }
  };

  const h = await openStageCApp(t, { compressionSettingsAuthority: combinedAuthority });
  const database = h.app.database;
  let openSocketCalls = 0;
  let fenceBundleCalls = 0;
  const origOpenSocket = database.openSocketGeneration.bind(database);
  const origFenceBundle = database.readFinalOutputFenceBundle.bind(database);
  database.openSocketGeneration = async (input) => {
    openSocketCalls += 1;
    return origOpenSocket(input);
  };
  database.readFinalOutputFenceBundle = async (input) => {
    fenceBundleCalls += 1;
    return origFenceBundle(input);
  };
  t.after(() => {
    database.openSocketGeneration = origOpenSocket;
    database.readFinalOutputFenceBundle = origFenceBundle;
  });

  const conv = await h.createConversation('conv_stage_c_wiring');
  const run = await conv.runInput('hello stage c wiring');
  assert.equal(run.terminalStatus, 'completed');

  // Shared config read was used once, never falling back to separate reads.
  assert.ok(combinedCalls >= 1, 'Expected loadRequestGenerationAndCompressionSettings to be invoked');
  assert.equal(separateGenCalls, 0, 'Must not call separate loadRequestGenerationSettings when combined method exists');
  assert.equal(separateCompCalls, 0, 'Must not call separate loadRequestCompressionSettings when combined method exists');

  // openSocketGeneration & finalOutputFenceRead worker RPCs were used in the real dispatch + agent loop!
  assert.ok(openSocketCalls >= 1, 'ModelProviderControlPlane must invoke database.openSocketGeneration');
  assert.ok(fenceBundleCalls >= 1, 'AutomaticRuntimeDeliveryRouter must invoke database.readFinalOutputFenceBundle');

  // 2. Verify Provider preflight runs BEFORE openSocketGeneration (if preflight throws, openSocketGeneration is NOT invoked).
  const preflightConv = await h.createConversation('conv_preflight_order');
  const openBeforePreflightFail = openSocketCalls;
  const failingAdapter = {
    providerId: h.providerId,
    prepareFullRequest() {
      throw new Error('preflight-rejected-before-socket-open');
    },
    async sendFullRequest() {
      throw new Error('sendFullRequest must not run after preflight failure');
    }
  };
  const admitted = await h.app.turns.input({
    source: { kind: 'command', key: 'preflight:1' },
    ...preflightConv.lease(),
    content: JSON.stringify({ role: 'user', parts: [{ text: 'trigger preflight fail' }] })
  });
  const [authRow] = (await database.snapshot([
    repo('AuthoritySnapshot').list({ where: { turn_id: admitted.turnId }, limit: 2 })
  ])).snapshot[0];
  const [headRow] = (await database.snapshot([
    repo('ConversationContextHeadLink').list({ where: { conversation_id: preflightConv.id }, limit: 2 })
  ])).snapshot[0];
  const created = await h.app.modelProvider.createModelRequest({
    turnId: admitted.turnId,
    contextRootId: headRow.root_id,
    authoritySnapshotId: authRow.id,
    idempotencyKey: 'preflight-order-req',
    recipe: { round: '1', tools: [], attachmentCatalogState: { catalog: [], placements: [] }, modelHandleCatalog: { entries: [] } }
  });
  await assert.rejects(
    h.app.modelProvider.dispatch(created.modelRequestId, failingAdapter),
    /preflight-rejected-before-socket-open/
  );
  assert.equal(
    openSocketCalls,
    openBeforePreflightFail,
    'Provider preflight failure must abort BEFORE invoking openSocketGeneration'
  );

  // 3. Verify establishFinalOutputFence still refuses an anomalous delivery with a DIFFERENT target_conversation_id!
  const convA = 'conv_fence_equiv_a';
  const convB = 'conv_fence_equiv_b';
  const turnA = 'turn_fence_equiv_a';
  const reqA = 'req_fence_equiv_a';
  const authA = 'auth_fence_equiv_a';
  const store = h.app.contentStore;
  const authDoc = await store.prepare(database, JSON.stringify({ turnId: turnA }), 'application/vnd.limcode.authority-snapshot+json');
  const recipeDoc = await store.prepare(database, JSON.stringify({ round: '1' }), 'application/vnd.limcode.model-request-recipe+json');
  await database.transaction([
    ...preparedContentObjectSteps([authDoc, recipeDoc], 'fence_equiv_seed'),
    repo('Conversation').insert({ id: convA, title: 'A', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Conversation').insert({ id: convB, title: 'B', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: turnA, conversation_id: convA, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('AuthoritySnapshot').insert({ id: authA, turn_id: turnA, content_object_id: authDoc.metadata.id, created_at: NOW }),
    repo('ModelRequest').insert({
      id: reqA, turn_id: turnA, request_seq: 1n, authority_snapshot_id: authA, settings_snapshot_object_id: null,
      provider_id: h.providerId, model_id: h.modelId, context_window_tokens: 128000n,
      compression_threshold_tokens: 90000n, estimated_context_tokens: 100n,
      recipe_object_id: recipeDoc.metadata.id, status: 'prepared', terminal_state: null,
      usage_json: null, stream_stats_json: { attemptSeq: '1', socketGeneration: '0', retryReason: null },
      created_at: NOW, updated_at: NOW
    }),
    repo('Operation').insert({
      id: 'op_fence_equiv_a', owner_kind: 'model_request', owner_id: reqA, operation_seq: 1n,
      tool_call_id: null, status: 'pending', created_at: NOW, updated_at: NOW
    }),
    repo('Attempt').insert({
      id: 'att_fence_equiv_a', operation_id: 'op_fence_equiv_a', attempt_seq: 1n,
      status: 'pending', created_at: NOW, updated_at: NOW, completed_at: null
    }),
    repo('RuntimeInboxItem').insert({
      id: 'inbox_anomalous_conv', dedupe_key: 'anomalous:1', source_kind: 'collaboration_message',
      source_id: 'collab_anomalous', state: 'routed', created_at: NOW, updated_at: NOW
    }),
    repo('RuntimeDelivery').insert({
      id: 'deliv_anomalous_conv', inbox_item_id: 'inbox_anomalous_conv',
      target_conversation_id: convB, target_turn_id: turnA,
      phase: 'current_turn', state: 'pending', attempt_seq: 1n, failure_reason: null,
      created_at: NOW, updated_at: NOW
    })
  ]);
  await database.openSocketGeneration({
    modelRequestId: reqA,
    attemptSeq: 1n,
    expectedStats: { attemptSeq: '1', socketGeneration: '0', retryReason: null },
    now: NOW
  });
  await database.cancelCurrentModelRequest({
    modelRequestId: reqA,
    terminalState: 'cancelled',
    now: NOW
  });
  const router = new kernel.AutomaticRuntimeDeliveryRouter(database, store);
  const fenceReadsBefore = fenceBundleCalls;
  const refused = await router.establishFinalOutputFence({ turnId: turnA, modelRequestId: reqA });
  assert.equal(refused.established, false, 'Anomalous delivery with mismatched target_conversation_id must still refuse fence fail-closed');
  assert.equal(fenceBundleCalls - fenceReadsBefore, 1);

  // Clear the anomalous delivery and confirm fence establishes & replays idempotently.
  await database.transaction([
    repo('RuntimeDelivery').update('deliv_anomalous_conv', {
      state: 'failed',
      failure_reason: 'test-cleared',
      updated_at: NOW
    })
  ]);
  const established = await router.establishFinalOutputFence({ turnId: turnA, modelRequestId: reqA });
  assert.equal(established.established, true);
  const replayed = await router.establishFinalOutputFence({ turnId: turnA, modelRequestId: reqA });
  assert.equal(replayed.established, true);
  assert.equal(replayed.fenceId, established.fenceId);
});

test('Stage C (e): runtimeBackupWorker.js 干净打包、无 pdf-lib，且在裁剪与校验脚本完整登记', async () => {
  assert.equal(
    BOOT_CRITICAL_WORKERS['backend/reliableKernel/runtimeBackupWorker'],
    'backend/reliableKernel/runtimeBackupWorker.ts'
  );
  const workerBundlePath = path.join(compiled, 'backend/reliableKernel/runtimeBackupWorker.js');
  const bundleSource = await fs.readFile(workerBundlePath, 'utf8');
  assert.ok(bundleSource.length > 0, 'runtimeBackupWorker.js bundle must be non-empty');
  assert.equal(bundleSource.includes('pdf-lib'), false, 'runtimeBackupWorker.js must contain 0 pdf-lib references');

  const pruneScript = await fs.readFile(path.resolve('scripts/reliable-kernel/prune-package-dist.mjs'), 'utf8');
  assert.ok(
    pruneScript.includes("'backend/reliableKernel/runtimeBackupWorker.js'"),
    'prune-package-dist.mjs seedPaths must register runtimeBackupWorker.js'
  );

  const packageValidator = await fs.readFile(path.resolve('scripts/reliable-kernel/validators/package.mjs'), 'utf8');
  assert.ok(
    packageValidator.includes("['dist/extension/backend/reliableKernel/runtimeBackupWorker.js', 'worker']"),
    'validators/package.mjs DIRNAME_ENTRY_BOUNDARIES must register runtimeBackupWorker.js as worker'
  );
  assert.ok(
    packageValidator.includes("'dist/extension/backend/reliableKernel/runtimeBackupWorker.js'"),
    'validators/package.mjs INTERNAL_STRUCTURED_CLONE_PATHS must register runtimeBackupWorker.js'
  );
});
