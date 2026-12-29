import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createFixture,
  crossDevice,
  Database,
  kernel,
  kernelFile,
  openRuntime,
  planWithRuntime,
  relocate,
  RootAuthority,
  rootAuthority
} from './runtime-data-root-relocation-fixture.mjs';

const { PackedCasWorkerClient } = kernelFile('packedCasWorkerClient.js');
const { withRuntimeClaimAtPath, withRuntimeDataRootAdmission } = kernelFile('runtimeHostControl.js');
const { toSqliteFilePath } = kernelFile('sqliteFilePath.js');

test('cross-device data root relocation preserves read-only loose (>8 KiB) CAS, packed (<=8 KiB) CAS, and read-only config files on Windows', async (t) => {
  const fixture = await createFixture(t, { withAlpha: false });
  const largeText = `loose-cas-body-${'X'.repeat(24 * 1024)}`;
  const smallText = 'packed-cas-body-small';

  let largeObject;
  let smallObject;
  const source = await openRuntime(fixture.current);
  try {
    const cas = kernel.ContentAddressedStore.forDatabase(fixture.current.authority, source);
    largeObject = await cas.ingest(source, largeText, 'text/plain; charset=utf-8');
    smallObject = await cas.ingest(source, smallText, 'text/plain; charset=utf-8');
  } finally {
    await source.close();
  }

  // Mark both the loose CAS source object and a config file read-only to verify Windows copy+fsync handles inherited attributes.
  const looseSourcePath = path.join(
    fixture.current.binding.paths.casRootPath,
    'sha256',
    largeObject.sha256.slice(0, 2),
    largeObject.sha256
  );
  const configFile = path.join(fixture.root, 'settings', 'llm.json');
  await fs.chmod(looseSourcePath, 0o444);
  await fs.chmod(configFile, 0o444);
  t.after(async () => {
    await fs.chmod(looseSourcePath, 0o600).catch(() => undefined);
    await fs.chmod(configFile, 0o600).catch(() => undefined);
  });

  const targetRootPath = path.join(fixture.base, 'new-home');
  const plan = await planWithRuntime(fixture, targetRootPath);
  // Force copyIntoCas (EXDEV) so loose CAS copy + fsync runs on every platform, including Windows.
  const { result } = await relocate(fixture, plan, { linkFile: crossDevice });
  assert.equal(result.targetRootPath, targetRootPath);

  const migratedAuthority = new RootAuthority(() =>
    rootAuthority.resolveVscodeRuntimeDataRoot({ globalStoragePath: targetRootPath })
  );
  const migrated = await kernel.RuntimeDatabase.open(migratedAuthority, { hostBootId: 'migrated-verify' });
  try {
    const migratedCas = kernel.ContentAddressedStore.forDatabase(migratedAuthority, migrated);
    const largeMeta = await migrated.snapshot([kernel.DOMAIN_REPOSITORIES.domain('ContentObject').get(largeObject.id)]);
    const smallMeta = await migrated.snapshot([kernel.DOMAIN_REPOSITORIES.domain('ContentObject').get(smallObject.id)]);
    assert.equal((await migratedCas.read(largeMeta.snapshot[0])).toString('utf8'), largeText);
    assert.equal((await migratedCas.read(smallMeta.snapshot[0])).toString('utf8'), smallText);
    assert.equal(
      await fs.readFile(path.join(targetRootPath, 'settings', 'llm.json'), 'utf8'),
      '{"activeProviderConfigId":"source"}\n'
    );
  } finally {
    await migrated.close();
  }
});

test('PackedCasStore.snapshot flushes destination copy durably and preserves payload without EPERM on Windows', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-packed-snap-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const authority = new RootAuthority(() =>
    rootAuthority.resolveVscodeRuntimeDataRoot({ globalStoragePath: path.join(base, 'root') })
  );
  const binding = await kernel.initializeEmptyRuntimeRoot(authority);
  const database = await kernel.RuntimeDatabase.open(authority, { hostBootId: 'packed-snap' });
  const payload = 'packed snapshot payload';
  let object;
  try {
    const cas = kernel.ContentAddressedStore.forDatabase(authority, database);
    object = await cas.ingest(database, payload, 'text/plain; charset=utf-8');
  } finally {
    await database.close();
  }

  const store = await PackedCasWorkerClient.open(binding, { readOnly: true });
  const destination = path.join(base, 'snapshot.sqlite');
  try {
    const created = await store.snapshot(destination);
    assert.equal(created, true);
  } finally {
    await store.close();
  }

  const snapshotDb = new Database(toSqliteFilePath(destination), { readonly: true });
  try {
    const row = snapshotDb.prepare('SELECT body FROM cas_body WHERE digest = ?').get(Buffer.from(object.sha256, 'hex'));
    assert.ok(row && Buffer.isBuffer(row.body));
    assert.equal(row.body.toString('utf8'), payload);
  } finally {
    snapshotDb.close();
  }
});

test('claim parent directory setup handles Windows drive roots without bypassing permission errors', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-claim-root-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  if (process.platform === 'win32') {
    const driveRoot = path.parse(base).root;
    const driveRootTarget = path.join(driveRoot, `limcode-test-claim-${process.pid}-${Date.now()}`);
    const originalMkdir = fs.mkdir;
    let invokedDriveRootMkdir = false;
    t.mock.method(fs, 'mkdir', async (targetPath, options) => {
      const normalized = path.resolve(String(targetPath));
      if (normalized === path.resolve(driveRoot)) {
        invokedDriveRootMkdir = true;
        throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${normalized}'`), { code: 'EPERM' });
      }
      if (normalized.startsWith(driveRootTarget)) {
        // Redirect candidate creation into temp dir so the test never writes to the real drive root.
        const redirected = path.join(base, path.basename(normalized));
        return originalMkdir(redirected, options);
      }
      return originalMkdir(targetPath, options);
    });
    // Fail cleanly at candidate write after ensureClaimParentDirectory succeeds; the key assertion
    // is that mkdir was NOT called on the drive root itself.
    await assert.rejects(() => withRuntimeDataRootAdmission(driveRootTarget, async () => 'ran'));
    assert.equal(invokedDriveRootMkdir, false, 'ensureClaimParentDirectory must skip mkdir on Windows drive roots');
  }

  // Ordinary non-root parent failures must still propagate without executing the callback.
  const missingParentClaim = path.join(base, 'denied-parent', 'claim');
  const originalMkdir = fs.mkdir;
  t.mock.method(fs, 'mkdir', async (targetPath, options) => {
    if (path.resolve(String(targetPath)) === path.resolve(path.dirname(missingParentClaim))) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    return originalMkdir(targetPath, options);
  });
  let ran = false;
  await assert.rejects(
    () => withRuntimeClaimAtPath(missingParentClaim, base, async () => { ran = true; }),
    (error) => error?.code === 'EACCES'
  );
  assert.equal(ran, false);
});
