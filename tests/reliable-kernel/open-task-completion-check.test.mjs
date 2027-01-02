import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDeliveryFixture, load, answer, gate, repo } from './collaboration-delivery-fixture.mjs';

const {
  OPEN_TASK_COMPLETION_CHECK_KIND,
  OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND,
  projectTurnReminder,
  recipeHasOpenTaskCompletionCheck,
  recipeHasUserHistoryCompletionReminder
} = load('backend/reliableKernel/turnReminderProjection.js');
const { readAgentLoopResumeState } = load('backend/reliableKernel/agentLoopResumeState.js');
const { ReliableChildAgentCoordinator } = load('backend/reliableKernel/childAgentCoordinator.js');
const { ExecutionHandoffError } = load('backend/reliableKernel/executionLeaseFence.js');
const { ReliableToolDispatcher } = load('backend/reliableKernel/toolDispatcher.js');
const { taskListTool } = load('backend/world/modules/tools/definitions/taskList/index.js');
const capabilitiesModule = load('shared/modelCapabilities.js');

const toolCallAnswer = (name, args, id) => ({
  role: 'model',
  parts: [{ functionCall: { ...(id ? { id } : {}), name, args } }]
});

const textAndToolCallAnswer = (text, name, args, id) => ({
  role: 'model',
  parts: [{ text }, { functionCall: { ...(id ? { id } : {}), name, args } }]
});

