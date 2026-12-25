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

// A cut fact and an unrelated sentence stored with it are both wrong, so the words
// on both sides of a "." or "!" are read. In order, the pattern below:
// - always splits at "?", and at "!" when no capital follows
// - never splits after a title or abbreviation, an initial or a list number
// - splits before a common sentence opener ("Will" and "May" are left out because
//   they are also names)
// - splits before any other capital or caseless letter, unless the word before is
//   a capitalized one of up to 5 letters, which may be part of a name ("Gen.",
//   "Ave.", "Yahoo!")
// - splits at line breaks, but not after a colon; that lookbehind is bounded to
//   stay linear over long blank runs
const SENTENCE_BREAK =
	/(?<=\?)\s+|(?<=!)(?!\s+["'“‘([]{0,3}\p{Lu})\s+|(?<=[.!])(?<!(?<![\p{L}\p{N}'’])(?:\p{L}|[Mm]rs?|[Mm]s|[Dd]r|[Pp]rof|[Ss]t|[Mm]t|[Jj]r|[Ss]r|[Nn]o|[Ii]nc|[Ll]td|[Cc]o|[Cc]orp|[Vv]s|[Ee]tc|[Aa]pprox|apt|appt|dept|mgr|esp|tel|ext|ave|blvd|rd)\.)(?<!(?:^|\n)[ \t]*\d{1,3}\.)(?:(?=\s+["'“‘([]{0,3}(?:A|An|The|This|That|These|Those|Some|All|Each|Every|Another|I|It|Its|We|You|He|She|They|My|Our|Your|His|Her|Their|There|Here|And|But|Or|So|Also|Then|Now|If|When|While|Because|Since|After|Before|However|Although|Anyway|Actually|Please|Thanks|Thank|Otherwise|Finally|For|In|On|At|With|From|What|How|Why|Where|Who|Which|Can|Could|Would|Should|Do|Does|Did|Is|Are|Am|Was|Were|Have|Has|Help|Give|Tell|Show|Find|Write|Make|Book|Suggest|Recommend|Let|Remind)(?![\p{L}\p{N}]))|(?<!(?<![\p{L}\p{N}'’])\p{Lu}\p{L}{0,4}[.!])(?=\s+["'“‘([]{0,3}[\p{Lu}\p{Lo}]))\s+|(?<!:[ \t\r\n]{0,8})\n+/u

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
