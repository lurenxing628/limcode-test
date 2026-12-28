import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createTaskRuntime } from './ui-task-feed-fixture.mjs';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const { projectConversationTaskListRecord } = require(path.join(compiled, 'backend/reliableKernel/clientProjection.js'));
const { CurrentTurnTaskCardCache } = require(path.join(compiled, 'backend/reliableKernel/currentTurnTaskSnapshot.js'));
const {
  approvedSubmitPlanTaskOperation,
  readCurrentTurnTaskCard
} = require(path.join(compiled, 'backend/reliableKernel/currentTurnTaskProjection.js'));
const { normalizeSubmitPlanToolRequest } = require(path.join(compiled, 'shared/planReview.js'));
const { requireTaskListOperation } = require(path.join(compiled, 'shared/taskListProjection.js'));
const { validateBuiltinToolArguments } = require(path.join(compiled, 'backend/reliableKernel/builtinToolArguments.js'));
const { toSqliteFilePath } = require(path.join(compiled, 'backend/reliableKernel/sqliteFilePath.js'));
const Database = require('better-sqlite3');
const conversationId = 'task-feed-conversation';
const turnId = 'task-feed-turn';

async function taskReader(t) {
  const runtime = await createTaskRuntime();
  let reader;
  t.after(async () => { reader?.close(); await runtime.close(); });
  reader = new Database(toSqliteFilePath(runtime.database.binding.paths.databasePath), { readonly: true });
  reader.defaultSafeIntegers(true);
  return { runtime, reader };
}

test('client task candidates stop at the latest rewrite and snapshots omit the unused history array', async t => {
  const { runtime, reader } = await taskReader(t);
  await runtime.settle('task-feed-latest-rewrite', { detail: { kind: 'task-list', operation: {
    mode: 'rewrite', items: [{ title: 'Latest', status: 'pending' }]
  } } });
  const candidates = [], statements = [], bodies = [];
  const prepare = reader.prepare.bind(reader);
  reader.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.includes('artifact_content_object_id')) return statement;
    statements.push(statement);
    const iterate = statement.iterate.bind(statement);
    statement.iterate = function* (...parameters) {
      for (const row of iterate(...parameters)) { candidates.push(row.id); yield row; }
    };
    statement.all = () => assert.fail('task candidates must not be materialized before reading the rewrite');
    return statement;
  };
  const result = reader.transaction(() => projectConversationTaskListRecord(reader, conversationId, {
    readVerifiedBytes(metadata) { bodies.push(metadata.id); return runtime.contentBytes.get(metadata.id); }
  }))();
  assert.equal(result.currentTaskList.baselineToolCallId, 'task-feed-latest-rewrite');
  assert.equal(result.currentTaskList.operationCount, 1);
  assert.deepEqual(result.currentTaskList.items.map(item => item.title), ['Latest']);
  assert.deepEqual(candidates, ['task-feed-latest-rewrite'], 'the older settled rewrite must not be consumed');
  assert.equal(bodies.length, 1);
  assert.equal(statements.length, 1);
  assert.equal(statements[0].busy, false, 'breaking at the rewrite must close the SQLite iterator');

  const active = await runtime.database.clientProjectionSnapshot(conversationId);
  assert.equal(Object.hasOwn(active.snapshot.activeConversationWindow, 'taskList'), false);
  assert.deepEqual(active.snapshot.activeConversationWindow.currentTaskList, result.currentTaskList);
  const navigation = await runtime.database.clientProjectionSnapshot(null);
  assert.equal(Object.hasOwn(navigation.snapshot.activeConversationWindow, 'taskList'), false);
});