const llmSummaryCompression = (thresholdTokens = 100000) => {
  const capabilities = capabilitiesModule.resolveModelCapabilities({
    provider: 'openai-compatible', baseUrl: 'https://compression.invalid/v1', modelId: 'model',
    providerConfigId: 'provider', transport: 'http'
  });
  return {
    enabled: true,
    methodKind: 'llm_summary',
    executionPlan: capabilitiesModule.resolveCompressionExecutionPlan({ kind: 'llm_summary', fallbacks: [] }, capabilities),
    thresholdTokens,
    config: { id: 'open-task-compression', name: 'open task compression', kind: 'llm_summary',
      trigger: { mode: 'token_threshold', thresholdUnit: 'tokens', thresholdTokens } },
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

const createReopenedCoordinator = fixture => new ReliableChildAgentCoordinator({
  database: fixture.app.database, ...fixture.app.runtime, turns: fixture.app.turns,
  modelProvider: fixture.app.modelProvider, agentLoop: fixture.app.agentLoop,
  agents: { async resolve() { return { agentId: 'agent-child', agentType: 'worker' }; } },
  modelProfiles: { async initializeConversation() { return { created: true }; } },
  deliveryWakeups: fixture.app.processDeliveries
});

const expireTurnLease = async (fixture, turnId) => {
  const leases = await fixture.rows('ExecutionLease', { turn_id: turnId });
  assert.equal(leases.length, 1);
  await fixture.app.database.transaction([
    repo('ExecutionLease').update(leases[0].id, { expires_at: '2000-01-01T00:00:00.000Z' })
  ]);
};

const parkUntilHandoff = (signal, label) => new Promise((_, reject) => {
  const abort = () => reject(new ExecutionHandoffError(label));
  if (signal?.aborted) { abort(); return; }
  signal?.addEventListener('abort', abort, { once: true });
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

test('child open-task completion check keeps conditional deliverable reminder into post-reconciliation Round 4 and fences only the final reply', { timeout: 10000 }, async () => {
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
    assert.match(round3Wire, /If this turn is answering a run_agent child task or a followup_agent_task \/ cross-conversation followup assignment, only the final reply ending this turn is automatically returned to the caller/);
    assert.match(round3Wire, /rather than ending with a task-status acknowledgement alone/);
    assert.match(round3Wire, /In a direct user conversation without an automated task caller, earlier messages are already visible to the user, so do not repeat long earlier text verbatim/);
    assert.ok(round3Wire.includes('INTERMEDIATE_SUBSTANTIVE_REPORT'));

    // Round 4 (after update_task_list reconciliation on volatile-tail provider) must still carry
    // the post-check deliverable reminder without repeating the stale pending-items continuation prompt.
    assert.match(round4Wire, /Open Task Completion Check — final reply reminder/);
    assert.match(round4Wire, /If this turn is answering a run_agent child task or a followup_agent_task \/ cross-conversation followup assignment, only the final reply ending this turn is automatically returned to the caller/);
    assert.match(round4Wire, /rather than ending with a task-status acknowledgement alone/);
    assert.match(round4Wire, /In a direct user conversation without an automated task caller, earlier messages are already visible to the user, so do not repeat long earlier text verbatim/);
    assert.doesNotMatch(round4Wire, /still had actionable pending or in_progress items/);

    const round3Recipe = await readRecipe(f, round3RequestId);
    const round4Recipe = await readRecipe(f, round4RequestId);
    assert.equal(round3Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_CHECK_KIND);
    assert.equal(round4Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND);
    assert.equal(recipeHasOpenTaskCompletionCheck(round3Recipe), true);
    assert.equal(recipeHasOpenTaskCompletionCheck(round4Recipe), true);
    assert.equal(recipeHasUserHistoryCompletionReminder(round3Recipe), false);
    assert.equal(recipeHasUserHistoryCompletionReminder(round4Recipe), false);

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
  assert.equal(round3Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_CHECK_KIND);
  assert.equal(recipeHasUserHistoryCompletionReminder(round3Recipe), true);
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
  assert.equal(round3Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_CHECK_KIND);
  assert.equal(round4Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND,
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

test('crash recovery after Round 3 open_task_completion_check preserves resume state across cold scan and ResumeCache hit without re-bouncing or duplicating user_history reminder', { timeout: 15000 }, async t => {
  const rf = await openTaskFixture({ provider: 'openai-responses' });
  t.after(() => rf.close());

  const parent = await rf.parentTurn('open-task-restart-check-parent');
  const child = await rf.spawn(parent);

  const round3Parked = gate();
  let round3RequestId;
  let round4RequestId;
  let round4Wire = '';
  let dispatchCount = 0;

  rf.model = async (request, _start, signal) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    dispatchCount += 1;
    if (dispatchCount === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [{ title: 'Verify restart recovery', status: 'pending' }]
      }, 'restart-check-1');
    }
    if (dispatchCount === 2) return answer('RESTART_CHECK_INTERMEDIATE_DRAFT');
    if (dispatchCount === 3) {
      round3RequestId = request.modelRequestId;
      round3Parked.resolve();
      return parkUntilHandoff(signal, 'simulated crash after Round 3 recipe commit');
    }
    assert.fail(`unexpected pre-restart dispatch ${dispatchCount}`);
  };

  assert.equal(rf.coordinator.launch(child.childExecutionId, child.childTurnId), true);
  await round3Parked.promise;
  await rf.reopen();

  const coldState = await readAgentLoopResumeState(rf.app.database, rf.app.contentStore, child.childTurnId);
  assert.equal(coldState.requestSequence, 3n);
  assert.equal(coldState.openTaskCompletionCheckConsumed, true);
  assert.deepEqual(coldState.userHistoryCompletionReminderRequestIds, [round3RequestId]);

  const warmState = await readAgentLoopResumeState(rf.app.database, rf.app.contentStore, child.childTurnId);
  assert.equal(warmState.requestSequence, 3n);
  assert.equal(warmState.openTaskCompletionCheckConsumed, true);
  assert.deepEqual(warmState.userHistoryCompletionReminderRequestIds, [round3RequestId]);

  let resumedDispatches = 0;
  rf.model = async (request, start) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    resumedDispatches += 1;
    if (resumedDispatches === 1) {
      assert.equal(request.modelRequestId, round3RequestId);
      // Leave the task pending to prove restart preserves the one-shot bounce guard.
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Verify restart recovery', status: 'pending', description: 'still pending after restart' }]
      }, 'restart-check-2');
    }
    if (resumedDispatches === 2) {
      round4RequestId = request.modelRequestId;
      round4Wire = JSON.stringify(start.contents);
      return answer('RESTART_CHECK_FINAL_DELIVERABLE');
    }
    assert.fail(`unexpected post-restart dispatch ${resumedDispatches} — second completion-check bounce must not occur`);
  };

  await expireTurnLease(rf, child.childTurnId);
  const reopenedCoordinator = createReopenedCoordinator(rf);
  t.after(() => reopenedCoordinator.dispose());
  await reopenedCoordinator.recoverStartup();
  await reopenedCoordinator.activeTurns.get(child.childTurnId);
  await reopenedCoordinator.waitForIdle();

  assert.equal(resumedDispatches, 2);
  const round4Recipe = await readRecipe(rf, round4RequestId);
  assert.equal(round4Recipe.openTaskCompletionCheck, undefined,
    'Round 4 after restart must not duplicate user_history reminder when Round 3 survives');
  assert.match(round4Wire, /only the final reply ending this turn is automatically returned to the caller/);
  assert.doesNotMatch(round4Wire, /Open Task Completion Check — final reply reminder/);

  const terminations = await rf.rows('TurnTermination', { turn_id: child.childTurnId });
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0].terminal_status, 'completed');
  assert.equal(terminations[0].reason, 'model_completed_with_open_tasks');

  const submissions = await rf.rows('AnswerSubmission', { answer_bridge_id: child.answerBridgeId });
  assert.equal(submissions.length, 1);
  const payloads = await rf.rows('AnswerPayload', { submission_id: submissions[0].id });
  assert.equal(await readContentText(rf, payloads[0].content_object_id), 'RESTART_CHECK_FINAL_DELIVERABLE');
});

