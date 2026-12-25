import type { EnrichmentProvider } from "../mongodb-llm-enrichment.js"

/** A configured model that infers nothing. */
export const quietModel: EnrichmentProvider = {
	name: "quiet",
	chatCompletion: async () => ({ content: JSON.stringify({ facts: [] }) }),
}
