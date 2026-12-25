import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createHistoryFixture, flushMicrotasks } from './ui-history-fixture.mjs';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const kernel = require(path.join(compiled, 'backend/reliableKernel/index.js'));
const sharedFeed = require(path.join(compiled, 'shared/reliableKernelClientFeed.js'));
const { displayConversationTitle } = require(path.join(compiled, 'shared/conversationTitle.js'));
const {
  CLIENT_SNAPSHOT_MAX_BYTES
} = require(path.join(compiled, 'backend/reliableKernel/clientFeedBounds.js'));
const {
  getPrecomputedClientWireBytes
} = require(path.join(compiled, 'backend/reliableKernel/clientWireData.js'));
const {
  ReliableKernelWebviewFeedBridge
} = require(path.join(compiled, 'backend/reliableKernel/webviewFeedBridge.js'));
const {
  ConversationHistoryContentReader,
  conversationHistoryPresentationFromBytes
} = require(path.join(compiled, 'backend/application/reliableKernel/conversationHistoryProjection.js'));

const NOW = '2026-10-20T00:00:00.000Z';
const insert = (domain, record) => kernel.DOMAIN_REPOSITORIES.domain(domain).insert(record);
const update = (domain, id, patch) => kernel.DOMAIN_REPOSITORIES.domain(domain).update(id, patch);

const immediate = () => new Promise((resolve) => setImmediate(resolve));
async function when(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
    await immediate();
  }
}