test('crash recovery after Round 4 open_task_completion_deliverable_reminder preserves resume state across cold scan and ResumeCache hit', { timeout: 15000 }, async t => {
  const rf = await openTaskFixture({ provider: 'openai-responses' }, { compression: llmSummaryCompression() });
  t.after(() => rf.close());

  const parent = await rf.parentTurn('open-task-restart-deliverable-parent');
  const child = await rf.spawn(parent);

  const round4Parked = gate();
  let ordinaryRound = 0;
  let round3RequestId;
  let round4RequestId;
  let round5RequestId;
  let round5Wire = '';

  rf.model = async (request, _start, signal) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    const recipe = await readRecipe(rf, request.modelRequestId);
    if (recipe.kind === 'reliable-context-compression') {
      return { type: 'compression_result', contents: [{ role: 'user', parts: [{ text: 'Short summary.' }] }] };
    }
    ordinaryRound += 1;
    if (ordinaryRound === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [{ title: 'Verify deliverable reminder restart', status: 'pending' }]
      }, 'restart-deliv-1');
    }
    if (ordinaryRound === 2) return answer(`RESTART_DELIV_INTERMEDIATE_DRAFT ${'detail '.repeat(1200)}`);
    if (ordinaryRound === 3) {
      round3RequestId = request.modelRequestId;
      throw Object.assign(new Error('Provider context window exceeded before Round 3 output'), {
        code: 'CONTEXT_WINDOW_EXCEEDED'
      });
    }
    if (ordinaryRound === 4) {
      round4RequestId = request.modelRequestId;
      round4Parked.resolve();
      return parkUntilHandoff(signal, 'simulated crash after Round 4 deliverable reminder commit');
    }
    assert.fail(`unexpected pre-restart ordinary round ${ordinaryRound}`);
  };

  assert.equal(rf.coordinator.launch(child.childExecutionId, child.childTurnId), true);
  await round4Parked.promise;
  await rf.reopen();

  const round4RecipeBeforeResume = await readRecipe(rf, round4RequestId);
  assert.equal(round4RecipeBeforeResume.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND);
  assert.equal(recipeHasOpenTaskCompletionCheck(round4RecipeBeforeResume), true);
  assert.equal(recipeHasUserHistoryCompletionReminder(round4RecipeBeforeResume), true);

  const coldState = await readAgentLoopResumeState(rf.app.database, rf.app.contentStore, child.childTurnId);
  assert.equal(coldState.requestSequence, 4n);
  assert.equal(coldState.openTaskCompletionCheckConsumed, true);
  assert.deepEqual(coldState.userHistoryCompletionReminderRequestIds, [round3RequestId, round4RequestId]);

  const warmState = await readAgentLoopResumeState(rf.app.database, rf.app.contentStore, child.childTurnId);
  assert.equal(warmState.requestSequence, 4n);
  assert.equal(warmState.openTaskCompletionCheckConsumed, true);
  assert.deepEqual(warmState.userHistoryCompletionReminderRequestIds, [round3RequestId, round4RequestId]);

  let resumedDispatches = 0;
  rf.model = async (request, start) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    resumedDispatches += 1;
    if (resumedDispatches === 1) {
      assert.equal(request.modelRequestId, round4RequestId);
      // Leave the task pending so Round 5 also verifies one-shot bounce guard after restart.
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Verify deliverable reminder restart', status: 'pending', description: 'still pending after deliverable restart' }]
      }, 'restart-deliv-2');
    }
    if (resumedDispatches === 2) {
      round5RequestId = request.modelRequestId;
      round5Wire = JSON.stringify(start.contents);
      return answer('RESTART_DELIV_FINAL_DELIVERABLE');
    }
    assert.fail(`unexpected post-restart dispatch ${resumedDispatches} — second completion-check bounce must not occur`);
  };

  await expireTurnLease(rf, child.childTurnId);
  const reopenedCoordinator = createReopenedCoordinator(rf);
  t.after(() => reopenedCoordinator.dispose());
  await reopenedCoordinator.recoverStartup();
  await reopenedCoordinator.activeTurns.get(child.childTurnId);
  await reopenedCoordinator.waitForIdle();

  assert.equal(resumedDispatches, 2);
  const round5Recipe = await readRecipe(rf, round5RequestId);
  assert.equal(round5Recipe.openTaskCompletionCheck, undefined,
    'Round 5 after restart must not duplicate user_history deliverable reminder once Round 4 survives');
  assert.match(round5Wire, /Open Task Completion Check — final reply reminder/);
  assert.equal((round5Wire.match(/Open Task Completion Check — final reply reminder/g) ?? []).length, 1);

  const terminations = await rf.rows('TurnTermination', { turn_id: child.childTurnId });
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0].terminal_status, 'completed');
  assert.equal(terminations[0].reason, 'model_completed_with_open_tasks');

  const submissions = await rf.rows('AnswerSubmission', { answer_bridge_id: child.answerBridgeId });
  assert.equal(submissions.length, 1);
  const payloads = await rf.rows('AnswerPayload', { submission_id: submissions[0].id });
  assert.equal(await readContentText(rf, payloads[0].content_object_id), 'RESTART_DELIV_FINAL_DELIVERABLE');
});

