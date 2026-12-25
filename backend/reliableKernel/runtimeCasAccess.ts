import type { RootBinding } from './contracts';
import { ExecutionHandoffError } from './executionLeaseFence';
import { requireCasObjectIdentity, type CasByteAccess, type CasObjectIdentity } from './casObjectAccess';
import { LocalCasByteAccess, looseCasObjectLocation, type LooseCasObjectLocation } from './looseCasObjectAccess';
import { publishLooseCasBatch } from './looseCasObjectPublication';
import { PackedCasWorkerClient } from './packedCasWorkerClient';
import { PACKED_CAS_MAX_BODY_BYTES } from './packedCasWorkerProtocol';

export const SMALL_CAS_MAX_BYTES = PACKED_CAS_MAX_BODY_BYTES;
export type CasPublicationLocation = LooseCasObjectLocation | { kind: 'packed' };
export type CasPublicationMetric = 'temp-write' | 'file-fsync' | 'directory-fsync';
export interface CasPublicationInput { object: CasObjectIdentity; bytes: Buffer }

/** Borrowed by facades; RuntimeDatabase owns the worker and awaits its close before releasing roots. */
export interface CasStoreAccess extends CasByteAccess {
  assertUsable(): void;
  readBytesBatch(objects: readonly CasObjectIdentity[]): Promise<Buffer[]>;
  readPackedBytes(object: CasObjectIdentity): Promise<Buffer | undefined>;
  readPackedBytesBatch(objects: readonly CasObjectIdentity[]): Promise<Array<Buffer | undefined>>;
  inspectPackedByteLength(object: CasObjectIdentity): Promise<bigint | undefined>;
  inspectPackedByteLengthBatch(objects: readonly CasObjectIdentity[]): Promise<Array<bigint | undefined>>;
  publishBatch(inputs: readonly CasPublicationInput[], metric: (metric: CasPublicationMetric) => void): Promise<CasPublicationLocation[]>;
  inspectRanges(): ReturnType<LocalCasByteAccess['inspectRanges']>;
}

/** Explicit old-format adapter for historical fixtures and tests of loose-file semantics. */
export class LooseCasStoreAccess extends LocalCasByteAccess implements CasStoreAccess {
  public constructor(private readonly casRoot: string) { super(casRoot); }
  public assertUsable(): void {}
  public async readBytesBatch(objects: readonly CasObjectIdentity[]): Promise<Buffer[]> {
    return runBounded(objects, 32, object => this.readBytes(object));
  }
  public async readPackedBytes(_object: CasObjectIdentity): Promise<undefined> { return undefined; }
  public async readPackedBytesBatch(objects: readonly CasObjectIdentity[]): Promise<Array<undefined>> {
    return objects.map(() => undefined);
  }
  public async inspectPackedByteLength(_object: CasObjectIdentity): Promise<undefined> { return undefined; }
  public async inspectPackedByteLengthBatch(objects: readonly CasObjectIdentity[]): Promise<Array<undefined>> {
    return objects.map(() => undefined);
  }
  public async publishBatch(inputs: readonly CasPublicationInput[], metric: (metric: CasPublicationMetric) => void): Promise<CasPublicationLocation[]> {
    return publishLooseCasBatch(this.casRoot, inputs, metric);
  }
}

/** One root-scoped owner. Small SQLite work is performed only in its separate bounded worker. */
export class RuntimeCasAccess implements CasStoreAccess {
  private readonly loose: LocalCasByteAccess;
  private readonly active = new Set<Promise<unknown>>();
  private fenced: Error | undefined;
  private closeTask: Promise<void> | undefined;

  private constructor(public readonly binding: RootBinding, private readonly packed: PackedCasWorkerClient) {
    this.loose = new LocalCasByteAccess(binding.paths.casRootPath);
  }

  public static async open(binding: RootBinding): Promise<RuntimeCasAccess> {
    return new RuntimeCasAccess(binding, await PackedCasWorkerClient.open(binding));
  }

