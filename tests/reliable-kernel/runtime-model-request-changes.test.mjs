import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test, { before, after } from 'node:test';
import {
  createHistoryFixture, openRuntime, openStore, modelAggregate, readSql, rawSql, kernel, kernelFile, repo, NOW
} from './fixtures/ci-storage-history.mjs';

const { withRuntimeMaintenance } = kernelFile('runtimeHostControl.js');
const { savepoint } = kernelFile('repositories.js');
const LATER = '2026-12-03T08:00:00.000Z';
let fixture, database, contentId;

before(async () => {
  fixture = await createHistoryFixture();
  database = await openRuntime(fixture.current);
  contentId = (await openStore(fixture.current, database).ingest(database, 'Model request aggregate', 'text/plain')).id;
});
after(async () => {
  await database?.close();
  if (fixture) await fs.rm(fixture.base, { recursive: true, force: true });
});

const conversation = id => ({
  id: `${id}-conversation`, title: id, status: 'active', created_at: NOW, updated_at: NOW
});
function parentSteps(id, terminal = false) {
  return [
    repo('Conversation').insert(conversation(id)),
    repo('Turn').insert({
      id: `${id}-turn`, conversation_id: `${id}-conversation`, status: terminal ? 'terminated' : 'active',
      terminal_at: terminal ? NOW : null, created_at: NOW, updated_at: NOW
    }),
    ...(terminal ? [repo('TurnTermination').insert({
      id: `${id}-termination`, turn_id: `${id}-turn`, terminal_status: 'completed', reason: 'fixture', created_at: NOW
    })] : [])
  ];
}
function preparedSteps(id) {
  return modelAggregate(`${id}-turn`, id, contentId)
    .filter(step => step.domain !== 'ModelStreamFence')
    .map(step => repo(step.domain).insert({
      ...step.row, status: step.domain === 'ModelRequest' ? 'prepared' : 'pending',
      ...(step.domain === 'ModelRequest' ? { terminal_state: null } : {}),
      ...(step.domain === 'Attempt' ? { completed_at: null } : {})
    }));
}
const read = async (domain, id, source = database) => (await source.snapshot([repo(domain).get(id)])).snapshot[0];
const invariant = (id, message) => error => {
  assert.equal(error.code, 'RUNTIME_DATA_INVARIANT');
  assert.equal(error.domain, 'ModelRequest');
  assert.equal(error.recordId, id);
  if (message) assert.match(error.message, message);
  return true;
};

test('operation-only and attempt-only changes validate their unchanged request and roll back the whole transaction', async () => {
  const id = 'changes-members';
  await database.transaction([...parentSteps(id), ...preparedSteps(id)]);
  for (const [domain, memberId] of [['Operation', `${id}_operation`], ['Attempt', `${id}_attempt`]]) {
    await assert.rejects(database.transaction([
      repo('Conversation').update(`${id}-conversation`, { title: 'must roll back', updated_at: LATER }),
      repo(domain).update(memberId, { status: 'running', updated_at: LATER })
    ]), invariant(id, /Prepared ModelRequest .* aggregate is inconsistent/));
    assert.equal((await read(domain, memberId)).status, 'pending');
    assert.equal((await read(domain, memberId)).updated_at, NOW);
    assert.equal((await read('Conversation', `${id}-conversation`)).title, id);

    await database.transaction([repo(domain).update(memberId, { updated_at: LATER })]);
    assert.equal((await read(domain, memberId)).updated_at, LATER);
    assert.equal((await read('ModelRequest', id)).updated_at, NOW);
  }
});

test('new related rows cannot bypass aggregate membership checks when their request is not changed', async () => {
  const id = 'changes-extra-members';
  await database.transaction([...parentSteps(id), ...preparedSteps(id)]);
  await assert.rejects(database.transaction([repo('Operation').insert({
    id: `${id}_extra_operation`, owner_kind: 'model_request', owner_id: id, operation_seq: 2n,
    tool_call_id: null, status: 'pending', created_at: NOW, updated_at: NOW
  })]), invariant(id, /must own exactly one Operation/));
  assert.equal(await read('Operation', `${id}_extra_operation`), null);

  await assert.rejects(database.transaction([repo('Attempt').insert({
    id: `${id}_extra_attempt`, operation_id: `${id}_operation`, attempt_seq: 2n, status: 'pending',
    completed_at: null, created_at: NOW, updated_at: NOW
  })]), invariant(id, /current Attempt must be the contiguous tail/));
  assert.equal(await read('Attempt', `${id}_extra_attempt`), null);
  assert.equal((await read('ModelRequest', id)).status, 'prepared');
});

test('non-model operations and attempts do not acquire a ModelRequest aggregate requirement', async () => {
  const id = 'changes-other-owner';
  await database.transaction([
    repo('Operation').insert({
      id: `${id}_operation`, owner_kind: 'tool_call', owner_id: `${id}_tool`, operation_seq: 1n,
      tool_call_id: null, status: 'pending', created_at: NOW, updated_at: NOW
    }),
    repo('Attempt').insert({
      id: `${id}_attempt`, operation_id: `${id}_operation`, attempt_seq: 1n, status: 'pending',
      completed_at: null, created_at: NOW, updated_at: NOW
    })
  ]);
  await database.transaction([repo('Operation').update(`${id}_operation`, { status: 'running', updated_at: LATER })]);
  await database.transaction([repo('Attempt').update(`${id}_attempt`, { status: 'running', updated_at: LATER })]);
  assert.equal((await read('Operation', `${id}_operation`)).status, 'running');
  assert.equal((await read('Attempt', `${id}_attempt`)).status, 'running');
  assert.equal(await read('ModelRequest', `${id}_tool`), null);
});

