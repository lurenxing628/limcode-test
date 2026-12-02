import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openChildFixture, repo } from './child-execution-fixture.mjs';

let f;
before(async () => { f = await openChildFixture({ holdRuntimeConvergence: true }); });
after(async () => { await f?.close(); });

async function settledChild(parent, key) {
  const turn = await f.app.turns.input(parent.input(`${key}-seed`));
  const source = await f.source(turn.turnId);
  const child = await f.app.runtime.children.spawn(f.command(source));
  await f.app.database.transaction([
    repo('ToolCall').update(source, { status: 'terminal', updated_at: f.now() })
  ]);
  await f.app.turns.terminal({ source: { kind: 'internal', key: `${key}-parent-done` },
    turnId: turn.turnId, terminalStatus: 'completed', reason: 'done' });
  await f.app.turns.terminal({ source: { kind: 'internal', key: `${key}-child-done` },
    turnId: child.childTurnId, terminalStatus: 'completed', reason: 'done' });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);
  return { turn, child };
}

function observeRuntimeSnapshots(t) {
  const calls = [];
  const snapshot = f.app.database.conversationChildTaskSnapshot.bind(f.app.database);
  t.mock.method(f.app.database, 'conversationChildTaskSnapshot', async (conversationId, options) => {
    calls.push({ conversationId, ...options });
    return snapshot(conversationId, options);
  });
  return calls;
}

test('ordinary idle runtime reads use one metadata-only child snapshot', async t => {
  const parent = await f.parent('ordinary-idle-runtime-read');
  const { turn, child } = await settledChild(parent, 'ordinary-idle-runtime-read');
  const calls = observeRuntimeSnapshots(t);
  const runtime = await f.app.agentLoop.readRuntimeStatusCard(turn.turnId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, parent.id);
  assert.equal(calls[0].includeSettledDetails, false);
  assert.equal(runtime.statusCard.totalChildCount, 1);
  assert.deepEqual(runtime.statusCard.children, []);
  assert.deepEqual(runtime.statusCard.childHandleTargets, [{ answerBridgeId: child.answerBridgeId }]);
});

test('a current-turn running process keeps settled child details until it exits', async t => {
  const parent = await f.parent('process-idle-runtime-read');
  const { child } = await settledChild(parent, 'process-idle-runtime-read');
  const turn = await f.app.turns.input(parent.input('run process'));
  const processId = 'idle-runtime-read-process';
  const toolCallId = `${processId}-call`;
  await f.app.runtime.effects.createToolCall({ source: { kind: 'internal', key: toolCallId },
    toolCallId, turnId: turn.turnId, toolName: 'bash', arguments: { command: 'printf fixture' } });
  // Only persisted process facts are needed by this read path; no operating-system process is started.
  await f.app.database.transaction([
    repo('Process').insert({ id: processId, status: 'running', wrapper_nonce: `${processId}-nonce`, wrapper_pid: 0n,
      child_pid: null, process_group_id: null, start_fingerprint: processId, command_digest: processId,
      spool_locator: processId, retained_bytes: 0n, retained_chunks: 0n, dropped_bytes: 0n, truncated: 0n,
      started_at: f.now(), updated_at: f.now(), completed_at: null }),
    repo('ProcessCompletionSourceLink').insert({ id: `${processId}-source`, process_id: processId,
      conversation_id: parent.id, source_turn_id: turn.turnId, source_tool_call_id: toolCallId, created_at: f.now() })
  ]);
  const calls = observeRuntimeSnapshots(t);
  const running = await f.app.agentLoop.readRuntimeStatusCard(turn.turnId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includeSettledDetails, true);
  assert.equal(running.statusCard.runningProcessCount, 1);
  assert.equal(running.statusCard.children.length, 1);
  assert.equal(running.statusCard.children[0].answerBridgeId, child.answerBridgeId);
  assert.equal(running.statusCard.children[0].initialTask, 'Inspect');

  await f.app.database.transaction([
    repo('Process').update(processId, { status: 'exited', completed_at: f.now(), updated_at: f.now() })
  ]);
  calls.length = 0;
  const exited = await f.app.agentLoop.readRuntimeStatusCard(turn.turnId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includeSettledDetails, false);
  assert.equal(exited.statusCard.runningProcessCount, 0);
  assert.deepEqual(exited.statusCard.children, []);
});

test('a fork keeps inherited child references and its own settled child details', async t => {
  const source = await f.parent('fork-idle-runtime-read');
  const { child: sourceChild } = await settledChild(source, 'fork-idle-runtime-source');
  await f.app.agentLoop.runInput({ ...source.input('establish source child reference'),
    content: JSON.stringify({ answerBridgeId: sourceChild.answerBridgeId }) });
  const fork = await f.app.runtime.conversationFork.fork({
    idempotencyKey: 'fork-idle-runtime-read', reuseKey: 'fork-idle-runtime-read',
    sourceConversationId: source.id,
    sourceContextRootId: await f.app.context.currentHeadRootId(source.id),
    targetAgentId: 'parent-agent', targetTitle: 'Fork runtime read'
  });
  const target = { id: fork.targetConversationId,
    input: key => ({ ...source.input(`fork-${key}`), conversationId: fork.targetConversationId }) };
  const { turn, child } = await settledChild(target, 'fork-idle-runtime-target');
  const calls = observeRuntimeSnapshots(t);
  const runtime = await f.app.agentLoop.readRuntimeStatusCard(turn.turnId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, fork.targetConversationId);
  assert.equal(calls[0].includeSettledDetails, true);
  assert.deepEqual(runtime.statusCard.inheritedChildTargets, [sourceChild.answerBridgeId]);
  assert.equal(runtime.statusCard.totalChildCount, 1);
  assert.equal(runtime.statusCard.children.length, 1);
  assert.equal(runtime.statusCard.children[0].answerBridgeId, child.answerBridgeId);
  assert.equal(runtime.statusCard.children[0].initialTask, 'Inspect');
});
