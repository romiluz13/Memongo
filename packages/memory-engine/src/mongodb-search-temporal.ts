/** Which queries the conversation-evidence lane runs for. */

import { RECOMMENDATION_MEMORY_QUERY_RE } from "./mongodb-search-ranking.js"

const CONVERSATION_EVIDENCE_QUERY_RE =
	/\b(?:previous conversation|earlier conversation|past conversation|last conversation|we discussed|we talked|i said|i told you|did i|did we|have i|have we|how many|remind me|appointments?)\b/i

export function isConversationEvidenceQuery(query: string): boolean {
	return (
		CONVERSATION_EVIDENCE_QUERY_RE.test(query) ||
		RECOMMENDATION_MEMORY_QUERY_RE.test(query)
	)
}
