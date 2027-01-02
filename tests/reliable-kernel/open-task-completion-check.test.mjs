import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDeliveryFixture, load, answer } from './collaboration-delivery-fixture.mjs';

const { projectTurnReminder } = load('backend/reliableKernel/turnReminderProjection.js');
const { ReliableToolDispatcher } = load('backend/reliableKernel/toolDispatcher.js');
const { taskListTool } = load('backend/world/modules/tools/definitions/taskList/index.js');
const capabilitiesModule = load('shared/modelCapabilities.js');

const toolCallAnswer = (name, args, id) => ({
  role: 'model',
  parts: [{ functionCall: { ...(id ? { id } : {}), name, args } }]
});

const llmSummaryCompression = () => {
  const capabilities = capabilitiesModule.resolveModelCapabilities({
    provider: 'openai-compatible', baseUrl: 'https://compression.invalid/v1', modelId: 'model',
    providerConfigId: 'provider', transport: 'http'
  });
  return {
    enabled: true,
    methodKind: 'llm_summary',
    executionPlan: capabilitiesModule.resolveCompressionExecutionPlan({ kind: 'llm_summary', fallbacks: [] }, capabilities),
    thresholdTokens: 100000,
    config: { id: 'open-task-compression', name: 'open task compression', kind: 'llm_summary',
      trigger: { mode: 'token_threshold', thresholdUnit: 'tokens', thresholdTokens: 100000 } },
    provider: {
      providerConfigId: 'provider', provider: 'openai-compatible', modelId: 'model',
      capabilities,
      summaryReasoning: capabilitiesModule.resolveSummaryReasoning({ mode: 'provider_default', capabilities }),
      contextWindowTokens: 128000, maxOutputTokens: 16000
    }
  };
};

const openTaskFixture = (model, extra = {}) => openDeliveryFixture({
  ...(model ? { model } : {}),
  ...extra,
  allowedTools: ['run_agent', 'read', 'update_task_list'],
  createToolDispatcher: ({ database, contentStore, runtime, files, fileMutations, processes, mcp, interactions }) =>
    new ReliableToolDispatcher({
      database, contentStore, effects: runtime.effects, files, fileMutations, processes, mcp, interactions,
      host: {
        definitions: () => [taskListTool],
        dispatchSpecial: async () => undefined,
        dispatch: async () => { assert.fail('unexpected external tool'); }
      }
    })
});

const readContentText = async (fixture, contentObjectId) => {
  const meta = await fixture.get('ContentObject', contentObjectId);
  return (await fixture.app.contentStore.read(meta)).toString('utf8');
};

const readRecipe = async (fixture, modelRequestId) => {
  const row = await fixture.get('ModelRequest', modelRequestId);
  return JSON.parse(await readContentText(fixture, row.recipe_object_id));
};

let f;
before(async () => { f = await openTaskFixture(); });
after(async () => { await f?.close(); });

