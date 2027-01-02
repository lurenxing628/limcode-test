import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { load, openChildFixture, policy, repo } from './child-execution-fixture.mjs';

const {
  CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
  CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
  LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND,
  SPAWN_ASSIGNMENT_KEY,
  childAssignmentKeyForSend,
  childContinuationTurnId
} = load('backend/reliableKernel/childSendLineage.js');
const { childTaskAssignmentKey } = load('backend/reliableKernel/childTaskTurn.js');
const {
  RUNTIME_DELIVERY_HEADER_OPENINGS,
  RUNTIME_DELIVERY_MODEL_CONTENT_TYPE,
  RUNTIME_DELIVERY_MODEL_NOTE,
  decodeRuntimeDeliveryModelEnvelope,
  projectRuntimeDeliveryForModel,
  renderRuntimeDeliveryModelEnvelope
} = load('backend/reliableKernel/runtimeDeliveryProjection.js');
const { AcceptedAnswerTextPages } = load('backend/reliableKernel/acceptedAnswerTextPages.js');
const { projectToolResultForModel } = load('backend/reliableKernel/modelHandleCatalog.js');
const { projectToolResultBatch } = load('backend/reliableKernel/modelFacingContextProjection.js');
const { preparedContentObjectSteps } = load('backend/reliableKernel/contentObjectTransaction.js');
const {
  CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE,
  CHILD_CONVERSATION_DELETED_NOTICE
} = load('backend/reliableKernel/deliverySettlementSteps.js');

let f;
before(async () => { f = await openChildFixture({ holdRuntimeConvergence: true }); });
after(async () => { await f?.close(); });

async function readToolResultDetail(toolCallId) {
  const artifacts = await f.rows('ToolResultArtifact', { tool_call_id: toolCallId, role: 'no_effect_result' });
  assert.equal(artifacts.length, 1);
  const [contentObject] = await f.rows('ContentObject', { id: artifacts[0].content_object_id });
  return JSON.parse((await f.app.contentStore.read(contentObject)).toString('utf8'));
}

async function startedChild(parentTurnId, tag, completionPolicy = 'background', waitDeadlineAt) {
  const spawnToolCallId = await f.source(parentTurnId);
  const child = await f.app.runtime.children.spawn({
    ...f.command(spawnToolCallId),
    sourceKey: `spawn-${tag}`,
    completionPolicy,
    ...(waitDeadlineAt ? { waitDeadlineAt } : {})
  });
  await f.app.runtime.children.claimSpawnDispatch(child.effectIntentId);
  const receipt = await f.app.runtime.children.recordSpawnReceipt({
    sourceKey: `${child.childExecutionId}-spawned`,
    attemptId: child.attemptId,
    outcome: 'succeeded',
    detail: { adapter: 'fixture' }
  });
  const reconciled = await f.app.runtime.children.reconcileSpawnReceipt(receipt.effectReceiptId);
  if (completionPolicy === 'background') {
    assert.equal(reconciled.terminalToolResult, true);
  }
  return { child, spawnToolCallId };
}

async function withWaitOwner(t, child, ownerKind, action) {
  if (ownerKind === CHILD_INTENT_ANSWER_WAIT_OWNER_KIND) return action();
  const transaction = f.app.database.transaction.bind(f.app.database);
  const writer = t.mock.method(f.app.database, 'transaction', (steps, ...args) => transaction(
    steps.map((step) => {
      if (step.kind !== 'insert' || step.domain !== 'Operation'
        || step.row.owner_kind !== CHILD_INTENT_ANSWER_WAIT_OWNER_KIND) return step;
      const ownerId = ownerKind === CHILD_TURN_ANSWER_WAIT_OWNER_KIND
        ? childContinuationTurnId(child.childExecutionId, step.row.owner_id)
        : child.answerBridgeId;
      return repo('Operation').insertWithNextSequence(
        { ...step.row, owner_kind: ownerKind, owner_id: ownerId },
        { column: 'operation_seq', scope: { owner_kind: ownerKind, owner_id: ownerId } }
      );
    }),
    ...args
  ));
  try { return await action(); } finally { writer.mock.restore(); }
}