test('client and model cards skip arguments of rejected Plans and Plans approved for a new conversation', async t => {
  const { runtime, reader } = await taskReader(t);
  const plan = (status, executionTarget) => ({ output: {
    kind: 'submit_plan.result', proposalId: 'task-feed-proposal', status, executionTarget
  } });
  await runtime.settle('task-feed-plan', { detail: plan('approved', 'new_conversation') });
  await runtime.settle('task-feed-rejected-plan', { detail: plan('rejected', 'current_conversation') });
  const forbiddenArguments = new Set(reader.prepare(
    'SELECT arguments_object_id FROM tool_call WHERE id IN (?, ?)'
  ).all('task-feed-plan', 'task-feed-rejected-plan').map(row => row.arguments_object_id));
  const bodies = [];
  const readVerifiedBytes = metadata => {
    bodies.push(metadata.id);
    assert.equal(forbiddenArguments.has(metadata.id), false, 'a non-authoritative Plan must not read its arguments');
    return runtime.contentBytes.get(metadata.id);
  };
  const client = reader.transaction(() => projectConversationTaskListRecord(reader, conversationId, { readVerifiedBytes }))();
  assert.equal(client.currentTaskList.sourceToolCallId, 'task-feed-base');
  assert.equal(client.currentTaskList.stats.pending, 1);
  assert.equal(bodies.length, 3, 'only both Plan results and the authoritative baseline are read');
  bodies.length = 0;
  const model = reader.transaction(() => new CurrentTurnTaskCardCache().read(reader, turnId, readVerifiedBytes))();
  assert.equal(model.card.sourceToolCallId, 'task-feed-base');
  assert.equal(model.card.counts.pending, 1);
  assert.equal(bodies.length, 3);
});

test('client task projection propagates SQLite errors raised while advancing its iterator', async t => {
  const { runtime, reader } = await taskReader(t);
  const failure = new Error('task cursor stepping failed');
  reader.function('task_cursor_step', () => { throw failure; });
  const prepare = reader.prepare.bind(reader);
  let candidateStatement;
  reader.prepare = sql => {
    if (!sql.includes('artifact_content_object_id')) return prepare(sql);
    candidateStatement = prepare(sql.replace(
      'WHERE membership.conversation_id =', 'WHERE task_cursor_step() AND membership.conversation_id ='
    ));
    return candidateStatement;
  };
  assert.throws(() => reader.transaction(() => projectConversationTaskListRecord(reader, conversationId, {
    readVerifiedBytes: metadata => runtime.contentBytes.get(metadata.id)
  }))(), error => error === failure);
  assert.ok(candidateStatement, 'the real SQL statement must prepare before failing during iteration');
  assert.equal(candidateStatement.busy, false);
});

