import { decodeArgumentObject, ToolArgumentError, toolArgumentRecord } from './toolArgumentUtils';

export const UNWRAPPED_READ_REASON = 'unwrapped_text_read:';

/** The dispatcher still validates the selected read mode, batch limit, line ranges and file policy. */
export function readTextEnvelope(value: unknown): Record<string, unknown> | undefined {
  const outer = toolArgumentRecord(value, 'read arguments');
  if (!Object.prototype.hasOwnProperty.call(outer, 'arguments')) return undefined;
  const invalid = () => new ToolArgumentError(
    'Unexpected read wrapper. Pass path or items at the top level, without arguments. Use attachmentRef only at the top level.');
  if (Object.keys(outer).length !== 1) throw invalid();
  const inner = decodeArgumentObject(outer.arguments, invalid);
  const batch = 'items' in inner;
  if (batch && (Object.keys(inner).length !== 1 || !Array.isArray(inner.items))) throw invalid();
  const items = batch ? inner.items as unknown[] : [inner];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid();
    const fields = item as Record<string, unknown>;
    if (typeof fields.path !== 'string' || !fields.path.trim()
      || Object.keys(fields).some(key => key !== 'path' && key !== 'startLine' && key !== 'endLine')
      || ('startLine' in fields && !Number.isSafeInteger(fields.startLine))
      || ('endLine' in fields && !Number.isSafeInteger(fields.endLine))) throw invalid();
  }
  return inner;
}