test('background spawn/send receipts expose deterministic assignmentKey and queue disposition that correlate with child_answer deliveries', async () => {
  const parent = await f.parent('issue-129-correlation');
  const parentTurn = await f.app.turns.input(parent.input('orchestrate child'));
  const { child, spawnToolCallId } = await startedChild(parentTurn.turnId, 'corr-1');
  const catalog = { entries: [{ kind: 'child', ref: 'A1', target: child.answerBridgeId }] };

  const spawnArtifact = await readToolResultDetail(spawnToolCallId);
  assert.equal(spawnArtifact.detail.assignmentKey, SPAWN_ASSIGNMENT_KEY);
  const spawnProjected = projectToolResultForModel('run_agent', spawnArtifact, catalog);
  assert.equal(spawnProjected.detail.childRef, 'A1');
  assert.equal(spawnProjected.detail.assignmentKey, 'spawn');
  assert.equal(spawnProjected.detail.childExecutionId, undefined);
  assert.equal(spawnProjected.detail.childConversationId, undefined);

  // Queue T2 behind active T1 (spawn turn).
  const sendT2ToolCallId = await f.source(parentTurn.turnId);
  const sentT2 = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-send-t2`,
    sourceToolCallId: sendT2ToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'queue_next_turn',
    content: 'Follow-up task T2',
    completionPolicy: 'background'
  });
  const expectedT2Key = childAssignmentKeyForSend(sentT2.turnIntentId);
  assert.match(expectedT2Key, /^send-[0-9a-f]{8}$/);
  assert.notEqual(expectedT2Key, 'spawn');

  const sendT2Artifact = await readToolResultDetail(sendT2ToolCallId);
  assert.equal(sendT2Artifact.detail.assignmentKey, expectedT2Key);
  assert.equal(sendT2Artifact.detail.disposition, 'queued_behind_active_turn');
  const sendT2Projected = projectToolResultForModel('run_agent', sendT2Artifact, catalog);
  assert.equal(sendT2Projected.detail.childRef, 'A1');
  assert.equal(sendT2Projected.detail.assignmentKey, expectedT2Key);
  assert.equal(sendT2Projected.detail.disposition, 'queued_behind_active_turn');

  // T1 (spawn) finishes while T2 is still queued; its child_answer must carry assignmentKey="spawn",
  // never T2's assignmentKey.
  const t1Submitted = await f.app.runtime.answers.submit({
    answerBridgeId: child.answerBridgeId,
    submissionId: `${child.childExecutionId}-t1-answer`,
    sourceTurnId: child.childTurnId,
    title: 'T1 final report',
    content: 'T1_REPORT_BODY',
    contentType: 'text/plain'
  });
  const t1ReadCurrent = await f.app.runtime.answers.readCurrent(child.answerBridgeId);
  assert.equal(t1ReadCurrent.status, 'submitted');
  assert.equal(t1ReadCurrent.assignmentKey, 'spawn');

  const t1Delivery = await f.app.runtime.deliveries.create({
    inboxItemId: t1Submitted.inboxItemId,
    targetConversationId: parent.id,
    targetTurnId: parentTurn.turnId,
    phase: 'current_turn'
  });
  const t1Advanced = await f.app.runtime.deliveries.advance(t1Delivery.delivery.id);
  const [t1Input] = await f.rows('PendingTurnInput', { id: t1Advanced.inputLink.pending_turn_input_id });
  const [t1ContentObj] = await f.rows('ContentObject', { id: t1Input.content_object_id });
  const t1Projected = await f.app.runtime.deliveries.projectInputForModel({
    pendingTurnInputId: t1Input.id,
    contentObjectId: t1ContentObj.id,
    content: await f.app.contentStore.read(t1ContentObj),
    contentType: t1ContentObj.content_type
  });
  assert.equal(t1Projected.envelope.kind, 'child_answer');
  assert.equal(t1Projected.envelope.assignmentKey, 'spawn');
  const t1Rendered = renderRuntimeDeliveryModelEnvelope(t1Projected.envelope, undefined, catalog);
  const [t1Header, t1JsonLine] = t1Rendered.split('\n');
  assert.ok(RUNTIME_DELIVERY_HEADER_OPENINGS.some(opening => t1Header.startsWith(opening)));
  assert.match(t1Header, /assignmentKey/);
  const t1Wire = JSON.parse(t1JsonLine);
  assert.equal(t1Wire.childRef, 'A1');
  assert.equal(t1Wire.assignmentKey, 'spawn');
  assert.equal(t1Wire.content, 'T1_REPORT_BODY');

  // Complete T1, admit T2, and verify T2's answer carries T2's assignmentKey.
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-complete` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);
  const admittedT2 = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-t2`,
    childExecutionId: child.childExecutionId,
    turnIntentId: sentT2.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, admittedT2.turnId),
    expectedT2Key
  );

  // While T2 is active, an interrupting send reports disposition="interrupting_active_turn".
  const interruptToolCallId = await f.source(parentTurn.turnId);
  const sentInterrupt = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-send-interrupt`,
    sourceToolCallId: interruptToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'interrupt_current_turn',
    content: 'Redirect task T3',
    completionPolicy: 'background'
  });
  const interruptArtifact = await readToolResultDetail(interruptToolCallId);
  assert.equal(interruptArtifact.detail.assignmentKey, childAssignmentKeyForSend(sentInterrupt.turnIntentId));
  assert.equal(interruptArtifact.detail.disposition, 'interrupting_active_turn');

  // Submit T2 answer and verify both readCurrent and projected child_answer carry expectedT2Key.
  const t2Submitted = await f.app.runtime.answers.submit({
    answerBridgeId: child.answerBridgeId,
    submissionId: `${child.childExecutionId}-t2-answer`,
    sourceTurnId: admittedT2.turnId,
    title: 'T2 final report',
    content: 'T2_REPORT_BODY',
    contentType: 'text/plain'
  });
  const t2ReadCurrent = await f.app.runtime.answers.readCurrent(child.answerBridgeId);
  assert.equal(t2ReadCurrent.status, 'submitted');
  assert.equal(t2ReadCurrent.assignmentKey, expectedT2Key);

  const t2Delivery = await f.app.runtime.deliveries.create({
    inboxItemId: t2Submitted.inboxItemId,
    targetConversationId: parent.id,
    targetTurnId: parentTurn.turnId,
    phase: 'current_turn'
  });
  const t2Advanced = await f.app.runtime.deliveries.advance(t2Delivery.delivery.id);
  const [t2Input] = await f.rows('PendingTurnInput', { id: t2Advanced.inputLink.pending_turn_input_id });
  const [t2ContentObj] = await f.rows('ContentObject', { id: t2Input.content_object_id });
  const t2Projected = await f.app.runtime.deliveries.projectInputForModel({
    pendingTurnInputId: t2Input.id,
    contentObjectId: t2ContentObj.id,
    content: await f.app.contentStore.read(t2ContentObj),
    contentType: t2ContentObj.content_type
  });
  assert.equal(t2Projected.envelope.assignmentKey, expectedT2Key);
  const t2Wire = JSON.parse(renderRuntimeDeliveryModelEnvelope(t2Projected.envelope, undefined, catalog).split('\n')[1]);
  assert.equal(t2Wire.assignmentKey, expectedT2Key);
  assert.equal(t2Wire.content, 'T2_REPORT_BODY');
});

