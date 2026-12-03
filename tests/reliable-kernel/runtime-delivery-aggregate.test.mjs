import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test, { before, after } from 'node:test';
import {
  createHistoryFixture, openRuntime, openStore, readSql, rawSql, kernel, kernelFile, repo, NOW
} from './fixtures/ci-storage-history.mjs';

const { withRuntimeMaintenance } = kernelFile('runtimeHostControl.js');
const { assertRuntimeDeliveryAggregate } = kernelFile('runtimeDeliveryAggregate.js');
const { savepoint } = kernelFile('repositories.js');
let fixture, database, contentId;
const conversationId = 'delivery-aggregate-conversation';
const targetTurnId = 'delivery-aggregate-target';
const otherTurnId = 'delivery-aggregate-other';

before(async () => {
  fixture = await createHistoryFixture();
  database = await openRuntime(fixture.current);
  contentId = (await openStore(fixture.current, database).ingest(database, 'Delivery input', 'text/plain')).id;
  await database.transaction([
    repo('Conversation').insert({ id: conversationId, title: 'Delivery aggregate', status: 'active', created_at: NOW, updated_at: NOW }),
    ...[targetTurnId, otherTurnId].map(id => repo('Turn').insert({
      id, conversation_id: conversationId, status: 'terminated', terminal_at: NOW, created_at: NOW, updated_at: NOW
    })),
    ...[targetTurnId, otherTurnId].map(turn_id => repo('TurnTermination').insert({
      id: `${turn_id}-termination`, turn_id, terminal_status: 'completed', reason: 'fixture', created_at: NOW
    }))
  ]);
});
after(async () => {
  await database?.close();
  if (fixture) await fs.rm(fixture.base, { recursive: true, force: true });
});

const inbox = id => repo('RuntimeInboxItem').insert({
  id: `${id}-inbox`, dedupe_key: `${id}-source`, source_kind: 'collaboration_message', source_id: `${id}-source`,
  state: 'routed', created_at: NOW, updated_at: NOW
});
const delivery = (id, patch = {}) => repo('RuntimeDelivery').insert({
  id, inbox_item_id: `${id}-inbox`, target_conversation_id: conversationId, target_turn_id: null,
  phase: 'next_turn', attempt_seq: 1n, retry_of_delivery_id: null, state: 'pending', failure_reason: null,
  created_at: NOW, updated_at: NOW, ...patch
});
const link = id => repo('RuntimeDeliveryInputLink').insert({
  id: `${id}-link`, delivery_id: id, pending_turn_input_id: `${id}-input`, handled_at: null, created_at: NOW, updated_at: NOW
});
const input = (id, patch = {}) => repo('PendingTurnInput').insert({
  id: `${id}-input`, turn_id: targetTurnId, position: 1n, input_kind: 'runtime_delivery', content_object_id: contentId,
  state: 'pending', created_at: NOW, updated_at: NOW, ...patch
});
const read = async (domain, id, source = database) => (await source.snapshot([repo(domain).get(id)])).snapshot[0];
const projectedDelivery = (commit, id) => commit.changes.find(change => change.domain === 'RuntimeDelivery' && change.id === id)?.record;

test('a writer without client subscribers rejects an invalid directly inserted delivery and rolls back its inbox', async () => {
  const id = 'insert-without-failure-reason';
  await assert.rejects(database.transaction([inbox(id), delivery(id, { state: 'failed' })]), /requires failure_reason/);
  assert.equal(await read('RuntimeDelivery', id), null);
  assert.equal(await read('RuntimeInboxItem', `${id}-inbox`), null);
});

test('link-only writes validate their final pending or notification delivery through change capture', async () => {
  for (const [id, patch, message] of [
    ['pending-with-link', {}, /Pending RuntimeDelivery .* cannot have a RuntimeDeliveryInputLink/],
    ['notification-with-link', { state: 'consumed', phase: 'notify_only' }, /Consumed notify_only RuntimeDelivery/]
  ]) {
    await database.transaction([inbox(id), delivery(id, patch)]);
    await assert.rejects(database.transaction([link(id)]), message);
    assert.equal(await read('RuntimeDeliveryInputLink', `${id}-link`), null);
    assert.equal((await read('RuntimeDelivery', id)).state, patch.state ?? 'pending');
  }
});

test('live consumption still requires an existing runtime input owned by the target Turn', async () => {
  for (const [id, inputPatch] of [
    ['missing-live-input', null],
    ['wrong-live-input-kind', { input_kind: 'user_message' }],
    ['wrong-live-input-turn', { turn_id: otherTurnId }]
  ]) {
    await database.transaction([inbox(id), delivery(id)]);
    await assert.rejects(database.transaction([
      ...(inputPatch === null ? [] : [input(id, inputPatch)]), link(id),
      repo('RuntimeDelivery').update(id, { state: 'consumed', target_turn_id: targetTurnId, updated_at: NOW })
    ]), /requires a PendingTurnInput owned by target_turn_id/);
    assert.equal((await read('RuntimeDelivery', id)).state, 'pending');
    assert.equal(await read('RuntimeDeliveryInputLink', `${id}-link`), null);
    assert.equal(await read('PendingTurnInput', `${id}-input`), null);
  }
  const id = 'valid-live-input';
  await database.transaction([inbox(id), delivery(id)]);
  const commit = await database.transaction([
    input(id), link(id), repo('RuntimeDelivery').update(id, { state: 'consumed', target_turn_id: targetTurnId, updated_at: NOW })
  ]);
  assert.equal(projectedDelivery(commit, id).parent_handling_state, 'unhandled');
  assert.equal(commit.changes.filter(change => change.domain === 'RuntimeDelivery' && change.id === id).length, 1);
  await assert.rejects(database.transaction([repo('RuntimeDelivery').update(id, { state: 'pending' })]), /cannot transition from consumed to pending/);
});

