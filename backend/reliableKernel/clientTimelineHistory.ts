import type Database from 'better-sqlite3';
import { prepareCached } from './runtimeStatementCache';
import type { DomainRow } from './repositories';

export interface TimelineWindow { receives: DomainRow[]; sends: DomainRow[]; oldestSequence?: string; hasMore: boolean }

/** Two indexed suffix seeks; every accepted event remains independently pageable at one cut. */
export function readTimelineWindow(database: Database.Database, conversationId: string, limit: number,
  boundary?: bigint, direction: 'before' | 'after' = 'before'): TimelineWindow {
  const before = direction === 'before';
  const read = (table: string) => prepareCached(database, `
    SELECT * FROM ${table} WHERE conversation_id = @conversationId
      ${boundary === undefined ? '' : `AND exchange_seq ${before ? '<' : '>'} @boundary`}
     ORDER BY exchange_seq ${before ? 'DESC' : 'ASC'} LIMIT @limit
  `).all({ conversationId, limit: BigInt(limit + 1), ...(boundary === undefined ? {} : { boundary }) }) as DomainRow[];
  const all = [...read('runtime_delivery_timeline_link').map(row => ({ kind: 'receive', row })),
    ...read('collaboration_send_timeline_link').map(row => ({ kind: 'send', row }))]
    .sort((left, right) => (BigInt(String(left.row.exchange_seq)) > BigInt(String(right.row.exchange_seq)) ? -1 : 1) * (before ? 1 : -1));
  for (let index = 1; index < all.length; index += 1) {
    if (all[index].row.exchange_seq === all[index - 1].row.exchange_seq) throw new Error('Exchange timeline sequence collision.');
  }
  const selected = all.slice(0, limit);
  const rawReceives = selected.filter(item => item.kind === 'receive').map(item => item.row);
  const rawSends = selected.filter(item => item.kind === 'send').map(item => item.row);
  return {
    receives: projectTimelineLinkRecords(database, 'RuntimeDeliveryTimelineLink', rawReceives),
    sends: projectTimelineLinkRecords(database, 'CollaborationSendTimelineLink', rawSends),
    ...(selected.length ? { oldestSequence: String(selected[before ? selected.length - 1 : 0].row.exchange_seq) } : {}),
    hasMore: all.length > limit
  };
}

/** The accepted identity of a logical inbox is stable even when a later retry is in the window. */
export function canonicalDeliveryTimelineLinks(database: Database.Database, conversationId: string, inboxIds: readonly string[]): DomainRow[] {
  const uniqueInboxIds = [...new Set(inboxIds)];
  if (uniqueInboxIds.length === 0) return [];
  const rows = prepareCached(database, `
    SELECT * FROM runtime_delivery_timeline_link
     WHERE conversation_id = @conversationId
       AND inbox_item_id IN (SELECT value FROM json_each(@inboxIds))
     ORDER BY inbox_item_id ASC, exchange_seq ASC, id ASC
  `).all({ conversationId, inboxIds: JSON.stringify(uniqueInboxIds) }) as DomainRow[];
  const firstByInbox = new Map<string, DomainRow>();
  for (const row of rows) {
    const inboxId = String(row.inbox_item_id);
    if (!firstByInbox.has(inboxId)) firstByInbox.set(inboxId, row);
  }
  const uniqueById = new Map<string, DomainRow>();
  for (const row of firstByInbox.values()) uniqueById.set(String(row.id), row);
  return projectTimelineLinkRecords(database, 'RuntimeDeliveryTimelineLink', [...uniqueById.values()]);
}

export function projectTimelineLinkRecords(database: Database.Database, domain: string, rows: readonly DomainRow[]): DomainRow[] {
  if (rows.length === 0) return [];
  const field = domain === 'RuntimeDeliveryTimelineLink' ? 'receive_timeline_link_id' : 'send_timeline_link_id';
  const ids = [...new Set(rows.map(row => String(row.id)))];
  const importedRows = prepareCached(database, `
    SELECT DISTINCT ${field} AS link_id
      FROM timeline_import_provenance
     WHERE ${field} IN (SELECT value FROM json_each(@ids))
  `).all({ ids: JSON.stringify(ids) }) as Array<{ link_id: string }>;
  const importedIds = new Set(importedRows.map(row => String(row.link_id)));
  return rows.map(row => ({ ...row, imported: importedIds.has(String(row.id)) }));
}

export function projectTimelineLinkRecord(database: Database.Database, domain: string, row: DomainRow): DomainRow {
  const field = domain === 'RuntimeDeliveryTimelineLink' ? 'receive_timeline_link_id' : 'send_timeline_link_id';
  const imported = Boolean(prepareCached(database, `SELECT id FROM timeline_import_provenance WHERE ${field} = ? LIMIT 1`).get(row.id));
  return { ...row, imported };
}