test('background send to idle child reports queued_for_next_turn and foreground send timeouts preserve childControlHandle and assignmentKey at exact deadline across all wait owner kinds', async (t) => {
  const parent = await f.parent('issue-129-idle-and-timeout');
  const parentTurn = await f.app.turns.input(parent.input('orchestrate idle child'));
  const { child } = await startedChild(parentTurn.turnId, 'idle-1');

  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-idle-complete` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  const idleSendToolCallId = await f.source(parentTurn.turnId);
  const idleSent = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-idle-send`,
    sourceToolCallId: idleSendToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'queue_next_turn',
    content: 'Work for idle child',
    completionPolicy: 'background'
  });
  const idleArtifact = await readToolResultDetail(idleSendToolCallId);
  assert.equal(idleArtifact.detail.disposition, 'queued_for_next_turn');
  assert.equal(idleArtifact.detail.assignmentKey, childAssignmentKeyForSend(idleSent.turnIntentId));

  // Verify foreground send timeout at exact observedAt === deadline AND without passing turnIntentId
  // (matching recovery) across all three Operation owner kinds.
  for (const ownerKind of [
    CHILD_INTENT_ANSWER_WAIT_OWNER_KIND,
    CHILD_TURN_ANSWER_WAIT_OWNER_KIND,
    LEGACY_ANSWER_BRIDGE_WAIT_OWNER_KIND
  ]) {
    const fgSendToolCallId = await f.source(parentTurn.turnId);
    const deadline = new Date(Date.parse(f.now()) + 10_000).toISOString();
    const fgSent = await withWaitOwner(t, child, ownerKind, () => f.app.runtime.children.send({
      sourceKey: `${parent.id}-fg-timeout-${ownerKind}`,
      sourceToolCallId: fgSendToolCallId,
      childExecutionId: child.childExecutionId,
      mode: 'queue_next_turn',
      content: `Foreground wait (${ownerKind})`,
      completionPolicy: 'wait_for_answer',
      waitDeadlineAt: deadline
    }));
    const settled = await f.app.runtime.children.settleContinuationWaits({
      answerBridgeId: child.answerBridgeId,
      toolCallId: fgSendToolCallId,
      detail: { timeout: true },
      timeout: true,
      sourceIdentity: `${parent.id}-fg-timeout-${ownerKind}`,
      observedAt: deadline
    });
    assert.equal(settled.length, 1, ownerKind);
    const fgArtifact = await readToolResultDetail(fgSendToolCallId);
    assert.equal(fgArtifact.detail.answerBridgeId, child.answerBridgeId, ownerKind);
    assert.equal(fgArtifact.detail.assignmentKey, childAssignmentKeyForSend(fgSent.turnIntentId), ownerKind);
    assert.equal(fgArtifact.detail.timeout, undefined, ownerKind);
  }
});