test('retained consumed deliveries accept a link after the delivery insert and survive deleted input references', async () => {
  const id = 'retained-delivery';
  const commit = await database.transaction([
    inbox(id), delivery(id, { state: 'consumed', target_turn_id: 'deleted-target-turn' }), link(id)
  ]);
  assert.equal(projectedDelivery(commit, id).parent_handling_state, 'unhandled');
  assert.equal(await read('PendingTurnInput', `${id}-input`), null);
  readSql(fixture.current, sql => assertRuntimeDeliveryAggregate(sql, id));
  const handled = await database.transaction([repo('RuntimeDeliveryInputLink').update(`${id}-link`, { handled_at: NOW, updated_at: NOW })]);
  assert.equal(projectedDelivery(handled, id).parent_handling_state, 'handled');
  await assert.rejects(database.transaction([
    repo('RuntimeDeliveryInputLink').update(`${id}-link`, { handled_at: NOW })
  ]), /may only transition once/);
});

test('maintenance checks complete delivery aggregates at commit across separate appends', async () => {
  await withRuntimeMaintenance(fixture.alpha.binding.paths, async () => {
    const maintenance = await kernel.RuntimeDatabase.open(fixture.alpha.authority, { maintenance: true, hostBootId: 'delivery-aggregate-maintenance' });
    try {
      const missing = 'maintenance-missing-link';
      await maintenance.maintenanceBegin();
      await maintenance.maintenanceAppend([inbox(missing), delivery(missing, { state: 'consumed', target_turn_id: 'deleted-target-turn' })]);
      await assert.rejects(maintenance.maintenanceCommit(), /requires target_turn_id and exactly one RuntimeDeliveryInputLink/);
      assert.equal(await read('RuntimeDelivery', missing, maintenance), null);
      assert.equal(await read('RuntimeInboxItem', `${missing}-inbox`, maintenance), null);

      const complete = 'maintenance-complete-link';
      await maintenance.maintenanceBegin();
      await maintenance.maintenanceAppend([inbox(complete), delivery(complete, { state: 'consumed', target_turn_id: 'deleted-target-turn' })]);
      await maintenance.maintenanceAppend([link(complete)]);
      await maintenance.maintenanceCommit();
      assert.equal((await read('RuntimeDelivery', complete, maintenance)).state, 'consumed');
      assert.equal((await read('RuntimeDeliveryInputLink', `${complete}-link`, maintenance)).handled_at, null);
    } finally { await maintenance.close(); }
  });
});

test('savepoint rollback removes link changes from the final delivery projection', async () => {
  const id = 'rolled-back-link';
  await database.transaction([inbox(id), delivery(id)]);
  const collision = inbox(id);
  collision.row.dedupe_key = `${id}-different-source`;
  const commit = await database.transaction([
    savepoint('delivery_link_rollback', [link(id), collision], {
      kind: 'rollback-and-continue-on-unique', constraints: [{ domain: 'RuntimeInboxItem', columns: ['id'] }]
    }),
    repo('RuntimeInboxItem').update(`${id}-inbox`, { state: 'routed', updated_at: NOW })
  ]);
  assert.equal(await read('RuntimeDeliveryInputLink', `${id}-link`), null);
  assert.equal(commit.changes.some(change => change.domain === 'RuntimeDelivery' && change.id === id), false);
});

test('startup preserves valid acknowledged wakes for pending and failed deliveries while normalizing a corrupt ACK', async () => {
  const wake = id => repo('RuntimeDeliveryWake').insert({
    id: `${id}-wake`, delivery_id: id, state: 'acknowledged', claim_owner_host_boot_id: null, claim_generation: 0n,
    claim_expires_at: null, attempt_count: 0n, failure_count: 0n, next_attempt_at: null, last_error: null,
    acknowledged_at: NOW, created_at: NOW, updated_at: NOW
  });
  const pending = 'acknowledged-pending', failed = 'acknowledged-failed', corrupt = 'corrupt-acknowledged';
  await database.transaction([
    inbox(pending), delivery(pending), wake(pending),
    inbox(failed), delivery(failed, { state: 'failed', failure_reason: 'target-gone' }), wake(failed),
    inbox(corrupt), delivery(corrupt), wake(corrupt)
  ]);
  const settled = await Promise.all([pending, failed].map(id => read('RuntimeDeliveryWake', `${id}-wake`)));
  await database.close();
  rawSql(fixture.current, sql => sql.prepare(
    'UPDATE runtime_delivery_wake SET acknowledged_at = NULL, claim_owner_host_boot_id = ? WHERE id = ?'
  ).run('stale-owner', `${corrupt}-wake`));
  database = await openRuntime(fixture.current);
  assert.deepEqual(await Promise.all([pending, failed].map(id => read('RuntimeDeliveryWake', `${id}-wake`))), settled);
  assert.equal((await read('RuntimeDelivery', pending)).state, 'pending');
  assert.equal((await read('RuntimeDelivery', failed)).state, 'failed');
  const repaired = await read('RuntimeDeliveryWake', `${corrupt}-wake`);
  assert.equal(repaired.state, 'acknowledged');
  assert.equal(repaired.acknowledged_at, NOW);
  assert.equal(repaired.claim_owner_host_boot_id, null);
  assert.equal(repaired.claim_expires_at, null);
});
