// MongoDB rejects a $search query past 1,024 clauses, one per token, and pasted
// text can run for thousands of words without a sentence end.
const MAX_STATEMENT_CHARS = 700

export function clipStatement(text: string): string {
	return text.length <= MAX_STATEMENT_CHARS
		? text
		: text
				.slice(0, MAX_STATEMENT_CHARS)
				.replace(/(?:\s+\S*|[\uD800-\uDBFF])$/, "")
}

/** A captured value worth storing: two words or more, not only digits. */
export function saysSomething(value: string): boolean {
	const words = value.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word))
	return words.length >= 2 && /\p{L}/u.test(value)
}

// A common abbreviation or a list number does not end a sentence.
const SENTENCE_BREAK =
	/(?<!\b(?:e\.g|i\.e|vs|mr|mrs|ms|dr|prof)\.)(?<!(?:^|\n)[ \t]*\d{1,3}\.)(?<=[.!?])\s+|\n+/i

export function splitStatements(text: string): string[] {
	return text
		.split(SENTENCE_BREAK)
		.map((part) => part.replace(/\s+/g, " ").trim())
		.filter(Boolean)
}