async function openFeedFixture(t, conversationId = 'conv-main') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'limcode-stage-bc-feed-'));
  const root = await kernel.resetCandidateRuntimeRoot(dir);
  const database = await kernel.RuntimeDatabase.open(root.authority);
  const contentStore = kernel.ContentAddressedStore.forDatabase(root.authority, database);
  const feed = new kernel.BoundedClientFeed(database);
  const errors = [];
  const bridge = new ReliableKernelWebviewFeedBridge(
    feed,
    { async read() { throw new Error('unexpected detail read'); } },
    (error) => { errors.push(error); }
  );
  t.after(async () => {
    bridge.close();
    feed.close();
    await database.close().catch(() => undefined);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  await database.transaction([
    insert('Conversation', { id: conversationId, title: 'Main Conv', status: 'active', created_at: NOW, updated_at: NOW }),
    insert('Conversation', { id: 'conv-peer', title: 'Peer Conv', status: 'active', created_at: NOW, updated_at: NOW })
  ]);

  let snapshotReads = 0;
  const origSnapshot = database.clientProjectionSnapshot.bind(database);
  database.clientProjectionSnapshot = (...args) => {
    snapshotReads += 1;
    return origSnapshot(...args);
  };

  const posted = [];
  const webview = {
    async postMessage(message) {
      posted.push(structuredClone(message));
      return true;
    }
  };
  const clientId = bridge.attach(webview, {
    kind: 'mainPanel',
    panelId: 'panel-1',
    conversationId
  });
  bridge.reconnect(clientId, conversationId);
  await when(() => posted.some((msg) => msg.type === sharedFeed.RELIABLE_KERNEL_SNAPSHOT_MESSAGE));
  const initialSnapshot = posted.find((msg) => msg.type === sharedFeed.RELIABLE_KERNEL_SNAPSHOT_MESSAGE);
  const initialApplied = sharedFeed.applyReliableKernelDataMessage(
    sharedFeed.createEmptyReliableKernelClientState(),
    initialSnapshot
  );
  assert.equal(initialApplied.snapshotRequired, false);
  await bridge.handleControl(clientId, initialApplied.ack);

  return {
    database,
    contentStore,
    feed,
    bridge,
    clientId,
    conversationId,
    posted,
    errors,
    initialSnapshot,
    initialState: initialApplied.state,
    getSnapshotReads: () => snapshotReads
  };
}

test('(a) hidden-tab pause with 0 commits resumes instantly with 0 snapshot rebuilds and cleans up on detach', async (t) => {
  const h = await openFeedFixture(t);
  const { sessionId, navigationGeneration } = h.initialSnapshot;
  assert.equal(h.getSnapshotReads(), 1);
  assert.equal(h.feed.inspectSession(sessionId).paused, false);

  const countBeforeHide = h.posted.length;
  h.bridge.setVisible(h.clientId, false);
  assert.equal(h.feed.inspectSession(sessionId).paused, true, 'hiding tab must pause, not destroy, live feed session');

  await immediate();
  assert.equal(h.posted.length, countBeforeHide, '0 frames posted while hidden');
  assert.equal(h.getSnapshotReads(), 1, '0 snapshot reads while hidden');

  h.bridge.setVisible(h.clientId, true);
  await immediate();
  assert.equal(h.feed.inspectSession(sessionId).paused, false);
  assert.equal(h.getSnapshotReads(), 1, 'instant resume with 0 commits must perform 0 snapshot rebuilds');
  assert.equal(h.posted.length, countBeforeHide, '0 frames posted on idle resume');

  // Verify an in-flight ACK arriving right after hide settles cleanly and preserves session reuse.
  await h.database.transaction([
    update('Conversation', 'conv-peer', { title: 'Before Hide', updated_at: '2026-10-20T00:00:05.000Z' })
  ]);
  await when(() => h.posted.length > countBeforeHide);
  const changesBeforeHide = h.posted.at(-1);
  assert.equal(changesBeforeHide.type, sharedFeed.RELIABLE_KERNEL_CHANGES_MESSAGE);
  assert.equal(changesBeforeHide.sessionId, sessionId);
  assert.equal(changesBeforeHide.navigationGeneration, navigationGeneration);
  assert.equal(h.feed.inspectSession(sessionId).inflightMessageSeq, changesBeforeHide.messageSeq);

  // Hide BEFORE ACK arrives, then deliver the in-flight ACK while hidden.
  h.bridge.setVisible(h.clientId, false);
  const applied = sharedFeed.applyReliableKernelDataMessage(h.initialState, changesBeforeHide);
  assert.equal(applied.snapshotRequired, false);
  await h.bridge.handleControl(h.clientId, applied.ack);
  assert.equal(h.feed.inspectSession(sessionId).inflightMessageSeq, null, 'in-flight ACK settles while paused');
  assert.equal(h.feed.inspectSession(sessionId).paused, true);

  // Reveal: still 0 snapshot rebuilds, same sessionId.
  h.bridge.setVisible(h.clientId, true);
  await immediate();
  assert.equal(h.getSnapshotReads(), 1);
  assert.equal(h.feed.inspectSession(sessionId).paused, false);

  // Dispose / detach tears down the session cleanly.
  h.bridge.setVisible(h.clientId, false);
  h.bridge.detach(h.clientId);
  await immediate();
  assert.throws(() => h.feed.inspectSession(sessionId), /Unknown bounded client feed session/);
  assert.deepEqual(h.errors, []);
});

test('(b) hidden-tab pause with <=8 small commits flushes compacted delta and replays transient overlay on resume', async (t) => {
  const h = await openFeedFixture(t);
  const { sessionId, navigationGeneration } = h.initialSnapshot;
  const countBeforeHide = h.posted.length;

  h.bridge.setVisible(h.clientId, false);
  assert.equal(h.feed.inspectSession(sessionId).paused, true);

  // Commit 4 small updates while hidden.
  for (let i = 1; i <= 4; i += 1) {
    await h.database.transaction([
      update('Conversation', 'conv-peer', {
        title: `Peer Update ${i}`,
        updated_at: `2026-10-20T00:00:1${i}.000Z`
      })
    ]);
  }

  // Stream transient overlay deltas while hidden.
  h.bridge.broadcastTransient({
    conversationId: h.conversationId,
    turnId: 'turn-live',
    modelRequestId: 'req-live',
    requestSeq: '1',
    providerId: 'provider-1',
    modelId: 'model-1',
    attemptSeq: '1',
    socketGeneration: '1',
    afterCommitSeq: '1',
    observedAt: NOW,
    event: {
      kind: 'output_delta',
      streamSeq: '1',
      content: { type: 'text_delta', text: 'Hidden streaming ' }
    }
  });
  h.bridge.broadcastTransient({
    conversationId: h.conversationId,
    turnId: 'turn-live',
    modelRequestId: 'req-live',
    requestSeq: '1',
    providerId: 'provider-1',
    modelId: 'model-1',
    attemptSeq: '1',
    socketGeneration: '1',
    afterCommitSeq: '1',
    observedAt: NOW,
    event: {
      kind: 'output_delta',
      streamSeq: '2',
      content: { type: 'text_delta', text: 'delta payload!' }
    }
  });

  await immediate();
  assert.equal(h.posted.length, countBeforeHide, 'nothing posted to webview while hidden');
  assert.equal(h.getSnapshotReads(), 1, '0 snapshot reads while hidden');
  const pausedView = h.feed.inspectSession(sessionId);
  assert.equal(pausedView.snapshotRequired, false);
  assert.equal(pausedView.queuedBatches, 1, 'repeated updates to same record compact into 1 queued batch');

  // Reveal tab: flushes durable delta AND replays cumulative transient overlay on the same session.
  h.bridge.setVisible(h.clientId, true);
  await when(() =>
    h.posted.some((msg, idx) => idx >= countBeforeHide && msg.type === sharedFeed.RELIABLE_KERNEL_CHANGES_MESSAGE)
    && h.posted.some((msg, idx) => idx >= countBeforeHide && msg.type === sharedFeed.RELIABLE_KERNEL_TRANSIENT_SNAPSHOT_MESSAGE)
  );

  assert.equal(h.getSnapshotReads(), 1, 'delta resume must not trigger a snapshot rebuild');
  const resumedFrames = h.posted.slice(countBeforeHide);
  const changesFrame = resumedFrames.find((msg) => msg.type === sharedFeed.RELIABLE_KERNEL_CHANGES_MESSAGE);
  const transientFrame = resumedFrames.find((msg) => msg.type === sharedFeed.RELIABLE_KERNEL_TRANSIENT_SNAPSHOT_MESSAGE);

  assert.equal(changesFrame.sessionId, sessionId);
  assert.equal(changesFrame.navigationGeneration, navigationGeneration);
  assert.equal(changesFrame.messageSeq, '2');
  const applied = sharedFeed.applyReliableKernelDataMessage(h.initialState, changesFrame);
  assert.equal(applied.snapshotRequired, false);
  assert.equal(applied.state.records.Conversation['conv-peer'].title, 'Peer Update 4');
  await h.bridge.handleControl(h.clientId, applied.ack);

  assert.equal(transientFrame.sessionId, sessionId);
  assert.equal(transientFrame.navigationGeneration, navigationGeneration);
  assert.equal(transientFrame.modelRequestId, 'req-live');
  assert.equal(transientFrame.headStreamSeq, '2');
  const combinedText = transientFrame.events.map((item) => item.event.content?.text ?? '').join('');
  assert.equal(combinedText, 'Hidden streaming delta payload!');
  assert.deepEqual(h.errors, []);
});

test('(c) hidden-tab pause with queue overflow runs 0 SQL while hidden and falls back to bounded snapshot on resume', async (t) => {
  const h = await openFeedFixture(t);
  const { sessionId, navigationGeneration } = h.initialSnapshot;

  // Seed one active Turn + AuthoritySnapshot + recipe object so ModelRequests are visible in the active conversation.
  const authObj = await h.contentStore.ingest(h.database, JSON.stringify({ version: 1 }), 'application/json');
  const recipeObj = await h.contentStore.ingest(h.database, JSON.stringify({ version: 1 }), 'application/json');
  await h.database.transaction([
    insert('Turn', {
      id: 'turn-overflow',
      conversation_id: h.conversationId,
      status: 'active',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: null
    }),
    insert('AuthoritySnapshot', {
      id: 'auth-overflow',
      turn_id: 'turn-overflow',
      content_object_id: authObj.id,
      created_at: NOW
    })
  ]);
  await when(() => h.posted.at(-1)?.type === sharedFeed.RELIABLE_KERNEL_CHANGES_MESSAGE);
  const preHideApplied = sharedFeed.applyReliableKernelDataMessage(h.initialState, h.posted.at(-1));
  assert.equal(preHideApplied.snapshotRequired, false);
  await h.bridge.handleControl(h.clientId, preHideApplied.ack);

  const countBeforeHide = h.posted.length;
  h.bridge.setVisible(h.clientId, false);
  assert.equal(h.feed.inspectSession(sessionId).paused, true);

  // Build ~28 KiB ModelRequest usage_json summaries (within 32 KiB ModelRequest limit):
  // 20 requests per commit (~580 KiB) cannot merge into one 1 MiB batch, so after 2 commits queue grows
  // and by commit 8 (>4 MiB queued bytes) queue_limit triggers snapshotRequired with 0 SQL while hidden!
  const streamStats = {
    attemptSeq: '1',
    socketGeneration: '0',
    retryReason: null
  };
  const largeUsage = {
    promptTokenCount: 10,
    candidatesTokenCount: 5,
    totalTokenCount: 15,
    tokenEstimator: 'y'.repeat(28_000)
  };

  let reqCounter = 0;
  for (let batch = 0; batch < 9; batch += 1) {
    const steps = [];
    for (let i = 0; i < 20; i += 1) {
      reqCounter += 1;
      const reqId = `mr-overflow-${reqCounter}`;
      const opId = `op-overflow-${reqCounter}`;
      steps.push(
        insert('ModelRequest', {
          id: reqId,
          turn_id: 'turn-overflow',
          authority_snapshot_id: 'auth-overflow',
          settings_snapshot_object_id: null,
          recipe_object_id: recipeObj.id,
          request_seq: BigInt(reqCounter),
          provider_id: 'provider-1',
          model_id: 'model-1',
          context_window_tokens: 100000n,
          compression_threshold_tokens: 90000n,
          estimated_context_tokens: 100n,
          status: 'prepared',
          terminal_state: null,
          usage_json: largeUsage,
          stream_stats_json: streamStats,
          created_at: NOW,
          updated_at: NOW
        }),
        insert('Operation', {
          id: opId,
          owner_kind: 'model_request',
          owner_id: reqId,
          operation_seq: 1n,
          tool_call_id: null,
          status: 'pending',
          created_at: NOW,
          updated_at: NOW
        }),
        insert('Attempt', {
          id: `att-overflow-${reqCounter}`,
          operation_id: opId,
          attempt_seq: 1n,
          status: 'pending',
          completed_at: null,
          created_at: NOW,
          updated_at: NOW
        })
      );
    }
    await h.database.transaction(steps);
    if (batch === 1) {
      const midView = h.feed.inspectSession(sessionId);
      assert.equal(midView.snapshotRequired, false, '2 batches (~1.16 MiB) stay within 4 MiB queue');
      assert.equal(midView.queuedBatches, 2, 'two >500KB batches sit separately in bounded queue');
    }
  }

  await immediate();
  const pausedView = h.feed.inspectSession(sessionId);
  assert.equal(pausedView.snapshotRequired, true, 'queue overflow while hidden must mark snapshotRequired');
  assert.equal(pausedView.queuedBatches, 0, 'overflow drops queued batches and coalesces to 1-bit snapshotRequired');
  assert.equal(pausedView.queuedBytes, 0);
  assert.equal(h.getSnapshotReads(), 1, 'overflow while hidden must NOT run SQLite snapshot reads until revealed');
  assert.equal(h.posted.length, countBeforeHide, '0 frames posted while hidden');

  // Reveal tab: performs 1 bounded snapshot fallback on the SAME sessionId.
  h.bridge.setVisible(h.clientId, true);
  await when(() =>
    h.posted.some((msg, idx) => idx >= countBeforeHide && msg.type === sharedFeed.RELIABLE_KERNEL_SNAPSHOT_MESSAGE)
  );
  assert.equal(h.getSnapshotReads(), 2, 'exactly 1 snapshot rebuild upon resume after overflow');
  const fallbackSnapshot = h.posted.slice(countBeforeHide).find((msg) => msg.type === sharedFeed.RELIABLE_KERNEL_SNAPSHOT_MESSAGE);
  assert.equal(fallbackSnapshot.sessionId, sessionId);
  assert.equal(fallbackSnapshot.navigationGeneration, navigationGeneration);
  const applied = sharedFeed.applyReliableKernelDataMessage(preHideApplied.state, fallbackSnapshot);
  assert.equal(applied.snapshotRequired, false);
  assert.equal(Object.keys(applied.state.records.ModelRequest).length, reqCounter);
  await h.bridge.handleControl(h.clientId, applied.ack);
  assert.equal(h.feed.inspectSession(sessionId).snapshotRequired, false);
  assert.deepEqual(h.errors, []);
});

test('(d) oversized snapshot trimming enforces exact final byte bound, preserves causal bundles, and avoids per-iteration full wireBytes', async () => {
  // Construct a >7 MiB snapshot projection with messages + linked ModelRequests + ToolCalls + 1 protected active message.
  const activeConversationId = 'conv-oversized';
  const messages = [];
  const turns = [];
  const messageTurnLinks = [];
  const modelRequests = [];
  const modelRequestMessageLinks = [];
  const toolCalls = [];
  const toolCallSourceLinks = [];
  const conversations = [{ id: activeConversationId, title: 'Active', status: 'active', created_at: NOW, updated_at: NOW }];

  // 220 messages (~1.8 KiB each) + 220 linked ModelRequests (~29 KiB each) => ~7+ MiB AFTER summary projection!
  const summaryPad = 'p'.repeat(1800);
  const bigStreamStats = {
    attemptSeq: 1,
    socketGeneration: 1,
    retryReason: null,
    thinkingSelection: { detail: 'n'.repeat(28_000) }
  };

  for (let i = 1; i <= 220; i += 1) {
    const messageId = `msg-${String(i).padStart(3, '0')}`;
    const turnId = `turn-${String(i).padStart(3, '0')}`;
    const requestId = `req-${String(i).padStart(3, '0')}`;
    const toolId = `tool-${String(i).padStart(3, '0')}`;
    const isProtected = i === 1;
    messages.push({
      id: messageId,
      conversation_id: activeConversationId,
      role: 'model',
      message_seq: String(i),
      display_seq: String(i),
      content_preview: `${messageId}-${summaryPad}`,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null
    });
    turns.push({
      id: turnId,
      conversation_id: activeConversationId,
      status: isProtected ? 'active' : 'terminated',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: isProtected ? null : NOW
    });
    messageTurnLinks.push({ id: `mtl-${i}`, message_id: messageId, turn_id: turnId, role: 'output', created_at: NOW });
    modelRequests.push({
      id: requestId,
      turn_id: turnId,
      request_seq: String(i),
      status: isProtected ? 'streaming' : 'terminal',
      terminal_state: isProtected ? null : 'completed',
      usage_json: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
      stream_stats_json: bigStreamStats
    });
    modelRequestMessageLinks.push({ id: `mrml-${i}`, model_request_id: requestId, message_id: messageId });
    toolCalls.push({ id: toolId, turn_id: turnId, name: 'read_file', status: isProtected ? 'running' : 'terminal' });
    toolCallSourceLinks.push({ id: `tcsl-${i}`, tool_call_id: toolId, message_id: messageId, model_request_id: requestId });
  }
  for (let i = 1; i <= 180; i += 1) {
    conversations.push({
      id: `conv-other-${i}`,
      title: `Other ${i} ${summaryPad}`,
      status: 'active',
      created_at: NOW,
      updated_at: NOW
    });
  }

  const collaborationMessages = Array.from({ length: 180 }, (_, i) => ({
    id: `collab-${i + 1}`,
    text_preview: `collab-${i + 1}-${summaryPad}`,
    created_at: NOW
  }));

  const oversizedProjection = {
    navigationSummary: { conversations },
    activeConversationWindow: {
      conversationId: activeConversationId,
      visibleMessageCount: '180',
      messages,
      conversationProjectLinks: [],
      projectContexts: [],
      agentConversationLinks: [],
      conversationReuseLinks: [],
      conversationBranchLinks: [],
      conversationOriginLinks: [],
      commandReceipts: [],
      compressionBlocks: [],
      queuedTurnIntents: []
    },
    activeTurnSummary: {
      turns,
      executionLeases: [],
      turnTerminations: [],
      turnExecutorLinks: [],
      modelRequests,
      modelContextProjections: [],
      modelRequestMessageLinks
    },
    activeToolAndInteractionSummary: {
      messageTurnLinks,
      toolCalls,
      toolCallSourceLinks,
      toolCallPolicySnapshots: [],
      toolCallEvents: [],
      toolExecutions: [],
      toolOutcomes: [],
      toolModelResults: [],
      toolResultArtifacts: [],
      interactionRequests: [],
      interactionOwnerLinks: [],
      interactionToolCallLinks: [],
      interactionResponses: [],
      fileChangeSets: [],
      fileChangeSetMembers: [],
      fileChangeDecisions: [],
      fileMutationReceipts: [],
      fileMutationReceiptMembers: [],
      processes: [],
      processOriginLinks: [],
      processOutputChunks: [],
      processReceipts: []
    },
    subagentDeliverySummary: {
      childExecutions: [],
      childExecutionParentLinks: [],
      childExecutionTurnLinks: [],
      childExecutionActiveTurnLinks: [],
      childTurns: [],
      childExecutionLeases: [],
      childTurnTerminations: [],
      childTurnExecutorLinks: [],
      childExecutionActivities: [],
      answerBridges: [],
      answerSubmissions: [],
      collaborationMessages,
      collaborationMessageSourceLinks: [],
      collaborationMessageTargetLinks: [],
      collaborationMessageReplyLinks: [],
      collaborationRequests: [],
      collaborationRequestTurnLinks: [],
      collaborationPeerConversations: [],
      runtimeDeliveries: [],
      runtimeDeliveryIntentLinks: [],
      runtimeInboxItems: []
    }
  };

  const rawBytes = Buffer.byteLength(JSON.stringify(oversizedProjection), 'utf8');
  assert.ok(rawBytes > CLIENT_SNAPSHOT_MAX_BYTES + 1_000_000, `fixture must exceed 5 MiB bound (got ${rawBytes})`);

  const stubDb = {
    hostBootId: 'host-trim',
    binding: { dataSetId: 'ds-1', rootInstanceId: 'ri-1', rootGeneration: 1 },
    async externalDataVersion() { return '1'; },
    async externalClientChanges() { return []; },
    resetExternalClientChanges() {},
    async clientProjectionSnapshotAndSubscribe(_convId, _cb) {
      return {
        barrier: { snapshotCommitSeq: '10', snapshot: oversizedProjection },
        unsubscribe() {}
      };
    }
  };

  const feed = new kernel.BoundedClientFeed(stubDb);
  let fullSnapshotStringifyCalls = 0;
  let candidateArrayStringifyCalls = 0;
  const origStringify = JSON.stringify;
  JSON.stringify = function trackedStringify(value, ...rest) {
    if (value && typeof value === 'object' && !Array.isArray(value) && value.type === sharedFeed.RELIABLE_KERNEL_SNAPSHOT_MESSAGE) {
      fullSnapshotStringifyCalls += 1;
    } else if (Array.isArray(value) && value.length > 10) {
      candidateArrayStringifyCalls += 1;
    }
    return origStringify.call(JSON, value, ...rest);
  };
  let delivered;
  try {
    await feed.connect({
      activeConversationId,
      send(frame) { delivered = frame; }
    });
  } finally {
    JSON.stringify = origStringify;
    feed.close();
  }

  assert.ok(delivered);
  const exactBytes = Buffer.byteLength(JSON.stringify(delivered), 'utf8');
  assert.ok(exactBytes <= CLIENT_SNAPSHOT_MAX_BYTES, `final snapshot ${exactBytes} must be <= ${CLIENT_SNAPSHOT_MAX_BYTES}`);
  assert.equal(getPrecomputedClientWireBytes(delivered), exactBytes, 'precomputed wire bytes must match exact final length');
  assert.equal(fullSnapshotStringifyCalls, 2, 'enforceSnapshotBounds must stringify full snapshot only twice (initial + final check)');
  assert.equal(candidateArrayStringifyCalls, 0, 'candidate array weights must be computed incrementally, not via wireBytes(values)');

  // Verify protected active message & causal bundle integrity.
  const remainingMessages = delivered.projections.activeConversationWindow.messages;
  const remainingMessageIds = new Set(remainingMessages.map((m) => m.id));
  assert.ok(remainingMessageIds.has('msg-001'), 'protected active message must survive trimming');
  assert.ok(remainingMessages.length < 220, 'older unprotected messages should be trimmed');

  const remainingRequestIds = new Set(delivered.projections.activeTurnSummary.modelRequests.map((r) => r.id));
  const remainingToolIds = new Set(delivered.projections.activeToolAndInteractionSummary.toolCalls.map((tc) => tc.id));
  for (const link of delivered.projections.activeTurnSummary.modelRequestMessageLinks) {
    assert.ok(remainingMessageIds.has(link.message_id), 'no orphan modelRequestMessageLink.message_id');
    assert.ok(remainingRequestIds.has(link.model_request_id), 'no orphan modelRequestMessageLink.model_request_id');
  }
  for (const link of delivered.projections.activeToolAndInteractionSummary.toolCallSourceLinks) {
    assert.ok(remainingToolIds.has(link.tool_call_id), 'no orphan toolCallSourceLink.tool_call_id');
    assert.ok(remainingMessageIds.has(link.message_id), 'no orphan toolCallSourceLink.message_id');
    assert.ok(remainingRequestIds.has(link.model_request_id), 'no orphan toolCallSourceLink.model_request_id');
  }
});

test('(e1) ConversationHistoryContentReader reuses immutable cold previews and uses bounded chunk reads for large text/plain', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'limcode-stage-bc-preview-'));
  const root = await kernel.resetCandidateRuntimeRoot(dir);
  const database = await kernel.RuntimeDatabase.open(root.authority);
  const contentStore = kernel.ContentAddressedStore.forDatabase(root.authority, database);
  t.after(async () => {
    await database.close().catch(() => undefined);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  const stats = { read: 0, readChunk: 0, readMany: 0, chunkMaxBytes: [] };
  const trackedStore = {
    async read(meta) {
      stats.read += 1;
      return contentStore.read(meta);
    },
    async readMany(metas) {
      stats.readMany += 1;
      return contentStore.readMany(metas);
    },
    async readChunk(meta, offset, maxBytes) {
      stats.readChunk += 1;
      stats.chunkMaxBytes.push(maxBytes);
      return contentStore.readChunk(meta, offset, maxBytes);
    }
  };
  const reader = new ConversationHistoryContentReader(database, trackedStore);

  // 1. Ordinary JSON message body: concurrent + repeated reads hit immutable contentObjectId cache.
  const largeJsonBody = JSON.stringify({
    role: 'user',
    parts: [{ text: `问题开头 ${'测试正文'.repeat(4000)}` }]
  });
  const jsonMeta = await contentStore.ingest(database, largeJsonBody, 'application/vnd.limcode.message+json');
  const expectedJson = conversationHistoryPresentationFromBytes(Buffer.from(largeJsonBody, 'utf8'), jsonMeta.content_type);

  const [first, concurrent] = await Promise.all([reader.read(jsonMeta), reader.read(jsonMeta)]);
  const repeated = await reader.read(jsonMeta);
  assert.equal(stats.read, 1, 'concurrent and repeated reads of same immutable contentObjectId must read CAS once');
  assert.equal(first.preview, expectedJson.preview);
  assert.equal(concurrent.preview, expectedJson.preview);
  assert.equal(repeated.preview, expectedJson.preview);
  assert.equal(
    displayConversationTitle({ id: 'c1', messages: [{ role: 'user', content: first.titleContent }] }),
    displayConversationTitle({ id: 'c1', messages: [{ role: 'user', content: expectedJson.titleContent }] })
  );
  assert.ok(first.titleContent.parts[0].text.length <= 256, 'cached titleContent must stay bounded and never pin multi-KB bodies');

  // 2. Large text/plain (> 4096 bytes) with multibyte UTF-8 straddling the 4096-byte boundary uses bounded readChunk.
  const plainText = `${'前导内容😀界'.repeat(400)}${'后续正文'.repeat(6000)}`;
  const plainBuf = Buffer.from(plainText, 'utf8');
  assert.ok(plainBuf.byteLength > 50_000);
  const plainMeta = await contentStore.ingest(database, plainBuf, 'text/plain');
  const expectedPlain = conversationHistoryPresentationFromBytes(plainBuf, 'text/plain');

  stats.read = 0;
  stats.readChunk = 0;
  stats.chunkMaxBytes = [];
  const plainPres = await reader.read(plainMeta);
  assert.equal(stats.read, 0, 'large text/plain with >180 normalized prefix chars must not read full cold body');
  assert.equal(stats.readChunk, 1, 'must use one bounded chunk read');
  assert.equal(stats.chunkMaxBytes[0], 4096);
  assert.equal(plainPres.preview, expectedPlain.preview, 'chunk-derived preview must match full-body preview exactly');
  assert.equal(
    displayConversationTitle({ id: 'c2', messages: [{ role: 'user', content: plainPres.titleContent }] }),
    displayConversationTitle({ id: 'c2', messages: [{ role: 'user', content: expectedPlain.titleContent }] })
  );
  // Second read hits cache with 0 chunk reads too.
  await reader.read(plainMeta);
  assert.equal(stats.readChunk, 1);

  // 3. Large text/plain starting with >4096 bytes of whitespace falls back cleanly to full read.
  const whitespaceHeavy = `${' '.repeat(5000)}真实短标题`;
  const wsMeta = await contentStore.ingest(database, whitespaceHeavy, 'text/plain');
  stats.read = 0;
  stats.readChunk = 0;
  const wsPres = await reader.read(wsMeta);
  assert.equal(stats.readChunk, 1);
  assert.equal(stats.read, 1, 'whitespace-only prefix must fall back to full read');
  assert.equal(wsPres.preview, '真实短标题');

  // 4. clear() drops cache entries.
  reader.clear();
  stats.read = 0;
  await reader.read(jsonMeta);
  assert.equal(stats.read, 1, 'clear() must evict cached presentations');
});