test('an open foreground spawn wait cannot be hijacked by a later interrupt_current_turn send generation and waits boundedly without busy-spinning', async (t) => {
  const parent = await f.parent('issue-129-spawn-guard');
  const parentTurn = await f.app.turns.input(parent.input('spawn then interrupt send'));
  const spawnDeadline = new Date(Date.now() + 60_000).toISOString();
  const { child, spawnToolCallId } = await startedChild(
    parentTurn.turnId,
    'spawn-guard',
    'wait_for_answer',
    spawnDeadline
  );

  // Queue an interrupt_current_turn send while spawn's foreground wait is still open.
  const sendToolCallId = await f.source(parentTurn.turnId);
  const sent = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-interrupt-send`,
    sourceToolCallId: sendToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'interrupt_current_turn',
    content: 'Redirected assignment',
    completionPolicy: 'wait_for_answer',
    waitDeadlineAt: spawnDeadline
  });
  const sendKey = childAssignmentKeyForSend(sent.turnIntentId);

  // Spawn's turn terminates via normal continuation handoff (no partial answer).
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-interrupted` },
    turnId: child.childTurnId,
    terminalStatus: 'interrupted',
    reason: 'run_agent continuation interrupted current child Turn'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  // Admit the send generation and submit its answer before spawn's deadline expires.
  const admittedSend = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-interrupt-send`,
    childExecutionId: child.childExecutionId,
    turnIntentId: sent.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  const submitted = await f.app.runtime.answers.submit({
    answerBridgeId: child.answerBridgeId,
    submissionId: `${child.childExecutionId}-send-answer`,
    sourceTurnId: admittedSend.turnId,
    title: 'Send answer',
    content: 'SEND_GENERATION_RESULT',
    contentType: 'text/plain'
  });
  // Spawn's foreground wait must remain untouched — never settled with send's answer labeled "spawn".
  assert.equal(submitted.foregroundSettled, false);
  const [spawnExec] = await f.rows('ToolExecution', { tool_call_id: spawnToolCallId });
  assert.equal(spawnExec.status, 'waiting_answer');
  assert.equal((await f.rows('ToolResultArtifact', { tool_call_id: spawnToolCallId, role: 'no_effect_result' })).length, 0);

  // Send's own continuation wait settles cleanly with send's assignmentKey.
  const reconciled = await f.app.runtime.answers.reconcileCommittedWaits(submitted.submissionId);
  assert.deepEqual(reconciled.newlySettledToolCallIds, [sendToolCallId]);
  const sendArtifact = await readToolResultDetail(sendToolCallId);
  assert.equal(sendArtifact.detail.assignmentKey, sendKey);
  assert.equal(sendArtifact.detail.content, 'SEND_GENERATION_RESULT');

  // Exercise waitInitialForeground while snapshot.currentSubmission holds send's answer:
  // set a fresh 250ms deadline right before entering waitInitialForeground so setup latency
  // cannot elapse it; it must NOT busy-spin on 0ms loops, and must cleanly settle spawn's wait
  // at its deadline with assignmentKey="spawn" (not send's answer).
  const waitDeadline = new Date(Date.now() + 250).toISOString();
  await f.app.database.transaction([
    repo('ToolExecution').update(spawnExec.id, { wait_deadline_at: waitDeadline, updated_at: f.now() })
  ]);
  let waitCalls = 0;
  const originalWait = f.app.runtime.children.wait.bind(f.app.runtime.children);
  t.mock.method(f.app.runtime.children, 'wait', async (...args) => {
    waitCalls += 1;
    return originalWait(...args);
  });
  const coordinator = f.coordinator();
  const realNow = () => new Date().toISOString();
  coordinator.timestamp = realNow;
  await coordinator.waitInitialForeground(
    spawnToolCallId,
    child.childExecutionId,
    child.childTurnId,
    waitDeadline
  );
  assert.ok(
    waitCalls >= 2 && waitCalls <= 12,
    `expected bounded polling across 250ms deadline, got ${waitCalls} wait calls`
  );
  const spawnArtifact = await readToolResultDetail(spawnToolCallId);
  assert.equal(spawnArtifact.detail.assignmentKey, SPAWN_ASSIGNMENT_KEY);
  assert.equal(spawnArtifact.detail.content, undefined);
});

test('live interrupted send continuation forwards assignmentKey into its foreground wait settlement', async () => {
  const parent = await f.parent('issue-129-live-interrupted');
  const parentTurn = await f.app.turns.input(parent.input('live interrupted send'));
  const { child } = await startedChild(parentTurn.turnId, 'live-int');

  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-done` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  const sendToolCallId = await f.source(parentTurn.turnId);
  const deadline = new Date(Date.parse(f.now()) + 60_000).toISOString();
  const sent = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-send-int`,
    sourceToolCallId: sendToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'queue_next_turn',
    content: 'Interrupted send work',
    completionPolicy: 'wait_for_answer',
    waitDeadlineAt: deadline
  });
  const admitted = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-int`,
    childExecutionId: child.childExecutionId,
    turnIntentId: sent.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: deadline,
    leaseDurationMs: 60_000
  });

  // Record an explicit termination_request (interrupting state) and terminate the send turn as interrupted.
  const termContent = await f.app.contentStore.prepare(
    f.app.database,
    JSON.stringify({ kind: 'termination-request', reason: 'explicit stop' }),
    'application/vnd.limcode.turn-interrupt-request+json'
  );
  await f.app.database.transaction([
    ...preparedContentObjectSteps([termContent], 'test_termination_request'),
    repo('ChildExecution').update(child.childExecutionId, {
      status: 'interrupting',
      updated_at: f.now()
    }),
    repo('PendingTurnInput').insertWithNextPosition({
      id: `${admitted.turnId}-term-input`,
      turn_id: admitted.turnId,
      input_kind: 'termination_request',
      content_object_id: termContent.metadata.id,
      state: 'pending',
      created_at: f.now(),
      updated_at: f.now()
    }, { column: 'position', scope: { turn_id: admitted.turnId } })
  ]);
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${admitted.turnId}-interrupted` },
    turnId: admitted.turnId,
    terminalStatus: 'interrupted',
    reason: 'explicit stop'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, admitted.turnId);

  const coordinator = f.coordinator();
  const reconciled = await coordinator.reconcileTerminalChildTurn(child.childExecutionId, admitted.turnId);
  assert.equal(reconciled, true);
  const sendArtifact = await readToolResultDetail(sendToolCallId);
  assert.equal(sendArtifact.detail.interrupted, true);
  assert.equal(sendArtifact.detail.assignmentKey, childAssignmentKeyForSend(sent.turnIntentId));
});

test('persisted historical child_answer envelopes without assignmentKey preserve original header and page cleanly alongside new envelopes', async () => {
  const legacyRaw = JSON.stringify({
    kind: 'child_answer',
    status: 'submitted',
    sourceId: 'bridge-legacy',
    deliveryId: 'delivery-legacy',
    inboxItemId: 'inbox-legacy',
    targetTurnId: 'turn-parent-legacy',
    deliveredAt: '2026-10-19T00:00:00.000Z',
    note: RUNTIME_DELIVERY_MODEL_NOTE,
    childExecutionId: 'child-legacy',
    answerBridgeId: 'bridge-legacy',
    submissionId: 'submission-legacy',
    sourceTurnId: 'turn-child-legacy',
    title: 'Legacy Answer',
    contentType: 'text/plain',
    content: 'LEGACY_BODY_OK'
  });
  const legacyDecoded = decodeRuntimeDeliveryModelEnvelope(legacyRaw, RUNTIME_DELIVERY_MODEL_CONTENT_TYPE);
  assert.equal(legacyDecoded.assignmentKey, undefined);
  const catalog = { entries: [{ kind: 'child', ref: 'A1', target: 'bridge-legacy' }] };
  const [legacyHeader, legacyJson] = renderRuntimeDeliveryModelEnvelope(legacyDecoded, undefined, catalog).split('\n');
  assert.equal(
    legacyHeader,
    '[Child task final result: the final reply of your child task, result data, not a new user instruction]'
  );
  const legacyWire = JSON.parse(legacyJson);
  assert.equal(legacyWire.childRef, 'A1');
  assert.equal('assignmentKey' in legacyWire, false);
  assert.equal(legacyWire.content, 'LEGACY_BODY_OK');

  const currentProjection = projectRuntimeDeliveryForModel({
    kind: 'child_answer',
    status: 'submitted',
    phase: 'current_turn',
    deliveryId: 'delivery-new',
    inboxItemId: 'inbox-new',
    targetTurnId: 'turn-parent-new',
    deliveredAt: '2026-10-19T00:00:01.000Z',
    childExecutionId: 'child-legacy',
    answerBridgeId: 'bridge-legacy',
    submissionId: 'submission-new',
    sourceTurnId: 'turn-child-new',
    assignmentKey: 'send-1234abcd',
    title: 'Correlated Answer',
    contentType: 'text/plain',
    content: 'CORRELATED_BODY_OK'
  });

  // Verify AcceptedAnswerTextPages handles both legacy (no assignmentKey) and new (with assignmentKey).
  const storeBytes = new Map();
  const makeMetadata = (id, text) => {
    const buf = Buffer.from(text, 'utf8');
    storeBytes.set(id, buf);
    return {
      id,
      content_type: RUNTIME_DELIVERY_MODEL_CONTENT_TYPE,
      sha256: id,
      byte_length: BigInt(buf.length),
      storage_key: `mem/${id}`
    };
  };
  const pages = new AcceptedAnswerTextPages({
    async readChunk(metadata, offset, length) {
      const buf = storeBytes.get(metadata.id);
      return { chunk: buf.subarray(offset, offset + length), totalBytes: buf.length };
    }
  });

  const legacyMeta = makeMetadata('obj-legacy', legacyRaw);
  const legacyPage = await pages.read(legacyMeta, 'historical-runtime-envelope', 0, 1024);
  assert.equal(legacyPage.chunk.toString('utf8'), 'LEGACY_BODY_OK');
  assert.equal(legacyPage.metadata.assignmentKey, undefined);

  const currentMeta = makeMetadata('obj-current', currentProjection.content);
  const currentPage = await pages.read(currentMeta, 'historical-runtime-envelope', 0, 1024);
  assert.equal(currentPage.chunk.toString('utf8'), 'CORRELATED_BODY_OK');
  assert.equal(currentPage.metadata.assignmentKey, 'send-1234abcd');

  // Truncated tool_result_preview preserves assignmentKey and disposition.
  const truncated = projectToolResultBatch([{
    toolName: 'run_agent',
    response: {
      status: 'succeeded',
      detail: {
        childRef: 'A1',
        assignmentKey: 'send-1234abcd',
        disposition: 'queued_behind_active_turn',
        content: 'X'.repeat(80_000)
      }
    }
  }]).items[0];
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.response.assignmentKey, 'send-1234abcd');
  assert.equal(truncated.response.disposition, 'queued_behind_active_turn');
});

test('runtime-delivery continuation turns inherit their originating spawn and send assignmentKeys', async () => {
  const parent = await f.parent(
    'issue-129-runtime-cont',
    policy({ toolConfigs: { run_agent: { config: { maxConcurrentAgents: 4, maxChildAgentDepth: 2 } } } })
  );
  const parentTurn = await f.app.turns.input(parent.input('delegate with runtime continuations'));
  const { child } = await startedChild(parentTurn.turnId, 'rt-cont-child');
  const { child: grandchild } = await startedChild(child.childTurnId, 'rt-cont-grandchild');

  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-rt-done` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  const grandchildSubmitted = await f.app.runtime.answers.submit({
    answerBridgeId: grandchild.answerBridgeId,
    submissionId: `${grandchild.childExecutionId}-answer`,
    sourceTurnId: grandchild.childTurnId,
    title: 'Grandchild report',
    content: 'GRANDCHILD_DONE',
    contentType: 'text/plain'
  });
  const delivery = await f.app.runtime.deliveries.create({
    inboxItemId: grandchildSubmitted.inboxItemId,
    targetConversationId: child.childConversationId,
    phase: 'next_turn'
  });
  const queuedSpawnCont = await f.app.runtime.children.queueRuntimeDeliveryContinuation({
    sourceKey: `${parent.id}-queue-rt-cont`,
    childExecutionId: child.childExecutionId,
    sourceTurnId: child.childTurnId,
    deliveryId: delivery.delivery.id
  });
  assert.ok(queuedSpawnCont);
  const admittedSpawnCont = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-rt-cont`,
    childExecutionId: child.childExecutionId,
    turnIntentId: queuedSpawnCont.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, admittedSpawnCont.turnId),
    SPAWN_ASSIGNMENT_KEY
  );

  await f.app.agentLoop.absorbRuntimeDeliveryInputs(admittedSpawnCont.turnId);
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${admittedSpawnCont.turnId}-rt-done` },
    turnId: admittedSpawnCont.turnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, admittedSpawnCont.turnId);

  // Now send T2, complete T2, and wake T2 via a process_completion runtime delivery;
  // verify the continuation inherits T2's send-<8hex> assignmentKey rather than "spawn".
  const sendToolCallId = await f.source(parentTurn.turnId);
  const sent = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-send-for-process-cont`,
    sourceToolCallId: sendToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'queue_next_turn',
    content: 'Run background command for T2',
    completionPolicy: 'background'
  });
  const expectedSendKey = childAssignmentKeyForSend(sent.turnIntentId);
  const admittedSend = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-send-for-process`,
    childExecutionId: child.childExecutionId,
    turnIntentId: sent.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${admittedSend.turnId}-done` },
    turnId: admittedSend.turnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, admittedSend.turnId);

  const procId = `${parent.id}-proc`;
  const at = f.now();
  const procPayload = await f.app.contentStore.prepare(
    f.app.database,
    JSON.stringify({
      kind: 'process_completion',
      processId: procId,
      processReceiptId: `receipt-${procId}`,
      sourceTurnId: admittedSend.turnId,
      conversationId: child.childConversationId
    }),
    'application/vnd.limcode.process-completion+json'
  );
  await f.app.database.transaction([
    ...preparedContentObjectSteps([procPayload], 'test_process_completion'),
    repo('Process').insert({
      id: procId,
      status: 'exited',
      wrapper_nonce: `nonce-${procId}`,
      wrapper_pid: 0n,
      child_pid: null,
      process_group_id: null,
      start_fingerprint: `fp-${procId}`,
      command_digest: `digest-${procId}`,
      spool_locator: `fixture-${procId}`,
      retained_bytes: 0n,
      retained_chunks: 0n,
      dropped_bytes: 0n,
      truncated: 0n,
      started_at: at,
      updated_at: at,
      completed_at: at
    }),
    repo('ProcessCompletionSourceLink').insert({
      id: `source-${procId}`,
      process_id: procId,
      conversation_id: child.childConversationId,
      source_turn_id: admittedSend.turnId,
      source_tool_call_id: `${procId}-tool`,
      created_at: at
    }),
    repo('ProcessReceipt').insert({
      id: `receipt-${procId}`,
      process_id: procId,
      outcome: 'succeeded',
      exit_code: 0n,
      exit_signal: null,
      wrapper_nonce: `nonce-${procId}`,
      start_fingerprint: `fp-${procId}`,
      received_at: at
    }),
    repo('RuntimeInboxItem').insert({
      id: procId,
      dedupe_key: `fixture:${procId}`,
      source_kind: 'process_receipt',
      source_id: `receipt-${procId}`,
      state: 'available',
      created_at: at,
      updated_at: at
    }),
    repo('RuntimeInboxPayloadLink').insert({
      id: `payload-${procId}`,
      inbox_item_id: procId,
      content_object_id: procPayload.metadata.id,
      created_at: at
    })
  ]);
  const procDelivery = await f.app.runtime.deliveries.createAutomatic({
    inboxItemId: procId,
    targetConversationId: child.childConversationId,
    sourceTurnId: admittedSend.turnId
  });
  assert.equal(procDelivery.delivery.phase, 'next_turn');
  const queuedSendCont = await f.app.runtime.children.queueRuntimeDeliveryContinuation({
    sourceKey: `${parent.id}-queue-send-proc-cont`,
    childExecutionId: child.childExecutionId,
    sourceTurnId: admittedSend.turnId,
    deliveryId: procDelivery.delivery.id
  });
  assert.ok(queuedSendCont);
  const admittedSendCont = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-send-proc-cont`,
    childExecutionId: child.childExecutionId,
    turnIntentId: queuedSendCont.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, admittedSendCont.turnId),
    expectedSendKey
  );
});

