/** Parameter errors are tool results, never provider/network retry errors. */
export class ToolArgumentError extends TypeError {
  public constructor(message: string) {
    super(message);
    this.name = 'ToolArgumentError';
  }
}

export function toolArgumentRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolArgumentError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

/** Decode only one object. Count members outside string literals as JSON.parse silently drops duplicate keys. */
export function decodeArgumentObject(encoded: unknown, invalid: () => ToolArgumentError): Record<string, unknown> {
  let value = encoded;
  if (typeof encoded === 'string') {
    let members = 0;
    try {
      value = JSON.parse(encoded, function (_key, child) {
        if (child && typeof child === 'object' && !Array.isArray(child)) members += Object.keys(child).length;
        return child;
      });
    } catch { throw invalid(); }
    if (encoded.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== members + 1) throw invalid();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Only information-free placeholders; zero and false retain their meaning. */
export function isEmptyToolArgument(value: unknown): boolean {
  return value === undefined || value === null || value === ''
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === 'object' && value !== null && Object.keys(value).length === 0);
}

/** Optional tool budgets use defaults and bounded execution, rather than rejecting a useful call. */
export function normalizeToolInteger(value: unknown, label: string, fallback: number, minimum: number, maximum: number): number {
  if (isEmptyToolArgument(value) || typeof value === 'string' && !value.trim()) return fallback;
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) {
    throw new ToolArgumentError(`${label} must be a non-negative integer.`);
  }
  return Math.min(maximum, Math.max(minimum, number));
}
