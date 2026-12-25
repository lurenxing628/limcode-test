import { DOMAIN_REPOSITORIES, type DomainRow } from './repositories';
import { listAllDomainRows } from './repositoryPagination';
import type { RuntimeDatabase } from './runtimeDatabase';

const TURN_INPUT_LINKS_FAST_LIMIT = 256;

/** Input order is the durable Conversation message order, never link ids or timestamps. */
export async function readOrderedTurnInputMessages(
  database: RuntimeDatabase,
  turnId: string,
  knownConversationId?: string
): Promise<Array<{ link: DomainRow; membership: DomainRow }>> {
  const firstQueries = knownConversationId === undefined
    ? [
        DOMAIN_REPOSITORIES.domain('MessageTurnLink').list({
          where: { turn_id: turnId, role: 'input' },
          limit: TURN_INPUT_LINKS_FAST_LIMIT
        }),
        DOMAIN_REPOSITORIES.domain('Turn').get(turnId)
      ]
    : [
        DOMAIN_REPOSITORIES.domain('MessageTurnLink').list({
          where: { turn_id: turnId, role: 'input' },
          limit: TURN_INPUT_LINKS_FAST_LIMIT
        })
      ];
  const first = await database.snapshot(firstQueries);
  const firstLinks = first.snapshot[0];
  if (!Array.isArray(firstLinks)) throw new TypeError(`MessageTurnLink snapshot for Turn ${turnId} is invalid.`);
  const links = firstLinks.length < TURN_INPUT_LINKS_FAST_LIMIT
    ? firstLinks
    : await listAllDomainRows(database, 'MessageTurnLink', { turn_id: turnId, role: 'input' });
  if (links.length === 0) return [];
  let conversationId = knownConversationId;
  if (conversationId === undefined) {
    const turn = first.snapshot[1];
    if (!turn || Array.isArray(turn)) throw new Error(`Input Turn ${turnId} is missing.`);
    conversationId = turn.conversation_id as string;
  }
  const { snapshot } = await database.snapshot(
    links.map(link => DOMAIN_REPOSITORIES.domain('MessagePartOfConversation').list({
      where: { message_id: link.message_id }, limit: 2
    }))
  );
  return links.map((link, index) => {
    const memberships = snapshot[index];
    if (!Array.isArray(memberships) || memberships.length !== 1
      || memberships[0].conversation_id !== conversationId) {
      throw new Error(`Turn ${turnId} input Message conflicts with its Conversation membership.`);
    }
    return { link, membership: memberships[0] };
  }).sort((left, right) => {
    const a = BigInt(left.membership.message_seq as string);
    const b = BigInt(right.membership.message_seq as string);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}
