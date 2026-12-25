'use strict';

// Zero-production-edit instrumentation preload for benchmark-backend-io.mjs.
// Loaded via `node --require`, automatically inherited by databaseWorker.js and packedCasWorker.js.

const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isMainThread, threadId, BroadcastChannel } = require('node:worker_threads');

const compiledRoot = path.resolve(process.env.LIMCODE_COMPILED_ROOT || 'dist/extension');
const runtimeDir = path.join(compiledRoot, 'backend/reliableKernel');
const storageDir = path.join(compiledRoot, 'backend/capabilities/vscodeStorage');
const CHANNEL_NAME = process.env.LIMCODE_BENCH_CHANNEL || 'limcode-bench-io-v1';

// Track loaded modules per thread (e.g., detect readFile/pdf-lib loaded inside databaseWorker)
const threadLoadedMeta = {
  jsModuleLoads: 0,
  readFileToolLoaded: false,
  pdfLibLoaded: false,
  pdfLibPath: null
};
const seenHandleScanFacts = new WeakSet();
// Set true when unbundled module files are hooked directly; when esbuild bundles workers
// into a single file, fallback SQL/FS derivation populates identical CAS metrics without double-counting.
let packedCasStoreHooked = false;
let syncLooseCasHooked = false;
const LOOSE_CAS_OBJECT_PATH_RE = /[\\/]cas[\\/]sha256[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}$/i;

// Save unhooked fs primitives if ever needed internally.
const rawFs = {
  statSync: fs.statSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs)
};

let threadRole = isMainThread ? 'main' : 'worker';
let activeWindowId = process.env.LIMCODE_BENCH_ACTIVE_WINDOW || null;
let runtimeRootHint = process.env.LIMCODE_BENCH_RUNTIME_ROOT || '';
let workspaceRootHint = process.env.LIMCODE_BENCH_WORKSPACE_ROOT || '';

function createEmptyBucket() {
  return {
    threadId,
    role: threadRole,
    sqlite: new Map(), // normalizedKey -> { sql, sampleSql, dbPath, method, reader, execCount, rowsReturned, rowsMutated, execMs }
    ipc: {
      dbWorker: new Map(), // rawKind -> { count, errors, totalMs }
      dbWorkerDomains: new Map(), // `${kind}:${domain}` -> { count, sampleCaller }
      packedCasWorker: new Map() // kind -> { count, errors, totalMs, bytes }
    },
    cas: {
      logicalReadCalls: 0,
      logicalReadObjects: 0,
      logicalReadBytes: 0,
      logicalPrepareCalls: 0,
      logicalPrepareObjects: 0,
      physicalLooseReads: 0,
      physicalLooseReadBytes: 0,
      physicalLooseRangeReads: 0,
      physicalLooseRangeBytes: 0,
      physicalLooseWrites: 0,
      physicalLooseWriteBytes: 0,
      physicalLooseInspects: 0,
      physicalPackedReads: 0,
      physicalPackedReadHits: 0,
      physicalPackedReadBytes: 0,
      physicalPackedWrites: 0,
      physicalPackedWriteEntries: 0,
      physicalPackedWriteBytes: 0,
      physicalPackedInspects: 0,
      verifyCalls: 0,
      verifyBytes: 0
    },
    sha256: {
      calls: 0,
      bytes: 0
    },
    handleScan: {
      calls: 0,
      hits: 0,
      misses: 0,
      totalMs: 0
    },
    contextTransfer: {
      calls: 0,
      segments: 0,
      packedBytes: 0,
      logicalBytes: 0,
      totalMs: 0
    },
    config: {
      lockAcquisitions: 0,
      lockWaitMs: 0,
      maxLockWaitMs: 0,
      lockHoldMs: 0,
      lockWaitSamples: [],
      storeReads: 0,
      storeWrites: 0,
      jsonReads: 0,
      indexWriteCount: 0,
      indexWriteBytes: 0,
      recordWriteCount: 0,
      recordWriteBytes: 0
    },
    fsOps: new Map() // `${op}|${category}` -> { op, category, count, bytes, totalMs }
  };
}

let currentBucket = createEmptyBucket();

function resetBucket() {
  currentBucket = createEmptyBucket();
}

function serializeBucket(bucket) {
  return {
    threadId: bucket.threadId,
    role: threadRole,
    threadMeta: { ...threadLoadedMeta },
    sqlite: Array.from(bucket.sqlite.values()),
    ipc: {
      dbWorker: Object.fromEntries(bucket.ipc.dbWorker.entries()),
      dbWorkerDomains: Object.fromEntries(bucket.ipc.dbWorkerDomains.entries()),
      packedCasWorker: Object.fromEntries(bucket.ipc.packedCasWorker.entries())
    },
    cas: { ...bucket.cas },
    sha256: { ...bucket.sha256 },
    handleScan: { ...bucket.handleScan },
    contextTransfer: { ...bucket.contextTransfer },
    config: {
      ...bucket.config,
      lockWaitSamples: bucket.config.lockWaitSamples.slice(0, 2000)
    },
    fsOps: Array.from(bucket.fsOps.values())
  };
}

function normalizeSql(sql) {
  const collapsed = String(sql).replace(/\s+/g, ' ').trim();
  // Group variable-length IN (?, ?, ...) or IN (@p0, @p1, ...) placeholder lists together.
  return collapsed
    .replace(/\bIN\s*\(\s*\?(?:\s*,\s*\?){1,}\s*\)/gi, 'IN (?...)')
    .replace(/\bIN\s*\(\s*@[a-zA-Z0-9_]+(?:\s*,\s*@[a-zA-Z0-9_]+){1,}\s*\)/gi, 'IN (@...)');
}

