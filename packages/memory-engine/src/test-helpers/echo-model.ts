import type { EnrichmentProvider } from "../mongodb-llm-enrichment.js"

/** The answer to an extraction prompt: the transcript, as one fact. */
export function echoExtraction(
	messages: Array<{ content: string }>,
): { content: string } | undefined {
	const transcript = /<transcript>\n([\s\S]*)\n<\/transcript>/.exec(
		messages.at(-1)?.content ?? "",
	)?.[1]
	return transcript === undefined
		? undefined
		: { content: JSON.stringify({ facts: [transcript] }) }
}

/** A model that states each user message back and infers nothing. */
export const echoModel: EnrichmentProvider = {
	name: "echo",
	chatCompletion: async ({ messages }) =>
		echoExtraction(messages) ?? { content: JSON.stringify({ facts: [] }) },
}