test('child open-task completion check keeps deliverable reminder into post-reconciliation Round 4 and fences only the final reply', { timeout: 10000 }, async () => {
  const parent = await f.parentTurn('open-task-child-parent');
  const child = await f.spawn(parent);

  let childRound = 0;
  let round2RequestId;
  let round3RequestId;
  let round4RequestId;
  let round3Wire = '';
  let round4Wire = '';

  f.model = async (request, start) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    childRound += 1;
    if (childRound === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [
          { title: 'Review core implementation', status: 'completed' },
          { title: 'Inspect deferred source bundle', status: 'pending' }
        ]
      }, 'task-init-1');
    }
    if (childRound === 2) {
      round2RequestId = request.modelRequestId;
      return answer('INTERMEDIATE_SUBSTANTIVE_REPORT');
    }
    if (childRound === 3) {
      round3RequestId = request.modelRequestId;
      round3Wire = JSON.stringify(start.contents);
      assert.equal((await f.rows('TurnFinalOutputFence', { turn_id: child.childTurnId })).length, 0);
      assert.equal((await f.rows('AnswerSubmission', { answer_bridge_id: child.answerBridgeId })).length, 0);
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Inspect deferred source bundle', status: 'blocked' }]
      }, 'task-reconcile-2');
    }
    if (childRound === 4) {
      round4RequestId = request.modelRequestId;
      round4Wire = JSON.stringify(start.contents);
      return answer('FINAL_COMPLETE_DELIVERABLE');
    }
    assert.fail(`unexpected child round ${childRound}`);
  };

  try {
    assert.equal(f.coordinator.launch(child.childExecutionId, child.childTurnId), true);
    await f.coordinator.activeTurns.get(child.childTurnId);
    await f.coordinator.waitForIdle();

    assert.equal(childRound, 4);
    assert.match(round3Wire, /Open Task Completion Check — system continuation/);
    assert.match(round3Wire, /remains visible in this conversation, but it is not the final reply of this turn/);
    assert.match(round3Wire, /only the final reply ending this turn is automatically returned to the caller/);
    assert.match(round3Wire, /do not end with a task-status acknowledgement alone/);
    assert.ok(round3Wire.includes('INTERMEDIATE_SUBSTANTIVE_REPORT'));

    // Round 4 (after update_task_list reconciliation on volatile-tail provider) must still carry
    // the post-check deliverable reminder without repeating the stale pending-items continuation prompt.
    assert.match(round4Wire, /Open Task Completion Check — final reply reminder/);
    assert.match(round4Wire, /only the final reply ending this turn is automatically returned to the caller/);
    assert.match(round4Wire, /do not end with a task-status acknowledgement alone/);
    assert.doesNotMatch(round4Wire, /still had actionable pending or in_progress items/);

    const round3Recipe = await readRecipe(f, round3RequestId);
    const round4Recipe = await readRecipe(f, round4RequestId);
    assert.equal(round3Recipe.openTaskCompletionCheck?.kind, 'open_task_completion_check');
    assert.equal(round4Recipe.openTaskCompletionCheck?.kind, 'open_task_completion_deliverable_reminder');

    // Verify projectTurnReminder keeps the completion check card in identitySplit.system (not user).
    const split = projectTurnReminder({
      ...round4Recipe,
      runtimeStatusCard: { card: '[Runtime Status]\nrunningProcesses=0', activeChildCount: 0, runningProcessCount: 0 }
    });
    assert.match(split?.identitySplit?.system ?? '', /final reply reminder/);
    assert.equal(split?.identitySplit?.user, '[Runtime Status]\nrunningProcesses=0');

    const fences = await f.rows('TurnFinalOutputFence', { turn_id: child.childTurnId });
    assert.equal(fences.length, 1);
    assert.equal(fences[0].model_request_id, round4RequestId);
    assert.notEqual(fences[0].model_request_id, round2RequestId);

    const finalOutput = await f.app.agentLoop.readFinalOutput(child.childTurnId);
    assert.equal(finalOutput?.modelRequestId, round4RequestId);
    assert.equal(finalOutput?.finalText, 'FINAL_COMPLETE_DELIVERABLE');

    const submissions = await f.rows('AnswerSubmission', { answer_bridge_id: child.answerBridgeId });
    assert.equal(submissions.length, 1);
    const payloads = await f.rows('AnswerPayload', { submission_id: submissions[0].id });
    assert.equal(payloads.length, 1);
    const submittedText = await readContentText(f, payloads[0].content_object_id);
    assert.equal(submittedText, 'FINAL_COMPLETE_DELIVERABLE');
    assert.ok(!submittedText.includes('INTERMEDIATE_SUBSTANTIVE_REPORT'));

    const terminations = await f.rows('TurnTermination', { turn_id: child.childTurnId });
    assert.equal(terminations.length, 1);
    assert.equal(terminations[0].terminal_status, 'completed');
    assert.equal(terminations[0].reason, 'model_completed_with_open_tasks');

    const modelLinks = await f.rows('MessageTurnLink', { turn_id: child.childTurnId, role: 'model' });
    const parts = await f.rows('MessagePartOfConversation', { conversation_id: child.childConversationId });
    const seqByMessageId = new Map(parts.map(part => [part.message_id, BigInt(part.message_seq)]));
    modelLinks.sort((left, right) => Number(seqByMessageId.get(left.message_id) - seqByMessageId.get(right.message_id)));
    const visibleAssistantTexts = [];
    for (const link of modelLinks) {
      const [current] = await f.rows('MessageCurrentRevisionLink', { message_id: link.message_id });
      const revision = await f.get('MessageRevision', current.revision_id);
      const body = JSON.parse(await readContentText(f, revision.content_object_id));
      const text = (body.parts ?? []).filter(part => typeof part.text === 'string').map(part => part.text).join('');
      if (text) visibleAssistantTexts.push(text);
    }
    assert.deepEqual(visibleAssistantTexts, ['INTERMEDIATE_SUBSTANTIVE_REPORT', 'FINAL_COMPLETE_DELIVERABLE']);
  } finally {
    f.model = async request => answer(`completed ${request.conversationId}`);
  }
});

