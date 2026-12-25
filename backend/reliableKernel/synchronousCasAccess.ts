import type { RootBinding } from './contracts';
import { requireCasObjectIdentity, type CasObjectIdentity, type SynchronousCasByteAccess } from './casObjectAccess';
import { LocalSynchronousCasByteAccess } from './looseCasObjectAccess';
import { PackedCasStore } from './packedCasStore';

/** Owned only by the Runtime worker. No sidecar read transaction outlives one indexed lookup. */
export class RuntimeSynchronousCasByteAccess implements SynchronousCasByteAccess {
  private readonly packed: PackedCasStore;
  private readonly loose: LocalSynchronousCasByteAccess;
  public constructor(binding: RootBinding) {
    this.packed = new PackedCasStore(binding, { readOnly: true });
    this.loose = new LocalSynchronousCasByteAccess(binding.paths.casRootPath);
  }
  public readBytes(object: CasObjectIdentity): Buffer {
    const identity = requireCasObjectIdentity(object);
    const bytes = identity.byte_length <= 8192n ? this.packed.readBytes(identity) : undefined;
    return bytes ?? this.loose.readBytes(identity);
  }
  public readBytesBatch(objects: readonly CasObjectIdentity[]): Buffer[] {
    const identities = objects.map(requireCasObjectIdentity);
    if (identities.length === 0) return [];
    const results = new Array<Buffer>(identities.length);
    const small: CasObjectIdentity[] = [];
    const smallIndexes: number[] = [];
    for (let index = 0; index < identities.length; index += 1) {
      if (identities[index].byte_length <= 8192n) {
        small.push(identities[index]);
        smallIndexes.push(index);
      } else {
        results[index] = this.loose.readBytes(identities[index]);
      }
    }
    if (small.length > 0) {
      const packed = this.packed.readBytesBatch(small);
      for (let index = 0; index < small.length; index += 1) {
        results[smallIndexes[index]] = packed[index] ?? this.loose.readBytes(small[index]);
      }
    }
    return results;
  }
  public assertPublished(object: CasObjectIdentity): void {
    const identity = requireCasObjectIdentity(object);
    const size = identity.byte_length <= 8192n ? this.packed.inspectByteLength(identity) : undefined;
    if (size === undefined) this.loose.assertPublished(identity);
    else if (size !== identity.byte_length) throw new Error('ContentObject packed body has the wrong length.');
  }
  public assertPublishedBatch(objects: readonly CasObjectIdentity[]): void {
    const identities = objects.map(requireCasObjectIdentity);
    if (identities.length === 0) return;
    const small: CasObjectIdentity[] = [];
    for (const identity of identities) {
      if (identity.byte_length <= 8192n) small.push(identity);
      else this.loose.assertPublished(identity);
    }
    if (small.length > 0) {
      const sizes = this.packed.inspectByteLengthBatch(small);
      for (let index = 0; index < small.length; index += 1) {
        const size = sizes[index];
        if (size === undefined) this.loose.assertPublished(small[index]);
        else if (size !== small[index].byte_length) throw new Error('ContentObject packed body has the wrong length.');
      }
    }
  }
  public close(): void { this.packed.close(); }
}