function recordSqlite(dbPath, method, reader, rawSql, rowsReturned, rowsMutated, execMs) {
  if (!activeWindowId) return;
  const norm = normalizeSql(rawSql);
  const key = `${dbPath}|${method}|${norm}`;
  let entry = currentBucket.sqlite.get(key);
  if (!entry) {
    entry = {
      dbPath,
      method,
      reader: Boolean(reader),
      sql: norm,
      sampleSql: String(rawSql).replace(/\s+/g, ' ').trim(),
      execCount: 0,
      rowsReturned: 0,
      rowsMutated: 0,
      execMs: 0
    };
    currentBucket.sqlite.set(key, entry);
  }
  entry.execCount += 1;
  entry.rowsReturned += rowsReturned;
  entry.rowsMutated += rowsMutated;
  entry.execMs += execMs;
}

function recordIpc(target, kind, ms, ok, bytes = 0) {
  if (!activeWindowId) return;
  const map = currentBucket.ipc[target];
  let entry = map.get(kind);
  if (!entry) {
    entry = target === 'packedCasWorker'
      ? { count: 0, errors: 0, totalMs: 0, bytes: 0 }
      : { count: 0, errors: 0, totalMs: 0 };
    map.set(kind, entry);
  }
  entry.count += 1;
  if (!ok) entry.errors += 1;
  entry.totalMs += ms;
  if (target === 'packedCasWorker') entry.bytes += bytes;
}

function categorizePath(targetPath) {
  if (targetPath === null || targetPath === undefined) return 'other';
  const str = typeof targetPath === 'string'
    ? targetPath
    : Buffer.isBuffer(targetPath)
      ? targetPath.toString('utf8')
      : targetPath instanceof URL
        ? targetPath.pathname
        : String(targetPath);
  const norm = str.replace(/\\/g, '/');
  if (norm.includes('/node_modules/') || norm.includes('/dist/extension/')) return 'module-load';
  if (norm.includes('limcode.cas-small.sqlite')) return 'cas-packed';
  if (norm.includes('limcode.sqlite')) return 'sqlite';
  if (norm.includes('/cas/sha256/') || norm.includes('/cas/tmp/') || norm.endsWith('/cas/sha256') || norm.endsWith('/cas/tmp') || norm.endsWith('/cas')) return 'cas-loose';
  if (norm.includes('host-liveness') || norm.includes('.client-membership')) return 'liveness';
  if (norm.includes('conversation-owners')) return 'owners';
  if (norm.includes('root-binding') || norm.includes('maintenance')) return 'root-binding';
  if (norm.includes('process-spool') || norm.includes('/processes/')) return 'process-spool';
  if (norm.includes('/settings') || norm.includes('/rules') || norm.includes('/skills') || norm.includes('config')
    || norm.includes('model-profile') || norm.includes('work-environment') || norm.includes('llm-provider')
    || norm.includes('llm-compression') || norm.includes('mcp-server') || norm.includes('.lock')) return 'config';
  if (workspaceRootHint && norm.startsWith(workspaceRootHint.replace(/\\/g, '/'))) return 'workspace';
  if (runtimeRootHint && norm.startsWith(runtimeRootHint.replace(/\\/g, '/'))) return 'runtime-other';
  return 'other';
}

function recordFsOp(op, targetPath, ms, bytes = 0) {
  if (!activeWindowId) return;
  const category = categorizePath(targetPath);
  const key = `${op}|${category}`;
  let entry = currentBucket.fsOps.get(key);
  if (!entry) {
    entry = { op, category, count: 0, bytes: 0, totalMs: 0 };
    currentBucket.fsOps.set(key, entry);
  }
  entry.count += 1;
  entry.bytes += bytes;
  entry.totalMs += ms;
}

function byteSizeOf(data) {
  if (data === null || data === undefined) return 0;
  if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
  return 0;
}