test('approved submit_plan with omitted/null/blank taskList.mode resolves as rewrite in both model card and client projection', async t => {
  const approvedArtifact = toolCallId => ({
    toolCallId,
    status: 'succeeded',
    detail: {
      output: {
        kind: 'submit_plan.result',
        proposalId: 'omitted-mode-proposal',
        status: 'approved',
        executionTarget: 'current_conversation'
      }
    }
  });
  for (const taskList of [
    { items: [{ title: 'Step A', status: 'pending' }] },
    { mode: null, items: [{ title: 'Step A', status: 'pending' }] },
    { mode: '   ', items: [{ title: 'Step A', status: 'pending' }] }
  ]) {
    const rawArgs = { plan: 'Execute plan', taskList };
    const normalized = normalizeSubmitPlanToolRequest(rawArgs);
    const projectedFromObject = approvedSubmitPlanTaskOperation({
      argumentsValue: rawArgs,
      resultArtifactValue: approvedArtifact('plan-call-unit'),
      toolCallId: 'plan-call-unit'
    });
    assert.deepEqual(projectedFromObject, normalized.taskList);

    const rawArgsJson = JSON.stringify(rawArgs);
    const normalizedFromJson = normalizeSubmitPlanToolRequest(rawArgsJson);
    const projectedFromJson = approvedSubmitPlanTaskOperation({
      argumentsValue: rawArgsJson,
      resultArtifactValue: approvedArtifact('plan-call-json'),
      toolCallId: 'plan-call-json'
    });
    assert.deepEqual(projectedFromJson, normalizedFromJson.taskList);

    assert.throws(() => requireTaskListOperation(taskList), /Task list operation mode must be rewrite or update/);
    assert.throws(
      () => validateBuiltinToolArguments('update_task_list', taskList),
      /Task list operation mode must be rewrite or update/
    );
  }

  for (const invalid of [
    { taskList: { mode: 'invalid', items: [{ title: 'Step A', status: 'pending' }] }, pattern: /Task list operation mode must be rewrite or update/ },
    { taskList: { mode: 'update', items: [{ title: 'Step A', status: 'pending' }] }, pattern: /submit_plan taskList must use mode="rewrite"/ },
    { taskList: { items: [] }, pattern: /submit_plan taskList must contain at least one task/ },
    { taskList: { mode: null, items: [] }, pattern: /submit_plan taskList must contain at least one task/ },
    { taskList: { mode: 'rewrite', items: [] }, pattern: /submit_plan taskList must contain at least one task/ }
  ]) {
    assert.throws(() => normalizeSubmitPlanToolRequest({ plan: 'Execute plan', taskList: invalid.taskList }), invalid.pattern);
    assert.throws(() => approvedSubmitPlanTaskOperation({
      argumentsValue: { plan: 'Execute plan', taskList: invalid.taskList },
      resultArtifactValue: approvedArtifact('plan-call-invalid'),
      toolCallId: 'plan-call-invalid'
    }), invalid.pattern);
  }

  const { runtime, reader } = await taskReader(t);
  await runtime.addNativeCall('task-feed-omitted-mode-plan', 'submit_plan', {
    plan: 'Run approved steps',
    taskList: { items: [{ title: 'Approved step', status: 'pending' }] }
  });
  await runtime.settle('task-feed-omitted-mode-plan', {
    detail: {
      output: {
        kind: 'submit_plan.result',
        proposalId: 'omitted-mode-proposal',
        status: 'approved',
        executionTarget: 'current_conversation'
      }
    }
  });

  const modelCard = await readCurrentTurnTaskCard(runtime.database, turnId);
  assert.equal(modelCard.sourceToolCallId, 'task-feed-omitted-mode-plan');
  assert.equal(modelCard.baselineToolCallId, 'task-feed-omitted-mode-plan');
  assert.equal(modelCard.counts.total, 1);
  assert.equal(modelCard.counts.pending, 1);
  assert.match(modelCard.card, /Approved step/);

  const client = reader.transaction(() => projectConversationTaskListRecord(reader, conversationId, {
    readVerifiedBytes: metadata => runtime.contentBytes.get(metadata.id)
  }))();
  assert.equal(client.currentTaskList.sourceToolCallId, 'task-feed-omitted-mode-plan');
  assert.deepEqual(client.currentTaskList.items.map(item => item.title), ['Approved step']);

  const snapshot = await runtime.database.clientProjectionSnapshot(conversationId);
  assert.equal(snapshot.snapshot.activeConversationWindow.currentTaskList.sourceToolCallId, 'task-feed-omitted-mode-plan');

  await runtime.addNativeCall('task-feed-stringified-plan', 'submit_plan', JSON.stringify({
    plan: 'Run stringified approved steps',
    taskList: { mode: null, items: [{ title: 'Stringified step', status: 'in_progress' }] }
  }));
  await runtime.settle('task-feed-stringified-plan', {
    detail: {
      output: {
        kind: 'submit_plan.result',
        proposalId: 'stringified-mode-proposal',
        status: 'approved',
        executionTarget: 'current_conversation'
      }
    }
  });

  const stringifiedCard = await readCurrentTurnTaskCard(runtime.database, turnId);
  assert.equal(stringifiedCard.sourceToolCallId, 'task-feed-stringified-plan');
  assert.equal(stringifiedCard.counts.inProgress, 1);
  assert.match(stringifiedCard.card, /Stringified step/);

  const stringifiedClient = reader.transaction(() => projectConversationTaskListRecord(reader, conversationId, {
    readVerifiedBytes: metadata => runtime.contentBytes.get(metadata.id)
  }))();
  assert.equal(stringifiedClient.currentTaskList.sourceToolCallId, 'task-feed-stringified-plan');
  assert.deepEqual(stringifiedClient.currentTaskList.items.map(item => item.title), ['Stringified step']);
});
