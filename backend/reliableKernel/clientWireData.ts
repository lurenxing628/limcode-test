import type { PlainData } from '../../shared/plainData';
import { CLIENT_MODEL_REQUEST_SUMMARY_MAX_BYTES, CLIENT_WINDOW_RECORD_SUMMARY_MAX_BYTES } from './clientFeedBounds';
import { projectModelRequestSummary } from './clientModelRequestSummary';

/**
 * In-process tag for messages already constructed exclusively from validated plain wire data
 * (no bigint/Date/Map/Set/Buffer/cycles/class instances), optionally paired with exact UTF-8 JSON
 * byte length so transport layers skip redundant tree cloning and JSON.stringify passes.
 */
const VALIDATED_PLAIN_WIRE_MESSAGES = new WeakSet<object>();
const PRECOMPUTED_CLIENT_WIRE_BYTES = new WeakMap<object, number>();

export function markClientWirePlainMessage(message: object, precomputedBytes?: number): void {
  VALIDATED_PLAIN_WIRE_MESSAGES.add(message);
  if (precomputedBytes !== undefined) {
    PRECOMPUTED_CLIENT_WIRE_BYTES.set(message, precomputedBytes);
  }
}

export function isClientWirePlainMessage(message: unknown): boolean {
  return message !== null && typeof message === 'object' && VALIDATED_PLAIN_WIRE_MESSAGES.has(message);
}

export function getPrecomputedClientWireBytes(message: unknown): number | undefined {
  return message !== null && typeof message === 'object' ? PRECOMPUTED_CLIENT_WIRE_BYTES.get(message) : undefined;
}

/** Converts database/runtime values to the exact plain representation sent to the Webview. */
export function toClientWirePlain(value: unknown, ancestors = new WeakSet<object>()): PlainData {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Client wire data contains a non-finite number.');
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (!value || typeof value !== 'object') throw new TypeError('Client wire data contains an unsupported value.');
  if (
    Buffer.isBuffer(value)
    || value instanceof Map
    || value instanceof Set
    || value instanceof Date
    || value instanceof RegExp
  ) throw new TypeError('Client wire data contains a forbidden non-plain value.');
  if (ancestors.has(value)) throw new TypeError('Client wire data contains a cycle.');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => toClientWirePlain(entry, ancestors));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Client wire data contains a class instance.');
    }
    const result: Record<string, PlainData> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (nested !== undefined) result[key] = toClientWirePlain(nested, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/** Applies the same per-record summary bound before page sizing and final bridge transport. */
export function boundClientRecordSummary(recordInput: Record<string, unknown>, domain?: string): Record<string, PlainData> {
  return boundPlainClientRecordSummary(toClientWirePlain(recordInput) as Record<string, PlainData>, domain);
}

/** A projection producer already converted its whole envelope; bound each row without cloning again. */
export function boundPlainClientRecordSummary(recordInput: Record<string, PlainData>, domain?: string): Record<string, PlainData> {
  let record = recordInput;
  if (domain === 'ModelRequest') {
    const summary = projectModelRequestSummary(record);
    if (clientWireBytes(summary) > CLIENT_MODEL_REQUEST_SUMMARY_MAX_BYTES) {
      // A broken bound is explicit, never a successfully delivered record with missing metrics.
      throw new RangeError('ModelRequest client summary exceeds its structured measurement byte limit.');
    }
    return summary;
  }
  if (withinClientWireByteUpperBound(record, CLIENT_WINDOW_RECORD_SUMMARY_MAX_BYTES)) return record;
  if (clientWireBytes(record) <= CLIENT_WINDOW_RECORD_SUMMARY_MAX_BYTES) return record;
  record = truncateStrings(record, 256) as Record<string, PlainData>;
  if (clientWireBytes(record) <= CLIENT_WINDOW_RECORD_SUMMARY_MAX_BYTES) return record;
  const essential = new Set(['id', 'status', 'state', 'phase', 'parent_handling_state']);
  const compact: Record<string, PlainData> = { summary_truncated: true };
  for (const [key, value] of Object.entries(record)) {
    if (essential.has(key) || key.endsWith('_id') || key.endsWith('_seq')) compact[key] = value;
  }
  return compact;
}

/**
 * Sound conservative upper bound on UTF-8 JSON byte length (each UTF-16 code unit can expand to at
 * most 6 ASCII bytes via `\uXXXX` escaping). When this bound is <= limit, the exact JSON byte length
 * is guaranteed <= limit without allocating a serialized string.
 */
function withinClientWireByteUpperBound(value: PlainData, limit: number): boolean {
  const budget = { remaining: limit };
  return consumeUpperBound(value, budget);
}

function consumeUpperBound(value: PlainData, budget: { remaining: number }): boolean {
  if (value === null) {
    budget.remaining -= 4;
    return budget.remaining >= 0;
  }
  if (typeof value === 'boolean') {
    budget.remaining -= 5;
    return budget.remaining >= 0;
  }
  if (typeof value === 'number') {
    budget.remaining -= 25;
    return budget.remaining >= 0;
  }
  if (typeof value === 'string') {
    budget.remaining -= value.length * 6 + 2;
    return budget.remaining >= 0;
  }
  if (Array.isArray(value)) {
    budget.remaining -= 2 + value.length;
    if (budget.remaining < 0) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (!consumeUpperBound(value[index]!, budget)) return false;
    }
    return true;
  }
  budget.remaining -= 2;
  if (budget.remaining < 0) return false;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const nested = value[key];
    if (nested === undefined) continue;
    budget.remaining -= key.length * 6 + 4;
    if (budget.remaining < 0) return false;
    if (!consumeUpperBound(nested, budget)) return false;
  }
  return true;
}

export function clientWireBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Serialize once; only the decimal width of responseBytes contributes to its own size. */
export function settleClientWireResponseBytes<T extends { responseBytes: number }>(value: T): number {
  value.responseBytes = 0;
  const fixedBytes = clientWireBytes(value) - 1;
  let bytes = fixedBytes + 1;
  while (fixedBytes + String(bytes).length !== bytes) bytes = fixedBytes + String(bytes).length;
  value.responseBytes = bytes;
  return bytes;
}

function truncateStrings(value: PlainData, maxLength: number, field = ''): PlainData {
  if (typeof value === 'string') {
    if (field === 'id' || field.endsWith('_id') || field.endsWith('_seq')) return value;
    return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
  }
  if (Array.isArray(value)) return value.map((entry) => truncateStrings(entry, maxLength, field));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    truncateStrings(nested, maxLength, key)
  ]));
}