  public assertUsable(): void { if (this.fenced) throw this.fenced; this.packed.assertUsable(); }

  public onFailure(listener: (error: Error) => void): () => void { return this.packed.onFailure(listener); }

  public readPackedBytes(object: CasObjectIdentity): Promise<Buffer | undefined> {
    return this.operation(() => {
      const identity = requireCasObjectIdentity(object);
      return identity.byte_length <= BigInt(SMALL_CAS_MAX_BYTES)
        ? this.packed.readBytes(identity)
        : Promise.resolve(undefined);
    });
  }

  public readPackedBytesBatch(objects: readonly CasObjectIdentity[]): Promise<Array<Buffer | undefined>> {
    return this.operation(async () => {
      const identities = objects.map(requireCasObjectIdentity);
      const results = new Array<Buffer | undefined>(identities.length);
      const small: CasObjectIdentity[] = [];
      const smallIndexes: number[] = [];
      for (let index = 0; index < identities.length; index += 1) {
        if (identities[index].byte_length <= BigInt(SMALL_CAS_MAX_BYTES)) {
          small.push(identities[index]);
          smallIndexes.push(index);
        }
      }
      if (small.length > 0) {
        const batch = await this.packed.readBytesBatch(small);
        for (let index = 0; index < small.length; index += 1) results[smallIndexes[index]] = batch[index];
      }
      return results;
    });
  }

  public inspectPackedByteLength(object: CasObjectIdentity): Promise<bigint | undefined> {
    return this.operation(() => {
      const identity = requireCasObjectIdentity(object);
      return identity.byte_length <= BigInt(SMALL_CAS_MAX_BYTES)
        ? this.packed.inspectByteLength(identity)
        : Promise.resolve(undefined);
    });
  }

  public inspectPackedByteLengthBatch(objects: readonly CasObjectIdentity[]): Promise<Array<bigint | undefined>> {
    return this.operation(async () => {
      const identities = objects.map(requireCasObjectIdentity);
      const results = new Array<bigint | undefined>(identities.length);
      const small: CasObjectIdentity[] = [];
      const smallIndexes: number[] = [];
      for (let index = 0; index < identities.length; index += 1) {
        if (identities[index].byte_length <= BigInt(SMALL_CAS_MAX_BYTES)) {
          small.push(identities[index]);
          smallIndexes.push(index);
        }
      }
      if (small.length > 0) {
        const batch = await this.packed.inspectByteLengthBatch(small);
        for (let index = 0; index < small.length; index += 1) results[smallIndexes[index]] = batch[index];
      }
      return results;
    });
  }

  public fence(error: Error = new ExecutionHandoffError('CAS root owner is closing.')): void {
    this.fenced ??= error;
    this.packed.fence(this.fenced);
  }

  public readBytes(object: CasObjectIdentity): Promise<Buffer> {
    return this.operation(async () => {
      const identity = requireCasObjectIdentity(object);
      const bytes = identity.byte_length <= BigInt(SMALL_CAS_MAX_BYTES) ? await this.packed.readBytes(identity) : undefined;
      return bytes ?? this.loose.readBytes(identity);
    });
  }

  public readBytesBatch(objects: readonly CasObjectIdentity[]): Promise<Buffer[]> {
    return this.operation(async () => {
      const identities = objects.map(requireCasObjectIdentity);
      if (identities.length === 0) return [];
      const results = new Array<Buffer>(identities.length);
      const small: CasObjectIdentity[] = [];
      const smallIndexes: number[] = [];
      const looseIndexes: number[] = [];
      for (let index = 0; index < identities.length; index += 1) {
        if (identities[index].byte_length <= BigInt(SMALL_CAS_MAX_BYTES)) {
          small.push(identities[index]);
          smallIndexes.push(index);
        } else {
          looseIndexes.push(index);
        }
      }
      if (small.length > 0) {
        const packed = await this.packed.readBytesBatch(small);
        for (let index = 0; index < small.length; index += 1) {
          const bytes = packed[index];
          if (bytes !== undefined) results[smallIndexes[index]] = bytes;
          else looseIndexes.push(smallIndexes[index]);
        }
      }
      if (looseIndexes.length > 0) {
        const looseBytes = await runBounded(looseIndexes, 32, index => this.loose.readBytes(identities[index]));
        for (let index = 0; index < looseIndexes.length; index += 1) results[looseIndexes[index]] = looseBytes[index];
      }
      return results;
    });
  }

