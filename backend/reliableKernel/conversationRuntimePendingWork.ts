import type Database from 'better-sqlite3';
import { prepareCached } from './runtimeStatementCache';
import { terminalProcessReceiptSql } from './runtimeProcessHistory';

export interface ConversationRuntimeWorkStatus {
  busy: boolean;
  leaseHostBootId: string | null;
}

export interface ConversationRuntimeWorkProbeOptions {
  cached?: boolean;
  /** Optional worker-local O(1) lookup for queued turn_intent rows (state='queued', turn_id IS NULL). */
  hasQueuedTurnIntent?: (conversationId: string) => boolean;
  /** Optional worker-local cache of terminal process links already verified clean at current data_version. */
  isCleanTerminalProcessLink?: (cacheKey: string) => boolean;
  markCleanTerminalProcessLink?: (cacheKey: string) => void;
}

function prepareProbeStatement(
  database: Database.Database,
  sql: string,
  cached: boolean
): Database.Statement {
  return cached
    ? prepareCached(database, sql, { safeIntegers: true })
    : database.prepare(sql).safeIntegers(true);
}

/**
 * A single reader snapshot decides whether an owner may be released, and also returns any active
 * execution lease's host_boot_id so callers do not need a second IPC round-trip. The result is
 * bounded, not the history being searched: an old background process or an answer-to-delivery gap
 * still retains its conversation. Terminal history and completed foreground processes do not retain
 * an owner.
 *
 * `cached` prepares statements through the connection's statement cache (runtimeStatementCache),
 * for a caller that creates the probe per request (the carried-work inventory); the database
 * worker's own probe is prepared once for the worker's lifetime and stays out of the cache.
 */