// ---------------------------------------------------------------------------
// 1. Patch better-sqlite3 Statement prototype across main & worker threads
// ---------------------------------------------------------------------------
try {
  const workerReq = Module.createRequire(path.join(runtimeDir, 'databaseWorker.js'));
  const Database = workerReq('better-sqlite3');
  const probe = new Database(':memory:');
  const StatementProto = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  const DatabaseProto = Database.prototype;

  let inImmediatePackedWriteTx = 0;

  if (typeof DatabaseProto?.transaction === 'function') {
    const origTransaction = DatabaseProto.transaction;
    DatabaseProto.transaction = function patchedTransaction(fn) {
      const tx = origTransaction.call(this, fn);
      const dbName = String(this?.name || '');
      if (!dbName.includes('cas-small.sqlite')) return tx;
      const wrapped = function patchedPackedTx(...args) {
        return tx.apply(this, args);
      };
      if (typeof tx.deferred === 'function') wrapped.deferred = tx.deferred.bind(tx);
      if (typeof tx.exclusive === 'function') wrapped.exclusive = tx.exclusive.bind(tx);
      if (typeof tx.immediate === 'function') {
        const origImmediate = tx.immediate.bind(tx);
        wrapped.immediate = function patchedPackedImmediate(...args) {
          if (activeWindowId && !packedCasStoreHooked) {
            currentBucket.cas.physicalPackedWrites += 1;
          }
          inImmediatePackedWriteTx += 1;
          try {
            return origImmediate(...args);
          } finally {
            inImmediatePackedWriteTx -= 1;
          }
        };
      }
      return wrapped;
    };
  }

  const origGet = StatementProto.get;
  StatementProto.get = function patchedGet(...args) {
    if (!activeWindowId) return origGet.apply(this, args);
    const t0 = performance.now();
    const res = origGet.apply(this, args);
    const dbName = this.database?.name || ':memory:';
    recordSqlite(dbName, 'get', this.reader, this.source, res === undefined ? 0 : 1, 0, performance.now() - t0);
    if (!packedCasStoreHooked && dbName.includes('cas-small.sqlite')) {
      const src = this.source || '';
      if (src.includes('FROM cas_body WHERE digest = ?')) {
        if (src.includes('AS body_type')) {
          currentBucket.cas.physicalPackedInspects += 1;
        } else if (inImmediatePackedWriteTx === 0 && src.includes('AS body ')) {
          currentBucket.cas.physicalPackedReads += 1;
          if (res && Buffer.isBuffer(res.body)) {
            currentBucket.cas.physicalPackedReadHits += 1;
            currentBucket.cas.physicalPackedReadBytes += res.body.byteLength;
            if (!syncLooseCasHooked) {
              currentBucket.cas.verifyCalls += 1;
              currentBucket.cas.verifyBytes += res.body.byteLength;
            }
          }
        }
      }
    }
    return res;
  };

  const origAll = StatementProto.all;
  StatementProto.all = function patchedAll(...args) {
    if (!activeWindowId) return origAll.apply(this, args);
    const t0 = performance.now();
    const res = origAll.apply(this, args);
    recordSqlite(this.database?.name || ':memory:', 'all', this.reader, this.source, Array.isArray(res) ? res.length : 0, 0, performance.now() - t0);
    return res;
  };

  const origRun = StatementProto.run;
  StatementProto.run = function patchedRun(...args) {
    if (!activeWindowId) return origRun.apply(this, args);
    const t0 = performance.now();
    const res = origRun.apply(this, args);
    const dbName = this.database?.name || ':memory:';
    recordSqlite(dbName, 'run', this.reader, this.source, 0, Number(res?.changes ?? 0), performance.now() - t0);
    if (!packedCasStoreHooked && dbName.includes('cas-small.sqlite') && (this.source || '').includes('INSERT INTO cas_body')) {
      currentBucket.cas.physicalPackedWriteEntries += 1;
      currentBucket.cas.physicalPackedWriteBytes += byteSizeOf(args[1]);
    }
    return res;
  };

  const origIterate = StatementProto.iterate;
  StatementProto.iterate = function patchedIterate(...args) {
    if (!activeWindowId) return origIterate.apply(this, args);
    const t0 = performance.now();
    const iter = origIterate.apply(this, args);
    const dbName = this.database?.name || ':memory:';
    const reader = this.reader;
    const source = this.source;
    let rows = 0;
    let recorded = false;
    const finish = () => {
      if (recorded) return;
      recorded = true;
      recordSqlite(dbName, 'iterate', reader, source, rows, 0, performance.now() - t0);
    };
    return {
      [Symbol.iterator]() { return this; },
      next() {
        try {
          const step = iter.next();
          if (step.done) finish();
          else rows += 1;
          return step;
        } catch (err) {
          finish();
          throw err;
        }
      },
      return(value) {
        finish();
        return typeof iter.return === 'function' ? iter.return(value) : { done: true, value };
      },
      throw(err) {
        finish();
        if (typeof iter.throw === 'function') return iter.throw(err);
        throw err;
      }
    };
  };

  probe.close();
} catch (error) {
  // Let benchmark surface if better-sqlite3 could not be hooked.
  process.stderr.write(`[backend-io-preload] better-sqlite3 hook warning: ${error.message}\n`);
}

// ---------------------------------------------------------------------------
// 2. Patch crypto.createHash('sha256') to count SHA-256 hashes & bytes
// ---------------------------------------------------------------------------
const origCreateHash = crypto.createHash;
crypto.createHash = function patchedCreateHash(algorithm, options) {
  const hash = origCreateHash.call(this, algorithm, options);
  if (typeof algorithm === 'string' && algorithm.toLowerCase() === 'sha256') {
    let counted = false;
    const origUpdate = hash.update.bind(hash);
    hash.update = function patchedUpdate(data, inputEncoding) {
      if (activeWindowId) {
        if (!counted) {
          counted = true;
          currentBucket.sha256.calls += 1;
        }
        currentBucket.sha256.bytes += byteSizeOf(data);
      }
      return origUpdate(data, inputEncoding);
    };
  }
  return hash;
};

// ---------------------------------------------------------------------------
// 3. Patch node:fs & node:fs/promises for all-thread FS op counting
// ---------------------------------------------------------------------------
function wrapSyncFs(name, pathArgIndex, dataArgIndex, returnsBytes) {
  const orig = fs[name];
  if (typeof orig !== 'function') return;
  fs[name] = function patchedFsSync(...args) {
    if (!activeWindowId) return orig.apply(this, args);
    const t0 = performance.now();
    const res = orig.apply(this, args);
    let bytes = 0;
    if (dataArgIndex !== null) bytes = byteSizeOf(args[dataArgIndex]);
    else if (returnsBytes) bytes = byteSizeOf(res);
    const targetPath = pathArgIndex !== null ? args[pathArgIndex] : null;
    recordFsOp(name, targetPath, performance.now() - t0, bytes);
    if (!isMainThread && !syncLooseCasHooked && typeof targetPath === 'string' && LOOSE_CAS_OBJECT_PATH_RE.test(targetPath)) {
      if (name === 'readFileSync') {
        currentBucket.cas.physicalLooseReads += 1;
        currentBucket.cas.physicalLooseReadBytes += bytes;
        currentBucket.cas.verifyCalls += 1;
        currentBucket.cas.verifyBytes += bytes;
      } else if (name === 'statSync') {
        currentBucket.cas.physicalLooseInspects += 1;
      }
    }
    return res;
  };
}