test('openai-responses user_history keeps Round 3 warning in history without duplicating Round 4 recipe reminder', { timeout: 10000 }, async t => {
  const rf = await openTaskFixture({ provider: 'openai-responses' });
  t.after(() => rf.close());

  const parent = await rf.parentTurn('open-task-responses-parent');
  const child = await rf.spawn(parent);

  let childRound = 0;
  let round3RequestId;
  let round4RequestId;
  let round4Wire = '';

  rf.model = async (request, start) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    childRound += 1;
    if (childRound === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [{ title: 'Inspect deferred source bundle', status: 'pending' }]
      }, 'resp-task-1');
    }
    if (childRound === 2) return answer('RESPONSES_INTERMEDIATE_DRAFT');
    if (childRound === 3) {
      round3RequestId = request.modelRequestId;
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Inspect deferred source bundle', status: 'blocked' }]
      }, 'resp-task-2');
    }
    if (childRound === 4) {
      round4RequestId = request.modelRequestId;
      round4Wire = JSON.stringify(start.contents);
      return answer('RESPONSES_FINAL_DELIVERABLE');
    }
    assert.fail(`unexpected responses round ${childRound}`);
  };

  assert.equal(rf.coordinator.launch(child.childExecutionId, child.childTurnId), true);
  await rf.coordinator.activeTurns.get(child.childTurnId);
  await rf.coordinator.waitForIdle();

  assert.equal(childRound, 4);
  const round3Recipe = await readRecipe(rf, round3RequestId);
  const round4Recipe = await readRecipe(rf, round4RequestId);
  assert.equal(round3Recipe.turnReminderDelivery, 'user_history');
  assert.equal(round3Recipe.openTaskCompletionCheck?.kind, 'open_task_completion_check');
  assert.equal(round4Recipe.openTaskCompletionCheck, undefined, 'user_history already retains Round 3 warning in history');
  assert.match(round4Wire, /only the final reply ending this turn is automatically returned to the caller/);
  assert.doesNotMatch(round4Wire, /Open Task Completion Check — final reply reminder/);
});

test('openai-responses re-injects deliverable reminder once when Round 3 does not survive compression and enforces one-shot bounce guard', { timeout: 15000 }, async t => {
  const rf = await openTaskFixture({ provider: 'openai-responses' }, { compression: llmSummaryCompression() });
  t.after(() => rf.close());

  const parent = await rf.parentTurn('open-task-overflow-parent');
  const child = await rf.spawn(parent);

  let ordinaryRound = 0;
  let compressionCalls = 0;
  let round3RequestId;
  let round4RequestId;
  let round5RequestId;
  let round4Wire = '';
  let round5Wire = '';

  rf.model = async (request, start) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    const recipe = await readRecipe(rf, request.modelRequestId);
    if (recipe.kind === 'reliable-context-compression') {
      compressionCalls += 1;
      return { type: 'compression_result', contents: [{ role: 'user', parts: [{ text: 'Short summary.' }] }] };
    }
    ordinaryRound += 1;
    if (ordinaryRound === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [{ title: 'Finish remaining check', status: 'pending' }]
      }, 'ovf-task-1');
    }
    if (ordinaryRound === 2) return answer(`OVERFLOW_INTERMEDIATE_DRAFT ${'detail '.repeat(1200)}`);
    if (ordinaryRound === 3) {
      round3RequestId = request.modelRequestId;
      throw Object.assign(new Error('Provider context window exceeded before Round 3 output'), {
        code: 'CONTEXT_WINDOW_EXCEEDED'
      });
    }
    if (ordinaryRound === 4) {
      round4RequestId = request.modelRequestId;
      round4Wire = JSON.stringify(start.contents);
      // Leave the task pending so Round 5 also proves the one-shot bounce guard.
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Finish remaining check', status: 'pending', description: 'still pending after reconciliation attempt' }]
      }, 'ovf-task-2');
    }
    if (ordinaryRound === 5) {
      round5RequestId = request.modelRequestId;
      round5Wire = JSON.stringify(start.contents);
      return answer('OVERFLOW_FINAL_DELIVERABLE');
    }
    assert.fail(`unexpected ordinary round ${ordinaryRound} — second completion-check bounce must not occur`);
  };

  assert.equal(rf.coordinator.launch(child.childExecutionId, child.childTurnId), true);
  await rf.coordinator.activeTurns.get(child.childTurnId);
  await rf.coordinator.waitForIdle();

  assert.equal(compressionCalls, 1);
  assert.equal(ordinaryRound, 5);

  const round3Recipe = await readRecipe(rf, round3RequestId);
  const round4Recipe = await readRecipe(rf, round4RequestId);
  const round5Recipe = await readRecipe(rf, round5RequestId);
  assert.equal(round3Recipe.openTaskCompletionCheck?.kind, 'open_task_completion_check');
  assert.equal(round4Recipe.openTaskCompletionCheck?.kind, 'open_task_completion_deliverable_reminder',
    'Round 4 must re-inject deliverable reminder because Round 3 produced no surviving segment');
  assert.equal(round5Recipe.openTaskCompletionCheck, undefined,
    'Round 5 must not duplicate user_history reminder once Round 4 survives in context');
  assert.match(round4Wire, /Open Task Completion Check — final reply reminder/);
  assert.match(round5Wire, /Open Task Completion Check — final reply reminder/);
  assert.equal((round5Wire.match(/Open Task Completion Check — final reply reminder/g) ?? []).length, 1);

  const terminations = await rf.rows('TurnTermination', { turn_id: child.childTurnId });
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0].terminal_status, 'completed');
  assert.equal(terminations[0].reason, 'model_completed_with_open_tasks');

  const submissions = await rf.rows('AnswerSubmission', { answer_bridge_id: child.answerBridgeId });
  assert.equal(submissions.length, 1);
  const payloads = await rf.rows('AnswerPayload', { submission_id: submissions[0].id });
  assert.equal(await readContentText(rf, payloads[0].content_object_id), 'OVERFLOW_FINAL_DELIVERABLE');
});