test('openai-responses pre-request auto-compression evicting a succeeded Round 3 re-injects deliverable reminder once on the next round', { timeout: 15000 }, async t => {
  const rf = await openTaskFixture({ provider: 'openai-responses' }, { compression: llmSummaryCompression() });
  t.after(() => rf.close());

  const parent = await rf.parentTurn('open-task-auto-compact-parent');
  const child = await rf.spawn(parent);

  let ordinaryRound = 0;
  let compressionCalls = 0;
  let round3RequestId;
  let round4RequestId;
  let round5RequestId;
  let round6RequestId;
  let round5Wire = '';
  let round6Wire = '';

  rf.model = async (request, start) => {
    if (request.conversationId !== child.childConversationId) return answer('parent ok');
    const recipe = await readRecipe(rf, request.modelRequestId);
    if (recipe.kind === 'reliable-context-compression') {
      compressionCalls += 1;
      assert.equal(recipe.trigger, 'auto');
      assert.equal(recipe.triggerReason, 'configured_threshold');
      return { type: 'compression_result', contents: [{ role: 'user', parts: [{ text: 'Short summary.' }] }] };
    }
    ordinaryRound += 1;
    if (ordinaryRound === 1) {
      return toolCallAnswer('update_task_list', {
        mode: 'rewrite',
        items: [{ title: 'Finish deferred audit', status: 'pending' }]
      }, 'auto-task-1');
    }
    if (ordinaryRound === 2) return answer('AUTO_COMPACT_INTERMEDIATE_DRAFT');
    if (ordinaryRound === 3) {
      round3RequestId = request.modelRequestId;
      return textAndToolCallAnswer(
        `ROUND3_WORK ${'alpha '.repeat(55000)}`,
        'update_task_list',
        { mode: 'update', items: [{ title: 'Finish deferred audit', status: 'pending', description: 'round 3 progress' }] },
        'auto-task-2'
      );
    }
    if (ordinaryRound === 4) {
      round4RequestId = request.modelRequestId;
      return textAndToolCallAnswer(
        `ROUND4_WORK ${'beta '.repeat(55000)}`,
        'update_task_list',
        { mode: 'update', items: [{ title: 'Finish deferred audit', status: 'pending', description: 'round 4 progress' }] },
        'auto-task-3'
      );
    }
    if (ordinaryRound === 5) {
      round5RequestId = request.modelRequestId;
      round5Wire = JSON.stringify(start.contents);
      // Leave task pending so Round 6 also proves no duplicate and no second bounce.
      return toolCallAnswer('update_task_list', {
        mode: 'update',
        items: [{ title: 'Finish deferred audit', status: 'pending', description: 'round 5 post-compact progress' }]
      }, 'auto-task-4');
    }
    if (ordinaryRound === 6) {
      round6RequestId = request.modelRequestId;
      round6Wire = JSON.stringify(start.contents);
      return answer('AUTO_COMPACT_FINAL_DELIVERABLE');
    }
    assert.fail(`unexpected auto-compact ordinary round ${ordinaryRound}`);
  };

  assert.equal(rf.coordinator.launch(child.childExecutionId, child.childTurnId), true);
  await rf.coordinator.activeTurns.get(child.childTurnId);
  await rf.coordinator.waitForIdle();

  assert.equal(compressionCalls, 1);
  assert.equal(ordinaryRound, 6);

  const round3Recipe = await readRecipe(rf, round3RequestId);
  const round4Recipe = await readRecipe(rf, round4RequestId);
  const round5Recipe = await readRecipe(rf, round5RequestId);
  const round6Recipe = await readRecipe(rf, round6RequestId);
  assert.equal(round3Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_CHECK_KIND);
  assert.equal(round4Recipe.openTaskCompletionCheck, undefined,
    'Round 4 must suppress duplicate reminder while Round 3 still survives');
  assert.equal(round5Recipe.openTaskCompletionCheck?.kind, OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND,
    'Round 5 must re-inject deliverable reminder after pre-request auto-compression evicts Round 3');
  assert.equal(round6Recipe.openTaskCompletionCheck, undefined,
    'Round 6 must suppress duplicate reminder once Round 5 survives in context');
  assert.match(round5Wire, /Open Task Completion Check — final reply reminder/);
  assert.doesNotMatch(round5Wire, /Open Task Completion Check — system continuation/);
  assert.match(round6Wire, /Open Task Completion Check — final reply reminder/);
  assert.equal((round6Wire.match(/Open Task Completion Check — final reply reminder/g) ?? []).length, 1);

  const terminations = await rf.rows('TurnTermination', { turn_id: child.childTurnId });
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0].terminal_status, 'completed');
  assert.equal(terminations[0].reason, 'model_completed_with_open_tasks');

  const submissions = await rf.rows('AnswerSubmission', { answer_bridge_id: child.answerBridgeId });
  assert.equal(submissions.length, 1);
  const payloads = await rf.rows('AnswerPayload', { submission_id: submissions[0].id });
  assert.equal(await readContentText(rf, payloads[0].content_object_id), 'AUTO_COMPACT_FINAL_DELIVERABLE');
});
