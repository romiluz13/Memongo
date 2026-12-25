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

const EMPTY_VALUE = /^(?:it|that|this|them|these|those|yes|no|so|not)$/i

/** A captured value worth storing: not only punctuation, a pronoun or a yes. */
export function saysSomething(value: string): boolean {
	const words = value.match(/[\p{L}\p{N}]+/gu) ?? []
	return words.length > 1 || (words.length === 1 && !EMPTY_VALUE.test(words[0]))
}

// A cut fact is worse than a long one, so a period ends a sentence only before a
// capital or a letter without case, and not after an abbreviation, an initial or
// a list number. A line that ends in a colon goes on. The lookbehind is bounded to
// stay linear over long blank runs.
const SENTENCE_BREAK =
	/(?<=[!?])\s+|(?<=\.)(?<!(?<![\p{L}\p{N}'’])(?:\p{L}|[Mm]rs?|[Mm]s|[Dd]r|[Pp]rof|[Ss]t|[Mm]t|[Jj]r|[Ss]r|[Nn]o|[Ii]nc|[Ll]td|[Cc]o|[Cc]orp|[Vv]s|[Ee]tc|[Aa]pprox)\.)(?<!(?:^|\n)[ \t]*\d{1,3}\.)\s+(?=["'“‘([]{0,3}[\p{Lu}\p{Lo}])|(?<!:[ \t\r\n]{0,8})\n+/u

// Judged at the first sentence mark: text left unsplit may carry a later question.
export function opensWithQuestion(text: string): boolean {
	return /^[^.!?\n]*\?/.test(text)
}

export function splitStatements(text: string): string[] {
	return text
		.split(SENTENCE_BREAK)
		.map((part) => part.replace(/\s+/g, " ").trim())
		.filter(Boolean)
}