test('followup_agent_task completion delivers only the fenced final reply after post-check reconciliation', { timeout: 10000 }, async () => {
  const parent = await f.parentTurn('open-task-followup-parent');
  const peer = await f.spawn(parent);

  let peerRound = 0;
  let round4Wire = '';

  const sent = await f.app.runtime.collaboration.send({
    source: await f.source(parent.conversationId, parent.turnId, 'followup_agent_task'),
    targetConversationId: peer.childConversationId,
    mode: 'followup',
    text: 'Audit and return full findings'
  });

  f.model = async (request, start) => {
    if (request.conversationId !== peer.childConversationId) return answer('parent ok');
    peerRound += 1;
    if (peerRound === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [{ title: 'Complete peer audit', status: 'in_progress' }]
      }, 'peer-task-1');
    }
    if (peerRound === 2) return answer('PEER_INTERMEDIATE_DRAFT');
    if (peerRound === 3) {
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Complete peer audit', status: 'completed' }]
      }, 'peer-task-2');
    }
    if (peerRound === 4) {
      round4Wire = JSON.stringify(start.contents);
      return answer('PEER_FINAL_SUBSTANTIVE_FINDINGS');
    }
    assert.fail(`unexpected peer round ${peerRound}`);
  };

  try {
    assert.equal(f.coordinator.launch(peer.childExecutionId, peer.childTurnId), true);
    await f.coordinator.activeTurns.get(peer.childTurnId);
    await f.coordinator.waitForIdle();
    assert.equal(peerRound, 4);
    assert.match(round4Wire, /Open Task Completion Check — final reply reminder/);
    assert.match(round4Wire, /followup_agent_task/);

    await f.app.runtime.collaboration.completeRequestsForTurn({ turnId: peer.childTurnId });
    const listed = await f.app.runtime.collaboration.listMessages({ conversationId: parent.conversationId });
    const replies = listed.messages.filter(message => message.replyToMessageId === sent.messageId);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].sourceKind, 'completion');
    const completionReply = await f.app.runtime.collaboration.readMessage({
      conversationId: parent.conversationId,
      messageId: replies[0].messageId
    });
    assert.equal(completionReply.text, 'PEER_FINAL_SUBSTANTIVE_FINDINGS');
    assert.ok(!completionReply.text.includes('PEER_INTERMEDIATE_DRAFT'));
  } finally {
    f.model = async request => answer(`completed ${request.conversationId}`);
  }
});