  public readRange(object: CasObjectIdentity, offset: number, length: number): Promise<Buffer> {
    return this.operation(async () => {
      const identity = requireCasObjectIdentity(object);
      if (identity.byte_length <= BigInt(SMALL_CAS_MAX_BYTES)) {
        const bytes = await this.packed.readBytes(identity);
        if (bytes !== undefined) return Buffer.from(bytes.subarray(offset, offset + length));
      }
      return this.loose.readRange(identity, offset, length);
    });
  }

  public inspectByteLength(object: CasObjectIdentity): Promise<bigint | undefined> {
    return this.operation(async () => {
      const identity = requireCasObjectIdentity(object);
      const length = identity.byte_length <= BigInt(SMALL_CAS_MAX_BYTES) ? await this.packed.inspectByteLength(identity) : undefined;
      return length ?? this.loose.inspectByteLength(identity);
    });
  }

  public async containsExactLength(object: CasObjectIdentity): Promise<boolean> {
    return await this.inspectByteLength(object) === object.byte_length;
  }

  public publishBatch(inputs: readonly CasPublicationInput[], metric: (metric: CasPublicationMetric) => void): Promise<CasPublicationLocation[]> {
    return this.operation(async () => {
      const result: CasPublicationLocation[] = new Array(inputs.length);
      const small: CasPublicationInput[] = [];
      const smallIndexes: number[] = [];
      const large: CasPublicationInput[] = [];
      const largeIndexes: number[] = [];
      // The caller has already copied and identified the input before yielding. This preserves that
      // batch, with no timer or cross-call accumulation. Each physical backend publishes one batch.
      for (let index = 0; index < inputs.length; index += 1) {
        const input = inputs[index];
        requireCasObjectIdentity(input.object);
        if (input.object.byte_length !== BigInt(input.bytes.length)) throw new Error('CAS publication length mismatch.');
        if (input.bytes.length <= SMALL_CAS_MAX_BYTES) { small.push(input); smallIndexes.push(index); }
        else { large.push(input); largeIndexes.push(index); }
      }
      if (large.length) {
        const locations = await publishLooseCasBatch(this.binding.paths.casRootPath, large, metric);
        locations.forEach((location, index) => { result[largeIndexes[index]] = location; });
      }
      if (small.length) {
        const locations = await this.packed.publishBatch(small);
        if (locations.length !== small.length) throw new Error('CAS publication batch lost an input.');
        locations.forEach((kind, index) => {
          result[smallIndexes[index]] = kind === 'loose'
            ? looseCasObjectLocation(this.binding.paths.casRootPath, small[index].object) : { kind: 'packed' };
        });
      }
      return result;
    });
  }

  public inspectRanges(): ReturnType<LocalCasByteAccess['inspectRanges']> { return this.loose.inspectRanges(); }

  public close(): Promise<void> {
    this.fence();
    if (!this.closeTask) {
      const task = (async () => {
        await Promise.allSettled([...this.active]);
        await this.packed.close();
      })();
      this.closeTask = task;
      void task.catch(() => { if (this.closeTask === task) this.closeTask = undefined; });
    }
    return this.closeTask;
  }

  private operation<T>(run: () => Promise<T>): Promise<T> {
    this.assertUsable();
    const task = run();
    this.active.add(task);
    void task.finally(() => this.active.delete(task)).catch(() => undefined);
    return task;
  }
}

async function runBounded<T, R>(items: readonly T[], maxConcurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const concurrency = Math.min(maxConcurrency, items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await run(items[index]);
    }
  }));
  return results;
}