wrapSyncFs('statSync', 0, null, false);
wrapSyncFs('lstatSync', 0, null, false);
wrapSyncFs('readFileSync', 0, null, true);
wrapSyncFs('writeFileSync', 0, 1, false);
wrapSyncFs('readdirSync', 0, null, false);
wrapSyncFs('openSync', 0, null, false);
wrapSyncFs('fsyncSync', null, null, false);
wrapSyncFs('renameSync', 1, null, false);
wrapSyncFs('mkdirSync', 0, null, false);
wrapSyncFs('unlinkSync', 0, null, false);
wrapSyncFs('rmSync', 0, null, false);
wrapSyncFs('realpathSync', 0, null, false);
wrapSyncFs('linkSync', 1, null, false);

function wrapAsyncFs(name, pathArgIndex, dataArgIndex, returnsBytes) {
  const orig = fsPromises[name];
  if (typeof orig !== 'function') return;
  const wrapped = function patchedFsAsync(...args) {
    if (!activeWindowId) return orig.apply(this, args);
    const targetPath = pathArgIndex !== null ? args[pathArgIndex] : null;
    const t0 = performance.now();
    const promise = orig.apply(this, args);
    return promise.then(
      (res) => {
        let bytes = 0;
        if (dataArgIndex !== null) bytes = byteSizeOf(args[dataArgIndex]);
        else if (returnsBytes) bytes = byteSizeOf(res);
        recordFsOp(name, targetPath, performance.now() - t0, bytes);
        if (name === 'open' && res && typeof res === 'object') {
          wrapFileHandle(res, targetPath);
        }
        return res;
      },
      (err) => {
        recordFsOp(name, targetPath, performance.now() - t0, 0);
        throw err;
      }
    );
  };
  fsPromises[name] = wrapped;
  fs.promises[name] = wrapped;
}

function wrapFileHandle(handle, targetPath) {
  if (typeof handle.sync === 'function') {
    const origSync = handle.sync.bind(handle);
    handle.sync = () => {
      if (!activeWindowId) return origSync();
      const t0 = performance.now();
      return origSync().finally(() => recordFsOp('fh.sync', targetPath, performance.now() - t0, 0));
    };
  }
  if (typeof handle.writeFile === 'function') {
    const origWriteFile = handle.writeFile.bind(handle);
    handle.writeFile = (data, options) => {
      if (!activeWindowId) return origWriteFile(data, options);
      const t0 = performance.now();
      const bytes = byteSizeOf(data);
      return origWriteFile(data, options).finally(() => recordFsOp('fh.writeFile', targetPath, performance.now() - t0, bytes));
    };
  }
  if (typeof handle.read === 'function') {
    const origRead = handle.read.bind(handle);
    handle.read = (...args) => {
      if (!activeWindowId) return origRead(...args);
      const t0 = performance.now();
      return origRead(...args).then((r) => {
        recordFsOp('fh.read', targetPath, performance.now() - t0, Number(r?.bytesRead ?? 0));
        return r;
      });
    };
  }
  if (typeof handle.stat === 'function') {
    const origStat = handle.stat.bind(handle);
    handle.stat = (...args) => {
      if (!activeWindowId) return origStat(...args);
      const t0 = performance.now();
      return origStat(...args).finally(() => recordFsOp('fh.stat', targetPath, performance.now() - t0, 0));
    };
  }
}

wrapAsyncFs('stat', 0, null, false);
wrapAsyncFs('lstat', 0, null, false);
wrapAsyncFs('readFile', 0, null, true);
wrapAsyncFs('writeFile', 0, 1, false);
wrapAsyncFs('readdir', 0, null, false);
wrapAsyncFs('open', 0, null, false);
wrapAsyncFs('rename', 1, null, false);
wrapAsyncFs('mkdir', 0, null, false);
wrapAsyncFs('unlink', 0, null, false);
wrapAsyncFs('rm', 0, null, false);
wrapAsyncFs('realpath', 0, null, false);
wrapAsyncFs('link', 1, null, false);
wrapAsyncFs('copyFile', 1, null, false);
wrapAsyncFs('chmod', 0, null, false);