test('(e2) same-scope sidebar query dedup in Facade and SidebarEntryView without stale TTL caching', async (t) => {
  // Part A: Facade in-flight same-scope dedup + immediate invalidation on commit.
  const h = await createHistoryFixture(t);
  h.facade.interactionLeaseEdges = { observe: () => false };
  h.facade.historyLeaseSignatures = new Map();
  let projectionCalls = 0;
  let releaseFirst;
  const origProjection = h.database.conversationHistoryProjection.bind(h.database);
  h.database.conversationHistoryProjection = async (...args) => {
    projectionCalls += 1;
    const result = await origProjection(...args);
    if (projectionCalls === 1 && releaseFirst) {
      await new Promise((resolve) => { releaseFirst.waiters.push(resolve); });
    }
    return result;
  };

  releaseFirst = { waiters: [] };
  const p1 = h.facade.getConversationHistoryPage({ scopeKind: 'all', limit: 50 });
  const p2 = h.facade.getConversationHistoryPage({ scopeKind: 'all', limit: 50 });
  await immediate();
  assert.equal(projectionCalls, 1, 'concurrent same-scope queries in Facade must coalesce into 1 worker projection');

  // Simulate a local commit invalidating the in-flight generation before a third caller arrives.
  h.facade.onRuntimeCommit({ commitSeq: '999', observedExternal: false, changes: [] });
  const p3 = h.facade.getConversationHistoryPage({ scopeKind: 'all', limit: 50 });
  for (const wake of releaseFirst.waiters) wake();
  releaseFirst = null;

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(projectionCalls, 2, 'post-commit query must NOT reuse pre-commit in-flight query');
  assert.equal(r1.entries.length, r2.entries.length);
  assert.equal(r3.entries.length, r1.entries.length);

  // Verify sequential calls after commit/mutation see fresh data immediately (no TTL cache!).
  await h.create('brand-new-after-query', 'p');
  const r4 = await h.facade.getConversationHistoryPage({ scopeKind: 'all', limit: 50 });
  assert.ok(r4.entries.some((entry) => entry.id === 'brand-new-after-query'), 'must never serve stale TTL data');

  // Part B: SidebarEntryView concurrent same-scope dedup & obsolete refresh timer cancellation.
  const file = path.join(compiled, 'vscode/views/SidebarEntryView.js');
  let now = 0, nextId = 0, provider, receive, historyListener;
  const timers = new Map();
  const requests = [];
  const pendingResolvers = [];
  let hold = true;
  const currentScope = { kind: 'project', folderUri: 'file:///proj-dedup' };
  const disposable = () => ({ dispose() {} });
  const backend = {
    onDidChangeConversationHistory(fn) { historyListener = fn; return disposable(); },
    onDidRevealConversationHistoryTop() { return disposable(); },
    async getConversationHistoryPage(input) {
      requests.push({ at: now, ...input });
      if (hold) await new Promise((resolve) => pendingResolvers.push(resolve));
      return {
        scope: currentScope,
        entries: [],
        originLinks: [],
        pageInfo: { cursor: input.cursor ?? 'page-1', pageIndex: 0, pageSize: 50, total: 0, hasNext: false, hasPrevious: false }
      };
    },
    getCurrentProjectHistoryScope: () => currentScope,
    getProjectFolderCandidates: () => [{ uri: currentScope.folderUri, name: 'proj-dedup', index: 0 }]
  };
  const load = vm.runInThisContext(
    `(function(exports, require, setTimeout, clearTimeout) {${fs.readFileSync(file, 'utf8')}\n})`,
    { filename: file }
  );
  const exports = {}, localRequire = createRequire(file);
  load(exports, (name) => {
    if (name === 'vscode') return {
      window: { registerWebviewViewProvider(_id, value) { provider = value; return disposable(); }, onDidChangeActiveTextEditor: disposable },
      workspace: { onDidChangeWorkspaceFolders: disposable },
      Uri: { joinPath: () => ({}) }
    };
    if (name === '../panels/MainPanel') return { MainPanel: { onDidChangeConversationPanelState: disposable, getOpenConversationPanelStates: () => [] } };
    if (name === '../webview/getWebviewHtml') return { getWebviewHtml: () => 'ready', getUnavailableWebviewHtml: () => 'unavailable' };
    return localRequire(name);
  }, (fn, delay) => { const key = ++nextId; timers.set(key, { fn, at: now + delay }); return key; }, (key) => timers.delete(key));

  exports.registerSidebarEntryView({ extensionUri: {}, subscriptions: [] }, { wait: async () => backend });
  const webview = {
    options: {},
    html: '',
    onDidReceiveMessage(fn) { receive = fn; return disposable(); },
    async postMessage() { return true; }
  };
  provider.resolveWebviewView({ webview, visible: true, onDidChangeVisibility: disposable, onDidDispose: disposable });
  t.after(() => provider.dispose());

  // Concurrent sidebar.ready + identical sidebar.historyPage.get while in flight must trigger only 1 fetch!
  receive({ type: 'sidebar.ready' });
  receive({ type: 'sidebar.historyPage.get', scopeKind: 'currentProject' });
  await flushMicrotasks();
  assert.equal(requests.length, 1, 'concurrent identical sidebar requests must share one in-flight fetch');

  hold = false;
  for (const resolve of pendingResolvers.splice(0)) resolve();
  await flushMicrotasks();

  // A change event arms the 180ms timer; an explicit page fetch before 180ms cancels that obsolete timer.
  historyListener();
  assert.equal(timers.size, 1);
  receive({ type: 'sidebar.historyPage.get', scopeKind: 'currentProject', cursor: 'page-1' });
  await flushMicrotasks();
  assert.equal(requests.length, 2);
  assert.equal(timers.size, 0, 'explicit fetch must cancel obsolete pending refresh timer');
});