test('rolled-back savepoint rows do not enter the final touched-request set', async () => {
  const id = 'changes-rolled-back';
  await database.transaction(parentSteps(id));
  const commit = await database.transaction([
    savepoint('rolled_back_model_aggregate', [
      ...preparedSteps(id), repo('Conversation').insert(conversation(id))
    ], { kind: 'rollback-and-continue-on-unique', constraints: [{ domain: 'Conversation', columns: ['id'] }] }),
    repo('Conversation').update(`${id}-conversation`, { title: 'outer change committed', updated_at: LATER })
  ]);
  for (const [domain, rowId] of [['ModelRequest', id], ['Operation', `${id}_operation`], ['Attempt', `${id}_attempt`]]) {
    assert.equal(await read(domain, rowId), null);
    assert.equal(commit.changes.some(change => change.domain === domain && change.id === rowId), false);
  }
  assert.equal((await read('Conversation', `${id}-conversation`)).title, 'outer change committed');
});

test('reusing projected rows preserves typed request-data refusals for metadata and JSON errors', async () => {
  const id = 'changes-invalid-json';
  await database.transaction([...parentSteps(id), ...preparedSteps(id)]);
  const original = readSql(fixture.current, sql => sql.prepare(
    'SELECT stream_stats_json, usage_json FROM model_request WHERE id = ?'
  ).get(id));
  const restore = () => rawSql(fixture.current, sql => sql.prepare(
    'UPDATE model_request SET stream_stats_json = ?, usage_json = ? WHERE id = ?'
  ).run(original.stream_stats_json, original.usage_json, id));
  try {
    for (const [column, value, domain, memberId] of [
      ['stream_stats_json', '{}', 'ModelRequest', id],
      ['stream_stats_json', '{}', 'Operation', `${id}_operation`],
      ['usage_json', '{', 'Attempt', `${id}_attempt`]
    ]) {
      restore();
      rawSql(fixture.current, sql => sql.prepare(`UPDATE model_request SET ${column} = ? WHERE id = ?`).run(value, id));
      await assert.rejects(database.transaction([
        repo('Conversation').update(`${id}-conversation`, { title: 'must roll back' }),
        repo(domain).update(memberId, { updated_at: LATER })
      ]), invariant(id));
      assert.equal((await read('Conversation', `${id}-conversation`)).title, id);
      readSql(fixture.current, sql => assert.equal(sql.prepare(
        `SELECT updated_at FROM ${repo(domain).schema.table} WHERE id = ?`
      ).get(memberId).updated_at, NOW));
    }
  } finally { restore(); }
});

test('conversation deletion validates before cascading and does not recheck removed request rows', async () => {
  const id = 'changes-deleted';
  await database.transaction([...parentSteps(id, true), ...modelAggregate(`${id}-turn`, id, contentId)]);
  const commit = await database.transaction([repo('Conversation').delete(`${id}-conversation`)]);
  for (const [domain, rowId] of [
    ['ModelRequest', id], ['Operation', `${id}_operation`], ['Attempt', `${id}_attempt`], ['ModelStreamFence', `${id}_fence`]
  ]) assert.equal(await read(domain, rowId), null);
  assert.equal(commit.changes.find(change => change.domain === 'ModelRequest' && change.id === id)?.kind, 'remove');
});

test('maintenance keeps deferred checks across appends and expands touched terminal Turns at commit', async () => {
  await withRuntimeMaintenance(fixture.alpha.binding.paths, async () => {
    const maintenance = await kernel.RuntimeDatabase.open(fixture.alpha.authority, {
      maintenance: true, hostBootId: 'model-request-changes-maintenance'
    });
    try {
      const recipeId = (await openStore(fixture.alpha, maintenance).ingest(maintenance, 'Maintenance model aggregate', 'text/plain')).id;
      const missing = 'maintenance-missing-attempt', complete = 'maintenance-complete-request';
      await maintenance.transaction([...parentSteps(missing, true), ...parentSteps(complete, true)]);

      const incomplete = modelAggregate(`${missing}-turn`, missing, recipeId);
      await maintenance.maintenanceBegin();
      await maintenance.maintenanceAppend(incomplete.filter(step => step.domain === 'ModelRequest' || step.domain === 'Operation'));
      await assert.rejects(maintenance.maintenanceCommit(), invariant(missing, /must have between one and eleven Attempts/));
      assert.equal(await read('ModelRequest', missing, maintenance), null);
      assert.equal(await read('Operation', `${missing}_operation`, maintenance), null);

      const completed = modelAggregate(`${complete}-turn`, complete, recipeId);
      await maintenance.maintenanceBegin();
      await maintenance.maintenanceAppend(completed.filter(step => step.domain === 'ModelRequest' || step.domain === 'Operation'));
      await maintenance.maintenanceAppend(completed.filter(step => step.domain === 'Attempt' || step.domain === 'ModelStreamFence'));
      await maintenance.maintenanceCommit();
      assert.equal((await read('ModelRequest', complete, maintenance)).terminal_state, 'completed');

      rawSql(fixture.alpha, sql => sql.prepare("UPDATE operation SET status = 'running' WHERE id = ?").run(`${complete}_operation`));
      try {
        await maintenance.maintenanceBegin();
        await maintenance.maintenanceAppend([repo('Turn').update(`${complete}-turn`, { updated_at: LATER })]);
        await assert.rejects(maintenance.maintenanceCommit(), invariant(complete, /Completed ModelRequest .* aggregate is inconsistent/));
        assert.equal((await read('Turn', `${complete}-turn`, maintenance)).updated_at, NOW);
      } finally {
        rawSql(fixture.alpha, sql => sql.prepare("UPDATE operation SET status = 'completed' WHERE id = ?").run(`${complete}_operation`));
      }
    } finally { await maintenance.close(); }
  });
});