// ---------------------------------------------------------------------------
// 4. Hook compiled reliableKernel modules on load for exact IPC & CAS metrics
// ---------------------------------------------------------------------------
const originalJs = Module._extensions['.js'];
Module._extensions['.js'] = function patchedJsExtension(mod, filename) {
  threadLoadedMeta.jsModuleLoads += 1;
  if (!threadLoadedMeta.readFileToolLoaded && /[\\/]tools[\\/]definitions[\\/]readFile[\\/]index\.js$/.test(filename)) {
    threadLoadedMeta.readFileToolLoaded = true;
  }
  if (!threadLoadedMeta.pdfLibLoaded && /[\\/]pdf-lib[\\/]/.test(filename)) {
    threadLoadedMeta.pdfLibLoaded = true;
    threadLoadedMeta.pdfLibPath = filename;
  }
  if (!isMainThread) {
    const base = path.basename(filename);
    if (base === 'databaseWorker.js') threadRole = 'db-worker';
    else if (base === 'packedCasWorker.js') threadRole = 'packed-cas-worker';
    else if (base === 'runtimeBackupWorker.js') threadRole = 'backup-worker';
  }
  originalJs(mod, filename);
  if (filename.startsWith(storageDir)) {
    const base = path.basename(filename);
    if (base === 'recordStore.js') {
      if (typeof mod.exports?.withRecordStoreTransaction === 'function') {
        const origTx = mod.exports.withRecordStoreTransaction;
        mod.exports.withRecordStoreTransaction = function patchedWithRecordStoreTransaction(lockUri, action) {
          if (!activeWindowId) return origTx.call(this, lockUri, action);
          const requestedAt = performance.now();
          let acquiredAt = requestedAt;
          return origTx.call(this, lockUri, async () => {
            acquiredAt = performance.now();
            const waitMs = acquiredAt - requestedAt;
            if (activeWindowId) {
              currentBucket.config.lockAcquisitions += 1;
              currentBucket.config.lockWaitMs += waitMs;
              if (waitMs > currentBucket.config.maxLockWaitMs) currentBucket.config.maxLockWaitMs = waitMs;
              if (currentBucket.config.lockWaitSamples.length < 2000) currentBucket.config.lockWaitSamples.push(waitMs);
            }
            try {
              return await action();
            } finally {
              if (activeWindowId) {
                currentBucket.config.lockHoldMs += performance.now() - acquiredAt;
              }
            }
          });
        };
      }
      for (const readMethod of ['loadRecordStore', 'loadRecordStoreSnapshot', 'loadRecordStoreByIds', 'loadRecordStoreMatchingIndexIds']) {
        if (typeof mod.exports?.[readMethod] !== 'function') continue;
        const orig = mod.exports[readMethod];
        mod.exports[readMethod] = function patchedStoreRead(...args) {
          if (activeWindowId) currentBucket.config.storeReads += 1;
          return orig.apply(this, args);
        };
      }
      for (const writeMethod of ['commitRecordStoreSnapshot', 'upsertRecord', 'saveRecordStore', 'removeRecordStoreRecord']) {
        if (typeof mod.exports?.[writeMethod] !== 'function') continue;
        const orig = mod.exports[writeMethod];
        mod.exports[writeMethod] = function patchedStoreWrite(...args) {
          if (activeWindowId) currentBucket.config.storeWrites += 1;
          return orig.apply(this, args);
        };
      }
    } else if (base === 'json.js') {
      if (typeof mod.exports?.writeJson === 'function') {
        const origWriteJson = mod.exports.writeJson;
        mod.exports.writeJson = function patchedWriteJson(uri, data, ...rest) {
          if (activeWindowId) {
            const fsPath = String(uri?.fsPath || uri?.path || uri || '');
            let bytes = 0;
            try { bytes = Buffer.byteLength(`${JSON.stringify(data, null, 2)}\n`, 'utf8'); } catch { bytes = 0; }
            if (path.basename(fsPath) === 'index.json') {
              currentBucket.config.indexWriteCount += 1;
              currentBucket.config.indexWriteBytes += bytes;
            } else {
              currentBucket.config.recordWriteCount += 1;
              currentBucket.config.recordWriteBytes += bytes;
            }
          }
          return origWriteJson.call(this, uri, data, ...rest);
        };
      }
      for (const readMethod of ['readJson', 'readJsonStrict']) {
        if (typeof mod.exports?.[readMethod] !== 'function') continue;
        const orig = mod.exports[readMethod];
        mod.exports[readMethod] = function patchedReadJson(...args) {
          if (activeWindowId) currentBucket.config.jsonReads += 1;
          return orig.apply(this, args);
        };
      }
    }
    return;
  }
  if (!filename.startsWith(runtimeDir)) return;
  const base = path.basename(filename);

  if (base === 'modelHandleCatalog.js') {
    if (typeof mod.exports?.scanContextSegmentModelHandles === 'function') {
      const origScan = mod.exports.scanContextSegmentModelHandles;
      mod.exports.scanContextSegmentModelHandles = function patchedScanContextSegmentModelHandles(scope, segmentId, contentObjectId, content) {
        const t0 = activeWindowId ? performance.now() : 0;
        const result = origScan.call(this, scope, segmentId, contentObjectId, content);
        const wasHit = result !== null && typeof result === 'object' && seenHandleScanFacts.has(result);
        if (!wasHit && result !== null && typeof result === 'object') {
          seenHandleScanFacts.add(result);
        }
        if (activeWindowId) {
          currentBucket.handleScan.calls += 1;
          if (wasHit) currentBucket.handleScan.hits += 1;
          else currentBucket.handleScan.misses += 1;
          currentBucket.handleScan.totalMs += performance.now() - t0;
        }
        return result;
      };
    }
    if (typeof mod.exports?.scanContextSegmentModelHandlesBatch === 'function') {
      const origBatch = mod.exports.scanContextSegmentModelHandlesBatch;
      mod.exports.scanContextSegmentModelHandlesBatch = function patchedScanContextSegmentModelHandlesBatch(scope, items) {
        const t0 = activeWindowId ? performance.now() : 0;
        const results = origBatch.call(this, scope, items);
        const elapsed = activeWindowId ? performance.now() - t0 : 0;
        if (Array.isArray(results)) {
          let hits = 0;
          let misses = 0;
          for (const result of results) {
            const wasHit = result !== null && typeof result === 'object' && seenHandleScanFacts.has(result);
            if (!wasHit && result !== null && typeof result === 'object') {
              seenHandleScanFacts.add(result);
            }
            if (wasHit) hits += 1;
            else misses += 1;
          }
          if (activeWindowId) {
            currentBucket.handleScan.calls += results.length;
            currentBucket.handleScan.hits += hits;
            currentBucket.handleScan.misses += misses;
            currentBucket.handleScan.totalMs += elapsed;
          }
        }
        return results;
      };
    }
    return;
  }

  if (base === 'runtimeDatabase.js' && mod.exports?.RuntimeDatabase?.prototype) {
    const proto = mod.exports.RuntimeDatabase.prototype;
    if (typeof proto.materializeContextContent === 'function') {
      const origMatContent = proto.materializeContextContent;
      proto.materializeContextContent = function patchedMaterializeContextContent(...args) {
        if (!activeWindowId) return origMatContent.apply(this, args);
        const t0 = performance.now();
        return origMatContent.apply(this, args).then((res) => {
          if (activeWindowId) {
            const elapsed = performance.now() - t0;
            const records = res?.snapshot?.records || [];
            const seenBuffers = new Set();
            let packedBytes = 0;
            let logicalBytes = 0;
            for (const rec of records) {
              const content = rec?.content;
              if (content && ArrayBuffer.isView(content)) {
                logicalBytes += content.byteLength;
                if (content.buffer && !seenBuffers.has(content.buffer)) {
                  seenBuffers.add(content.buffer);
                  packedBytes += content.buffer.byteLength;
                }
              }
            }
            currentBucket.contextTransfer.calls += 1;
            currentBucket.contextTransfer.segments += records.length;
            currentBucket.contextTransfer.packedBytes += packedBytes;
            currentBucket.contextTransfer.logicalBytes += logicalBytes;
            currentBucket.contextTransfer.totalMs += elapsed;
          }
          return res;
        });
      };
    }
    if (typeof proto.sendRequest === 'function') {
      const origSend = proto.sendRequest;
      const captureCaller = () => {
        const stack = (new Error().stack || '').split('\n');
        for (let i = 2; i < stack.length; i++) {
          const line = stack[i].trim();
          if (line.includes('runtimeDatabase.js') || line.includes('repositoryPagination.js') || line.includes('backend-io-preload')) continue;
          const m = line.match(/at\s+(?:(.+?)\s+\()?.*?([^/\\]+:\d+:\d+)\)?$/);
          if (m) return m[1] ? `${m[1]} (${m[2]})` : m[2];
        }
        return '';
      };
      const recordDomain = (key, withCaller) => {
        let entry = currentBucket.ipc.dbWorkerDomains.get(key);
        if (!entry) {
          entry = { count: 0, sampleCaller: withCaller ? captureCaller() : '' };
          currentBucket.ipc.dbWorkerDomains.set(key, entry);
        }
        entry.count += 1;
      };
      proto.sendRequest = function patchedSendRequest(request) {
        if (!activeWindowId) return origSend.call(this, request);
        const kind = request?.kind || 'unknown';
        if (kind === 'snapshotAll' && request?.read?.domain) {
          recordDomain(`snapshotAll:${request.read.domain}`, true);
        } else if (kind === 'snapshot' && Array.isArray(request?.reads)) {
          for (const rd of request.reads) {
            if (rd?.domain) recordDomain(`snapshot:${rd.domain}:${rd.kind || 'read'}`, false);
          }
        }
        const t0 = performance.now();
        return origSend.call(this, request).then(
          (res) => { recordIpc('dbWorker', kind, performance.now() - t0, true); return res; },
          (err) => { recordIpc('dbWorker', kind, performance.now() - t0, false); throw err; }
        );
      };
    }
  } else if (base === 'packedCasWorkerClient.js' && mod.exports?.PackedCasWorkerClient?.prototype) {
    const proto = mod.exports.PackedCasWorkerClient.prototype;
    if (typeof proto.request === 'function') {
      const origReq = proto.request;
      proto.request = function patchedPackedRequest(operation, closing) {
        if (!activeWindowId) return origReq.call(this, operation, closing);
        const kind = operation?.kind || 'unknown';
        const bytes = kind === 'publishBatch' && Array.isArray(operation.entries)
          ? operation.entries.reduce((s, e) => s + (e?.bytes?.byteLength || 0), 0)
          : 0;
        const t0 = performance.now();
        return origReq.call(this, operation, closing).then(
          (res) => { recordIpc('packedCasWorker', kind, performance.now() - t0, true, bytes); return res; },
          (err) => { recordIpc('packedCasWorker', kind, performance.now() - t0, false, bytes); throw err; }
        );
      };
    }
  } else if (base === 'contentAddressedStore.js' && mod.exports?.ContentAddressedStore?.prototype) {
    const proto = mod.exports.ContentAddressedStore.prototype;
    for (const method of ['read', 'readChunk', 'readMany', 'readOptionalMany']) {
      if (typeof proto[method] !== 'function') continue;
      const orig = proto[method];
      proto[method] = function patchedCasRead(...args) {
        if (!activeWindowId) return orig.apply(this, args);
        currentBucket.cas.logicalReadCalls += 1;
        const objCount = (method === 'readMany' || method === 'readOptionalMany')
          ? (Array.isArray(args[0]) ? args[0].length : 0)
          : 1;
        currentBucket.cas.logicalReadObjects += objCount;
        return orig.apply(this, args).then((res) => {
          if (activeWindowId) {
            if (method === 'read' && Buffer.isBuffer(res)) currentBucket.cas.logicalReadBytes += res.byteLength;
            else if (method === 'readChunk' && res?.chunk) currentBucket.cas.logicalReadBytes += res.chunk.byteLength;
            else if (Array.isArray(res)) {
              for (const buf of res) if (Buffer.isBuffer(buf)) currentBucket.cas.logicalReadBytes += buf.byteLength;
            }
          }
          return res;
        });
      };
    }
    for (const method of ['prepare', 'prepareBatch', 'prepareIdentified', 'prepareIdentifiedBatch']) {
      if (typeof proto[method] !== 'function') continue;
      const orig = proto[method];
      proto[method] = function patchedCasPrepare(...args) {
        if (activeWindowId) {
          currentBucket.cas.logicalPrepareCalls += 1;
          currentBucket.cas.logicalPrepareObjects += Array.isArray(args[1]) ? args[1].length : 1;
        }
        return orig.apply(this, args);
      };
    }
  } else if (base === 'looseCasObjectAccess.js') {
    if (typeof mod.exports?.verifyCasObjectBytes === 'function') {
      const origVerify = mod.exports.verifyCasObjectBytes;
      mod.exports.verifyCasObjectBytes = function patchedVerify(obj, bytes) {
        if (activeWindowId) {
          currentBucket.cas.verifyCalls += 1;
          currentBucket.cas.verifyBytes += byteSizeOf(bytes);
        }
        return origVerify.call(this, obj, bytes);
      };
    }
    const asyncProto = mod.exports?.LocalCasByteAccess?.prototype;
    if (asyncProto) {
      const origRead = asyncProto.readBytes;
      asyncProto.readBytes = function patchedLooseRead(obj) {
        if (!activeWindowId) return origRead.call(this, obj);
        return origRead.call(this, obj).then((buf) => {
          if (activeWindowId) {
            currentBucket.cas.physicalLooseReads += 1;
            currentBucket.cas.physicalLooseReadBytes += buf.byteLength;
            currentBucket.cas.verifyCalls += 1;
            currentBucket.cas.verifyBytes += buf.byteLength;
          }
          return buf;
        });
      };
      const origRange = asyncProto.readRange;
      asyncProto.readRange = function patchedLooseRange(obj, offset, length) {
        if (!activeWindowId) return origRange.call(this, obj, offset, length);
        return origRange.call(this, obj, offset, length).then((buf) => {
          if (activeWindowId) {
            currentBucket.cas.physicalLooseRangeReads += 1;
            currentBucket.cas.physicalLooseRangeBytes += buf.byteLength;
          }
          return buf;
        });
      };
      const origInspect = asyncProto.inspectByteLength;
      asyncProto.inspectByteLength = function patchedLooseInspect(obj) {
        if (activeWindowId) currentBucket.cas.physicalLooseInspects += 1;
        return origInspect.call(this, obj);
      };
    }
    const syncProto = mod.exports?.LocalSynchronousCasByteAccess?.prototype;
    if (syncProto) {
      syncLooseCasHooked = true;
      const origSyncRead = syncProto.readBytes;
      syncProto.readBytes = function patchedSyncLooseRead(obj) {
        const buf = origSyncRead.call(this, obj);
        if (activeWindowId) {
          currentBucket.cas.physicalLooseReads += 1;
          currentBucket.cas.physicalLooseReadBytes += buf.byteLength;
          currentBucket.cas.verifyCalls += 1;
          currentBucket.cas.verifyBytes += buf.byteLength;
        }
        return buf;
      };
      const origAssert = syncProto.assertPublished;
      syncProto.assertPublished = function patchedSyncLooseAssert(obj) {
        if (activeWindowId) currentBucket.cas.physicalLooseInspects += 1;
        return origAssert.call(this, obj);
      };
    }
  } else if (base === 'looseCasObjectPublication.js' && typeof mod.exports?.publishLooseCasBatch === 'function') {
    const origPub = mod.exports.publishLooseCasBatch;
    mod.exports.publishLooseCasBatch = function patchedPublishLoose(casRoot, inputs, recordMetric) {
      if (activeWindowId && Array.isArray(inputs)) {
        currentBucket.cas.physicalLooseWrites += inputs.length;
        for (const item of inputs) currentBucket.cas.physicalLooseWriteBytes += byteSizeOf(item?.bytes);
      }
      return origPub.call(this, casRoot, inputs, recordMetric);
    };
  } else if (base === 'packedCasStore.js' && mod.exports?.PackedCasStore?.prototype) {
    packedCasStoreHooked = true;
    const proto = mod.exports.PackedCasStore.prototype;
    const origRead = proto.readBytes;
    proto.readBytes = function patchedPackedRead(obj) {
      const buf = origRead.call(this, obj);
      if (activeWindowId) {
        currentBucket.cas.physicalPackedReads += 1;
        if (buf !== undefined) {
          currentBucket.cas.physicalPackedReadHits += 1;
          currentBucket.cas.physicalPackedReadBytes += buf.byteLength;
        }
      }
      return buf;
    };
    const origInspect = proto.inspectByteLength;
    proto.inspectByteLength = function patchedPackedInspect(obj) {
      if (activeWindowId) currentBucket.cas.physicalPackedInspects += 1;
      return origInspect.call(this, obj);
    };
    if (typeof proto.readBytesBatch === 'function') {
      const origReadBatch = proto.readBytesBatch;
      proto.readBytesBatch = function patchedPackedReadBatch(objects) {
        const res = origReadBatch.call(this, objects);
        if (activeWindowId && Array.isArray(res)) {
          currentBucket.cas.physicalPackedReads += res.length;
          for (const buf of res) {
            if (buf !== undefined) {
              currentBucket.cas.physicalPackedReadHits += 1;
              currentBucket.cas.physicalPackedReadBytes += buf.byteLength;
            }
          }
        }
        return res;
      };
    }
    if (typeof proto.inspectByteLengthBatch === 'function') {
      const origInspectBatch = proto.inspectByteLengthBatch;
      proto.inspectByteLengthBatch = function patchedPackedInspectBatch(objects) {
        if (activeWindowId && Array.isArray(objects)) {
          currentBucket.cas.physicalPackedInspects += objects.length;
        }
        return origInspectBatch.call(this, objects);
      };
    }
    const origPub = proto.publishBatch;
    proto.publishBatch = function patchedPackedPub(entries) {
      const res = origPub.call(this, entries);
      if (activeWindowId && Array.isArray(entries)) {
        currentBucket.cas.physicalPackedWrites += 1;
        currentBucket.cas.physicalPackedWriteEntries += entries.length;
        for (const entry of entries) currentBucket.cas.physicalPackedWriteBytes += byteSizeOf(entry?.bytes);
      }
      return res;
    };
  }
};