export function createConversationRuntimeWorkStatusProbe(
  database: Database.Database,
  options: ConversationRuntimeWorkProbeOptions = {}
): (conversationId: string) => ConversationRuntimeWorkStatus {
  const cached = options.cached === true;
  // Merge probes may shadow base tables with TEMP views (shadowSkipped / shadowFinalization),
  // which cannot carry an INDEXED BY clause. Only emit INDEXED BY for unshadowed base tables.
  const tempShadowed = new Set(
    database.prepare("SELECT name FROM sqlite_temp_master WHERE type IN ('table', 'view')").pluck().all() as string[]
  );
  const indexedBy = (table: string, index: string): string => (tempShadowed.has(table) ? '' : ` INDEXED BY ${index}`);
  const leaseStatement = prepareProbeStatement(
    database,
    'SELECT host_boot_id FROM execution_lease WHERE conversation_id = @conversationId LIMIT 1',
    cached
  );
  const queuedTurnIntentBranch = options.hasQueuedTurnIntent
    ? ''
    : `
      WHEN EXISTS(
        SELECT 1 FROM turn_intent
         WHERE conversation_id = @conversationId AND state = 'queued' AND turn_id IS NULL
      ) THEN 1`;
  const nonProcessWorkSql = `
    WITH conversation_turns AS (
      SELECT id FROM turn WHERE conversation_id = @conversationId
    ), relevant_children AS (
      SELECT id FROM child_execution WHERE child_conversation_id = @conversationId
      UNION
      SELECT parent.child_execution_id
        FROM child_execution_parent_link AS parent
        JOIN conversation_turns AS source_turn ON source_turn.id = parent.parent_turn_id
    )
    SELECT CASE
      WHEN EXISTS(SELECT 1 FROM turn WHERE conversation_id = @conversationId AND status = 'active') THEN 1${queuedTurnIntentBranch}
      WHEN EXISTS(
        SELECT 1 FROM pending_turn_input AS input
          JOIN conversation_turns AS source_turn ON source_turn.id = input.turn_id
         WHERE input.state = 'pending'
      ) THEN 1
      WHEN EXISTS(
        SELECT 1 FROM tool_call AS tool
          JOIN conversation_turns AS source_turn ON source_turn.id = tool.turn_id
         WHERE NOT EXISTS(SELECT 1 FROM tool_model_result AS result WHERE result.tool_call_id = tool.id)
      ) THEN 1
      WHEN EXISTS(
        WITH active_op_status(status) AS (
          VALUES ('pending'), ('executing'), ('waiting_answer')
        )
        SELECT 1 FROM active_op_status AS active_status
          CROSS JOIN operation AS operation_row${indexedBy('operation', 'ix_operation_03')}
            ON operation_row.status >= active_status.status AND operation_row.status <= active_status.status
          CROSS JOIN tool_call AS tool ON tool.id = operation_row.tool_call_id
          CROSS JOIN turn AS source_turn ON source_turn.id = tool.turn_id
         WHERE source_turn.conversation_id = @conversationId
      ) THEN 1
      WHEN EXISTS(
        SELECT 1 FROM runtime_delivery AS delivery
          LEFT JOIN runtime_inbox_item AS inbox ON inbox.id = delivery.inbox_item_id
          LEFT JOIN collaboration_message AS collaboration
            ON inbox.source_kind = 'collaboration_message' AND collaboration.id = inbox.source_id
         WHERE delivery.target_conversation_id = @conversationId
           AND delivery.state = 'pending'
           AND NOT (COALESCE(collaboration.mode, '') = 'message' AND delivery.phase = 'next_turn' AND delivery.target_turn_id IS NULL)
      ) THEN 1
      WHEN EXISTS(
        WITH active_wake_state(state) AS (
          VALUES ('pending'), ('claimed')
        )
        SELECT 1 FROM active_wake_state AS active_state
          CROSS JOIN runtime_delivery_wake AS wake${indexedBy('runtime_delivery_wake', 'ix_runtime_delivery_wake_02')}
            ON wake.state >= active_state.state AND wake.state <= active_state.state
          CROSS JOIN runtime_delivery AS delivery ON delivery.id = wake.delivery_id
         WHERE delivery.target_conversation_id = @conversationId
      ) THEN 1
      WHEN EXISTS(
        WITH active_child_status(status) AS (
          VALUES ('starting'), ('active'), ('interrupting')
        )
        SELECT 1 FROM active_child_status AS active_status
          CROSS JOIN child_execution AS child${indexedBy('child_execution', 'ix_child_execution_02')}
            ON child.status >= active_status.status AND child.status <= active_status.status
         WHERE child.child_conversation_id = @conversationId
            OR EXISTS(
              SELECT 1 FROM child_execution_parent_link AS parent
                JOIN turn AS source_turn ON source_turn.id = parent.parent_turn_id
               WHERE parent.child_execution_id = child.id
                 AND source_turn.conversation_id = @conversationId
            )
      ) THEN 1
      WHEN EXISTS(
        SELECT 1 FROM child_execution_active_turn_link AS active_turn
          JOIN child_execution AS child ON child.id = active_turn.child_execution_id
         WHERE child.child_conversation_id = @conversationId
            OR EXISTS(
              SELECT 1 FROM child_execution_parent_link AS parent
                JOIN turn AS source_turn ON source_turn.id = parent.parent_turn_id
               WHERE parent.child_execution_id = child.id
                 AND source_turn.conversation_id = @conversationId
            )
      ) THEN 1
      WHEN EXISTS(
        SELECT 1 FROM child_execution_intent_link AS intent${indexedBy('child_execution_intent_link', 'ix_child_execution_intent_link_03')}
          CROSS JOIN child_execution AS child ON child.id = intent.child_execution_id
         WHERE intent.state >= 'pending' AND intent.state <= 'pending'
           AND (
             child.child_conversation_id = @conversationId
             OR EXISTS(
               SELECT 1 FROM child_execution_parent_link AS parent
                 JOIN turn AS source_turn ON source_turn.id = parent.parent_turn_id
                WHERE parent.child_execution_id = child.id
                  AND source_turn.conversation_id = @conversationId
             )
           )
      ) THEN 1
      WHEN EXISTS(
        SELECT 1 FROM relevant_children AS child
          JOIN answer_bridge AS bridge ON bridge.child_execution_id = child.id
          JOIN answer_submission AS submission ON submission.answer_bridge_id = bridge.id
          LEFT JOIN runtime_inbox_item AS item
            ON item.source_kind = 'answer_submission' AND item.source_id = submission.id
         WHERE item.id IS NULL OR item.state = 'available'
      ) THEN 1
      ELSE 0 END AS busy
  `;
  const nonProcessWorkStatement = prepareProbeStatement(database, nonProcessWorkSql, cached);
  const processLinksStatement = prepareProbeStatement(
    database,
    `SELECT source.process_id, source.source_turn_id
       FROM process_completion_source_link AS source
      WHERE source.conversation_id = @conversationId`,
    cached
  );
  const singleProcessWorkSql = `
    SELECT CASE
      WHEN EXISTS(
        SELECT 1 FROM process AS process_row
          LEFT JOIN process_receipt AS receipt ON receipt.process_id = process_row.id
          LEFT JOIN process_completion_dispatch AS dispatch ON dispatch.process_receipt_id = receipt.id
         WHERE process_row.id = @processId AND (
           NOT COALESCE(${terminalProcessReceiptSql()}, 0)
           OR dispatch.state IN ('pending', 'claimed')
           OR (dispatch.id IS NULL AND EXISTS(
             SELECT 1 FROM operation AS exit_operation
               JOIN attempt AS exit_attempt ON exit_attempt.operation_id = exit_operation.id
               JOIN effect_intent AS exit_intent ON exit_intent.attempt_id = exit_attempt.id
              WHERE exit_operation.owner_kind = 'process' AND exit_operation.owner_id = process_row.id
                AND exit_operation.tool_call_id IS NULL AND exit_intent.effect_kind = 'process_exit'
           ))
           OR EXISTS(
             SELECT 1 FROM operation AS operation_row
              WHERE operation_row.owner_kind = 'process' AND operation_row.owner_id = process_row.id
                AND operation_row.tool_call_id IS NULL
                AND operation_row.status IN ('pending', 'executing', 'waiting_answer')
           )
           OR (
             (process_row.retained_chunks > 0 OR process_row.retained_bytes > 0)
             AND EXISTS(
               SELECT 1 FROM (
                 SELECT COUNT(*) AS chunk_count, COALESCE(SUM(chunk.byte_length), 0) AS total_bytes
                   FROM process_output_chunk AS chunk
                  WHERE chunk.process_id = process_row.id
               ) AS actual
               WHERE process_row.retained_chunks > actual.chunk_count
                  OR process_row.retained_bytes > actual.total_bytes
             )
           )
         )
      ) THEN 1
      WHEN EXISTS(
        SELECT 1 FROM child_interruption_turn_link AS interruption
          LEFT JOIN child_interruption_process_cleanup AS cleanup
            ON cleanup.interruption_request_id = interruption.interruption_request_id
           AND cleanup.process_id = @processId
         WHERE interruption.turn_id = @sourceTurnId
           AND (cleanup.id IS NULL OR cleanup.state IN ('pending', 'stop_requested'))
      ) THEN 1
      ELSE 0 END AS busy
  `;
  const singleProcessWorkStatement = prepareProbeStatement(database, singleProcessWorkSql, cached);

  return (conversationId) => {
    const lease = leaseStatement.get({ conversationId }) as { host_boot_id: string } | undefined;
    if (lease) {
      return { busy: true, leaseHostBootId: String(lease.host_boot_id) };
    }
    if (options.hasQueuedTurnIntent?.(conversationId)) {
      return { busy: true, leaseHostBootId: null };
    }
    const row = nonProcessWorkStatement.get({ conversationId }) as { busy: bigint };
    if (row.busy === 1n) {
      return { busy: true, leaseHostBootId: null };
    }
    const links = processLinksStatement.all({ conversationId }) as Array<{
      process_id: string;
      source_turn_id: string;
    }>;
    for (const link of links) {
      const processId = String(link.process_id);
      const sourceTurnId = String(link.source_turn_id);
      const cacheKey = `${processId}\0${sourceTurnId}`;
      if (options.isCleanTerminalProcessLink?.(cacheKey)) continue;
      const processBusy = singleProcessWorkStatement.get({ processId, sourceTurnId }) as { busy: bigint };
      if (processBusy.busy === 1n) {
        return { busy: true, leaseHostBootId: null };
      }
      options.markCleanTerminalProcessLink?.(cacheKey);
    }
    return { busy: false, leaseHostBootId: null };
  };
}

export function createConversationRuntimeWorkProbe(
  database: Database.Database,
  options: ConversationRuntimeWorkProbeOptions = {}
): (conversationId: string) => boolean {
  const probe = createConversationRuntimeWorkStatusProbe(database, options);
  return (conversationId) => probe(conversationId).busy;
}
