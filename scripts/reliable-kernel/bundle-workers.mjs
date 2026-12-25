import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

export const BOOT_CRITICAL_WORKERS = Object.freeze({
  'backend/reliableKernel/databaseWorker': 'backend/reliableKernel/databaseWorker.ts',
  'backend/reliableKernel/packedCasWorker': 'backend/reliableKernel/packedCasWorker.ts',
  'backend/reliableKernel/runtimeBackupWorker': 'backend/reliableKernel/runtimeBackupWorker.ts',
  'backend/reliableKernel/runtimeSnapshotAuditWorker': 'backend/reliableKernel/runtimeSnapshotAuditWorker.ts',
  'backend/reliableKernel/runtimeSnapshotUpgradeWorker': 'backend/reliableKernel/runtimeSnapshotUpgradeWorker.ts',
  'backend/reliableKernel/runtimeDataSetFactsWorker': 'backend/reliableKernel/runtimeDataSetFactsWorker.ts',
  'backend/reliableKernel/runtimeDataRootRelocationWorker': 'backend/reliableKernel/runtimeDataRootRelocationWorker.ts',
  'backend/capabilities/fileDiffWorker': 'backend/capabilities/fileDiffWorker.ts'
});

export function bundleWorkers(root = process.cwd()) {
  const entryPoints = Object.fromEntries(
    Object.entries(BOOT_CRITICAL_WORKERS).map(([outputKey, sourceRelative]) => [
      outputKey,
      path.join(root, sourceRelative)
    ])
  );
  return buildSync({
    entryPoints,
    outdir: path.join(root, 'dist/extension'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: true,
    sourcesContent: true,
    preserveSymlinks: true,
    tsconfig: path.join(root, 'tsconfig.json'),
    external: ['better-sqlite3', 'sharp'],
    logLevel: 'warning'
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bundleWorkers();
}