// ---------------------------------------------------------------------------
// 5. Cross-thread Window Control via BroadcastChannel
// ---------------------------------------------------------------------------
const channel = new BroadcastChannel(CHANNEL_NAME);
if (typeof channel.unref === 'function') channel.unref();

if (!isMainThread) {
  channel.onmessage = (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.cmd === 'start') {
      runtimeRootHint = msg.runtimeRoot || runtimeRootHint;
      workspaceRootHint = msg.workspaceRoot || workspaceRootHint;
      resetBucket();
      activeWindowId = msg.windowId;
      channel.postMessage({ type: 'start-ack', windowId: msg.windowId, threadId, role: threadRole });
    } else if (msg.cmd === 'stop') {
      const data = serializeBucket(currentBucket);
      activeWindowId = null;
      resetBucket();
      channel.postMessage({ type: 'stop-data', windowId: msg.windowId, data });
    } else if (msg.cmd === 'ping') {
      channel.postMessage({ type: 'pong', threadId, role: threadRole, reqId: msg.reqId });
    }
  };
  channel.postMessage({ type: 'worker-hello', threadId, role: threadRole });
  process.on('beforeExit', () => {
    if (activeWindowId) {
      channel.postMessage({ type: 'worker-exit-data', windowId: activeWindowId, data: serializeBucket(currentBucket) });
      activeWindowId = null;
      resetBucket();
    }
    channel.postMessage({ type: 'worker-bye', threadId });
  });
} else {
  const knownWorkers = new Set();
  const exitedBucketsByWindow = new Map();
  let pendingResolvers = new Map();

  channel.onmessage = (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'worker-hello') {
      knownWorkers.add(msg.threadId);
    } else if (msg.type === 'worker-bye') {
      knownWorkers.delete(msg.threadId);
    } else if (msg.type === 'worker-exit-data') {
      let arr = exitedBucketsByWindow.get(msg.windowId);
      if (!arr) { arr = []; exitedBucketsByWindow.set(msg.windowId, arr); }
      arr.push(msg.data);
    } else if (msg.type === 'start-ack' || msg.type === 'stop-data' || msg.type === 'pong') {
      const key = msg.type === 'pong' ? `pong:${msg.reqId}` : `${msg.type}:${msg.windowId}`;
      const handler = pendingResolvers.get(key);
      if (handler) handler(msg);
    }
  };

  async function discoverLiveWorkers(timeoutMs = 150) {
    const reqId = Math.random().toString(36).slice(2);
    const alive = new Set();
    const key = `pong:${reqId}`;
    pendingResolvers.set(key, (msg) => alive.add(msg.threadId));
    channel.postMessage({ cmd: 'ping', reqId });
    await new Promise((r) => setTimeout(r, timeoutMs));
    pendingResolvers.delete(key);
    knownWorkers.clear();
    for (const id of alive) knownWorkers.add(id);
    return alive;
  }

  globalThis.__limcodeBenchIO = {
    async startWindow(windowId, hints = {}) {
      runtimeRootHint = hints.runtimeRoot || '';
      workspaceRootHint = hints.workspaceRoot || '';
      process.env.LIMCODE_BENCH_RUNTIME_ROOT = runtimeRootHint;
      process.env.LIMCODE_BENCH_WORKSPACE_ROOT = workspaceRootHint;
      exitedBucketsByWindow.delete(windowId);

      const live = await discoverLiveWorkers(60);
      resetBucket();
      activeWindowId = windowId;
      process.env.LIMCODE_BENCH_ACTIVE_WINDOW = windowId;

      if (live.size > 0) {
        const acked = new Set();
        const key = `start-ack:${windowId}`;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          pendingResolvers.set(key, (msg) => {
            acked.add(msg.threadId);
            if (acked.size >= live.size) { clearTimeout(timer); resolve(); }
          });
          channel.postMessage({ cmd: 'start', windowId, runtimeRoot: runtimeRootHint, workspaceRoot: workspaceRootHint });
        });
        pendingResolvers.delete(key);
      }
    },

    async stopWindow(windowId) {
      const mainData = serializeBucket(currentBucket);
      activeWindowId = null;
      delete process.env.LIMCODE_BENCH_ACTIVE_WINDOW;
      resetBucket();

      const live = await discoverLiveWorkers(60);
      const collected = [mainData, ...(exitedBucketsByWindow.get(windowId) || [])];
      exitedBucketsByWindow.delete(windowId);

      if (live.size > 0) {
        const received = new Set();
        const key = `stop-data:${windowId}`;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000);
          pendingResolvers.set(key, (msg) => {
            if (!received.has(msg.data.threadId)) {
              received.add(msg.data.threadId);
              collected.push(msg.data);
            }
            if (received.size >= live.size) { clearTimeout(timer); resolve(); }
          });
          channel.postMessage({ cmd: 'stop', windowId });
        });
        pendingResolvers.delete(key);
      }

      return collected;
    }
  };
}