test('deleting a child conversation before its parent absorbs a send answer preserves assignmentKey in the replacement child_failure notice and stays compatible with legacy notices', async () => {
  const parent = await f.parent('issue-129-delete-notice');
  const parentTurn = await f.app.turns.input(parent.input('orchestrate child before deletion'));
  const { child } = await startedChild(parentTurn.turnId, 'del-notice');
  const catalog = { entries: [{ kind: 'child', ref: 'A1', target: child.answerBridgeId }] };

  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-del-done` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  const sendToolCallId = await f.source(parentTurn.turnId);
  const sent = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-send-before-delete`,
    sourceToolCallId: sendToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'queue_next_turn',
    content: 'Follow-up work before deletion',
    completionPolicy: 'background'
  });
  const expectedSendKey = childAssignmentKeyForSend(sent.turnIntentId);
  const admittedSend = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-before-delete`,
    childExecutionId: child.childExecutionId,
    turnIntentId: sent.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  const submitted = await f.app.runtime.answers.submit({
    answerBridgeId: child.answerBridgeId,
    submissionId: `${child.childExecutionId}-deleted-send-answer`,
    sourceTurnId: admittedSend.turnId,
    title: 'Send report before delete',
    content: 'SECRET_DELETED_SEND_BODY',
    contentType: 'text/plain'
  });
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${admittedSend.turnId}-del-send-done` },
    turnId: admittedSend.turnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, admittedSend.turnId);

  // Delivery is pending on the running parent Turn (not yet absorbed) when the child is deleted.
  const delivery = await f.app.runtime.deliveries.create({
    inboxItemId: submitted.inboxItemId,
    targetConversationId: parent.id,
    targetTurnId: parentTurn.turnId,
    phase: 'current_turn'
  });
  const deleted = await f.app.conversationDeletion.delete(child.childConversationId);
  assert.deepEqual(deleted?.deletedConversationIds, [child.childConversationId]);

  const inputLinks = await f.rows('RuntimeDeliveryInputLink', { delivery_id: delivery.delivery.id });
  assert.equal(inputLinks.length, 1);
  const [noticeInput] = await f.rows('PendingTurnInput', { id: inputLinks[0].pending_turn_input_id });
  const [noticeContentObj] = await f.rows('ContentObject', { id: noticeInput.content_object_id });
  assert.equal(noticeContentObj.content_type, CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE);
  const noticeBytes = await f.app.contentStore.read(noticeContentObj);
  const noticeJson = JSON.parse(noticeBytes.toString('utf8'));
  assert.equal(noticeJson.kind, 'child_answer_source_deleted');
  assert.equal(noticeJson.assignmentKey, expectedSendKey);

  const projected = await f.app.runtime.deliveries.projectInputForModel({
    pendingTurnInputId: noticeInput.id,
    contentObjectId: noticeContentObj.id,
    content: noticeBytes,
    contentType: noticeContentObj.content_type
  });
  assert.equal(projected.envelope.kind, 'child_failure');
  assert.equal(projected.envelope.status, 'failed');
  assert.equal(projected.envelope.assignmentKey, expectedSendKey);
  assert.equal(projected.envelope.content, CHILD_CONVERSATION_DELETED_NOTICE);
  const rendered = renderRuntimeDeliveryModelEnvelope(projected.envelope, undefined, catalog);
  const wire = JSON.parse(rendered.split('\n')[1]);
  assert.equal(wire.kind, 'child_failure');
  assert.equal(wire.childRef, 'A1');
  assert.equal(wire.assignmentKey, expectedSendKey);
  assert.equal(wire.content, CHILD_CONVERSATION_DELETED_NOTICE);
  assert.equal(rendered.includes('SECRET_DELETED_SEND_BODY'), false);

  // Backward compatibility: a legacy child_answer_source_deleted notice without assignmentKey projects cleanly.
  const { assignmentKey: _omitted, ...legacyNoticePayload } = noticeJson;
  const legacyNotice = await f.app.contentStore.prepare(
    f.app.database,
    JSON.stringify(legacyNoticePayload),
    CHILD_ANSWER_SOURCE_DELETED_CONTENT_TYPE
  );
  await f.app.database.transaction([
    ...preparedContentObjectSteps([legacyNotice], 'legacy_deleted_notice'),
    repo('PendingTurnInput').update(noticeInput.id, {
      content_object_id: legacyNotice.metadata.id,
      updated_at: f.now()
    })
  ]);
  const legacyProjected = await f.app.runtime.deliveries.projectInputForModel({
    pendingTurnInputId: noticeInput.id,
    contentObjectId: legacyNotice.metadata.id,
    content: await f.app.contentStore.read(legacyNotice.metadata),
    contentType: legacyNotice.metadata.content_type
  });
  assert.equal(legacyProjected.envelope.kind, 'child_failure');
  assert.equal(legacyProjected.envelope.assignmentKey, undefined);
  assert.equal(legacyProjected.envelope.content, CHILD_CONVERSATION_DELETED_NOTICE);
  const legacyWire = JSON.parse(renderRuntimeDeliveryModelEnvelope(legacyProjected.envelope, undefined, catalog).split('\n')[1]);
  assert.equal('assignmentKey' in legacyWire, false);
  assert.equal(legacyWire.content, CHILD_CONVERSATION_DELETED_NOTICE);
});

