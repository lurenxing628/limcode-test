import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPathBelow } from '../capabilities/filesystem/pathContainment';

export function requireBackupDestination(value: unknown, dataRootPath: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new TypeError('Backup destination must be an absolute path.');
  }
  const destination = path.resolve(value);
  const controlRoot = path.dirname(path.resolve(dataRootPath));
  if (
    !isPathBelow(controlRoot, destination)
    || isPathBelow(path.resolve(dataRootPath), destination)
    || destination === path.resolve(dataRootPath)
  ) {
    throw new Error('Backup destination must stay inside the control root, outside the active data root.');
  }
  if (fs.existsSync(destination)) throw new Error('Backup destination already exists.');
  return destination;
}
