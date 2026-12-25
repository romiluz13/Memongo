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

// Words a new sentence commonly opens with. "Will" and "May" are left out because
// they are also names that follow a title.
const OPENERS =
	"A|An|The|This|That|These|Those|Some|All|Each|Every|Another|I|It|Its|We|You|He|She|They|My|Our|Your|His|Her|Their|There|Here|And|But|Or|So|Also|Then|Now|If|When|While|Because|Since|After|Before|However|Although|Anyway|Actually|Please|Thanks|Thank|Otherwise|Finally|For|In|On|At|With|From|What|How|Why|Where|Who|Which|Can|Could|Would|Should|Do|Does|Did|Is|Are|Am|Was|Were|Have|Has|Help|Give|Tell|Show|Find|Write|Make|Book|Suggest|Recommend|Let|Remind"

// A cut fact is worse than a long one, so where a mark may belong to a word
// (an abbreviation nobody listed, "Yahoo!") the text stays whole.
const SENTENCE_BREAK = new RegExp(
	[
		String.raw`(?<=\?)\s+`,
		String.raw`(?<=!)(?!\s+["'“‘([]{0,3}\p{Lu})\s+`,
		// A period or "!" before an opener, unless it closes an initial or a list number.
		String.raw`(?<=[.!])(?<!(?<![\p{L}\p{N}'’])\p{L}\.)(?<!(?:^|\n)[ \t]*\d{1,3}\.)(?=\s+["'“‘([]{0,3}(?:${OPENERS})(?![\p{L}\p{N}]))\s+`,
		// Scripts without case have no openers to look for.
		String.raw`(?<=\p{Lo}\.)\s+(?=\p{Lo})`,
		// A line that ends in a colon goes on. The lookbehind is bounded to stay
		// linear over long blank runs.
		String.raw`(?<!:[ \t\r\n]{0,8})\n+`,
	].join("|"),
	"u",
)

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