test('two-hop runtime-delivery continuation chain preserves originating send assignmentKey', async () => {
  const parent = await f.parent('issue-129-two-hop-cont');
  const parentTurn = await f.app.turns.input(parent.input('delegate two-hop runtime continuation'));
  const { child } = await startedChild(parentTurn.turnId, 'two-hop-child');

  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-hop-init-done` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  const sendToolCallId = await f.source(parentTurn.turnId);
  const sent = await f.app.runtime.children.send({
    sourceKey: `${parent.id}-send-two-hop`,
    sourceToolCallId: sendToolCallId,
    childExecutionId: child.childExecutionId,
    mode: 'queue_next_turn',
    content: 'Start multi-hop background process chain',
    completionPolicy: 'background'
  });
  const expectedSendKey = childAssignmentKeyForSend(sent.turnIntentId);
  const admittedSend = await f.app.runtime.children.admitQueuedIntent({
    sourceKey: `${parent.id}-admit-two-hop`,
    childExecutionId: child.childExecutionId,
    turnIntentId: sent.turnIntentId,
    leaseOwnerId: 'test-owner',
    leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
    leaseDurationMs: 60_000
  });
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${admittedSend.turnId}-done` },
    turnId: admittedSend.turnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, admittedSend.turnId);

  const continueViaProcess = async (sourceTurnId, hopTag) => {
    const procId = `${parent.id}-proc-${hopTag}`;
    const at = f.now();
    const procPayload = await f.app.contentStore.prepare(
      f.app.database,
      JSON.stringify({
        kind: 'process_completion',
        processId: procId,
        processReceiptId: `receipt-${procId}`,
        sourceTurnId,
        conversationId: child.childConversationId
      }),
      'application/vnd.limcode.process-completion+json'
    );
    await f.app.database.transaction([
      ...preparedContentObjectSteps([procPayload], `test_proc_${hopTag}`),
      repo('Process').insert({
        id: procId,
        status: 'exited',
        wrapper_nonce: `nonce-${procId}`,
        wrapper_pid: 0n,
        child_pid: null,
        process_group_id: null,
        start_fingerprint: `fp-${procId}`,
        command_digest: `digest-${procId}`,
        spool_locator: `fixture-${procId}`,
        retained_bytes: 0n,
        retained_chunks: 0n,
        dropped_bytes: 0n,
        truncated: 0n,
        started_at: at,
        updated_at: at,
        completed_at: at
      }),
      repo('ProcessCompletionSourceLink').insert({
        id: `source-${procId}`,
        process_id: procId,
        conversation_id: child.childConversationId,
        source_turn_id: sourceTurnId,
        source_tool_call_id: `${procId}-tool`,
        created_at: at
      }),
      repo('ProcessReceipt').insert({
        id: `receipt-${procId}`,
        process_id: procId,
        outcome: 'succeeded',
        exit_code: 0n,
        exit_signal: null,
        wrapper_nonce: `nonce-${procId}`,
        start_fingerprint: `fp-${procId}`,
        received_at: at
      }),
      repo('RuntimeInboxItem').insert({
        id: procId,
        dedupe_key: `fixture:${procId}`,
        source_kind: 'process_receipt',
        source_id: `receipt-${procId}`,
        state: 'available',
        created_at: at,
        updated_at: at
      }),
      repo('RuntimeInboxPayloadLink').insert({
        id: `payload-${procId}`,
        inbox_item_id: procId,
        content_object_id: procPayload.metadata.id,
        created_at: at
      })
    ]);
    const delivery = await f.app.runtime.deliveries.createAutomatic({
      inboxItemId: procId,
      targetConversationId: child.childConversationId,
      sourceTurnId
    });
    assert.equal(delivery.delivery.phase, 'next_turn');
    const queued = await f.app.runtime.children.queueRuntimeDeliveryContinuation({
      sourceKey: `${parent.id}-queue-${hopTag}`,
      childExecutionId: child.childExecutionId,
      sourceTurnId,
      deliveryId: delivery.delivery.id
    });
    assert.ok(queued);
    return f.app.runtime.children.admitQueuedIntent({
      sourceKey: `${parent.id}-admit-${hopTag}`,
      childExecutionId: child.childExecutionId,
      turnIntentId: queued.turnIntentId,
      leaseOwnerId: 'test-owner',
      leaseExpiresAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
      leaseDurationMs: 60_000
    });
  };

  // Hop 1: send turn -> process completion continuation.
  const hop1 = await continueViaProcess(admittedSend.turnId, 'hop1');
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, hop1.turnId),
    expectedSendKey
  );
  await f.app.agentLoop.absorbRuntimeDeliveryInputs(hop1.turnId);
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${hop1.turnId}-done` },
    turnId: hop1.turnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, hop1.turnId);

  // Hop 2: hop 1 continuation -> second process completion continuation.
  const hop2 = await continueViaProcess(hop1.turnId, 'hop2');
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, hop2.turnId),
    expectedSendKey
  );
});

test('manual user input and retry turns in a child conversation return null assignmentKey and cannot settle an open spawn foreground wait', async () => {
  const parent = await f.parent('issue-129-manual-and-retry');
  const parentTurn = await f.app.turns.input(parent.input('spawn with open foreground wait'));
  const spawnDeadline = new Date(Date.parse(f.now()) + 60_000).toISOString();
  const { child, spawnToolCallId } = await startedChild(
    parentTurn.turnId,
    'manual-retry',
    'wait_for_answer',
    spawnDeadline
  );

  // End the spawn turn without submitting an answer so spawn's foreground wait remains open.
  await f.app.turns.terminal({
    source: { kind: 'internal', key: `${child.childTurnId}-manual-prep-done` },
    turnId: child.childTurnId,
    terminalStatus: 'completed',
    reason: 'done'
  });
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, child.childTurnId);

  // 1) Manual user input inside the child conversation tab.
  const manualTurn = await f.app.database.conversationOwners.run(child.childConversationId, () =>
    f.app.turns.input({
      source: { kind: 'command', key: `${parent.id}-child-manual-input` },
      conversationId: child.childConversationId,
      content: 'Manual user message inside child tab',
      leaseOwnerId: `manual-owner:${f.app.database.hostBootId}`,
      hostBootId: f.app.database.hostBootId,
      leaseExpiresAt: spawnDeadline,
      membership: { kind: 'child_execution', childExecutionId: child.childExecutionId }
    })
  );
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, manualTurn.turnId),
    null
  );
  assert.equal(
    await f.app.runtime.children.prepareForegroundSettlement({
      childExecutionId: child.childExecutionId,
      sourceTurnId: manualTurn.turnId,
      status: 'succeeded',
      detail: { answerBridgeId: child.answerBridgeId },
      sourceIdentity: `${parent.id}-manual-turn-attempt`
    }),
    null
  );

  // Drive the manual turn to produce a model Message, then retry that model Message.
  await f.app.database.conversationOwners.run(child.childConversationId, () =>
    f.app.agentLoop.drive(manualTurn.turnId)
  );
  await f.app.runtime.children.observeTurnTerminal(child.childExecutionId, manualTurn.turnId);
  const modelMsgLinks = await f.rows('MessageTurnLink', { turn_id: manualTurn.turnId, role: 'model' });
  assert.equal(modelMsgLinks.length, 1);
  const modelMessageId = String(modelMsgLinks[0].message_id);
  const [currentRevLink] = await f.rows('MessageCurrentRevisionLink', { message_id: modelMessageId });

  // 2) Retry turn inside the child conversation tab.
  const retryTurn = await f.app.database.conversationOwners.run(child.childConversationId, () =>
    f.app.turns.retry({
      source: { kind: 'command', key: `${parent.id}-child-retry-turn` },
      conversationId: child.childConversationId,
      sourceTurnId: manualTurn.turnId,
      target: { kind: 'message', messageId: modelMessageId },
      expectedMessageRevisionId: String(currentRevLink.revision_id),
      leaseOwnerId: `retry-owner:${f.app.database.hostBootId}`,
      hostBootId: f.app.database.hostBootId,
      leaseExpiresAt: spawnDeadline,
      membership: { kind: 'child_execution', childExecutionId: child.childExecutionId }
    })
  );
  assert.equal(
    await childTaskAssignmentKey(f.app.database, f.app.contentStore, child.childExecutionId, retryTurn.turnId),
    null
  );
  assert.equal(
    await f.app.runtime.children.prepareForegroundSettlement({
      childExecutionId: child.childExecutionId,
      sourceTurnId: retryTurn.turnId,
      status: 'succeeded',
      detail: { answerBridgeId: child.answerBridgeId },
      sourceIdentity: `${parent.id}-retry-turn-attempt`
    }),
    null
  );

  // Spawn's foreground wait must remain untouched throughout.
  const [spawnExec] = await f.rows('ToolExecution', { tool_call_id: spawnToolCallId });
  assert.equal(spawnExec.status, 'waiting_answer');
  assert.equal(
    (await f.rows('ToolResultArtifact', { tool_call_id: spawnToolCallId, role: 'no_effect_result' })).length,
    0
  );
});
