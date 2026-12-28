import {
	type AnswerRow,
	type Arm,
	CONTENT_TRIES,
} from "./longmemeval-answers.js"
import {
	isOfficialAbstentionQuestion,
	OFFICIAL_QA_QUESTION_TYPE_ORDER,
} from "./longmemeval-official-qa.js"
import { exactMcNemar } from "./paired-inference.js"

export const DEEPSEEK_DISCLAIMER =
	"> **Disclaimer:** Answers and grades in this test come from DeepSeek models (DeepSeek V4.1 Flash), served by OpenScale, not from OpenAI models. The official LongMemEval grader is OpenAI's gpt-4o-2024-08-06, so these are not official LongMemEval scores and must not be compared directly with scores that other products publish."

const ARMS: Arm[] = ["bundle", "vector", "history"]
const ARM_NAMES: Record<Arm, string> = {
	bundle: "Memongo",
	vector: "plain vector search",
	history: "the whole history",
}

const ONE_MODEL =
	"The same model answered and graded. These are its grades, before the blind regrade."

const percent = (value: number) => `${(100 * value).toFixed(1)}%`

/** Wilson score interval, 95%. */
function wilson(correct: number, n: number): string {
	const z = 1.959964
	const p = correct / n
	const middle = (p + (z * z) / (2 * n)) / (1 + (z * z) / n)
	const half =
		(z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) /
		(1 + (z * z) / n)
	return `${percent(middle - half)} to ${percent(middle + half)}`
}

type Verdicts = Map<string, Record<Arm, boolean>>

function pair(verdicts: Verdicts, other: Arm) {
	const all = [...verdicts.values()]
	const { gains, losses, pTwoSided } = exactMcNemar(
		all.filter((v) => v.bundle && !v[other]).length,
		all.filter((v) => !v.bundle && v[other]).length,
	)
	const difference = (gains - losses) / all.length
	const half =
		(1.959964 *
			Math.sqrt(gains + losses - (gains - losses) ** 2 / all.length)) /
		all.length
	return { gains, losses, pTwoSided, difference, half }
}

function section(title: string, verdicts: Verdicts): string[] {
	const n = verdicts.size
	const all = [...verdicts.values()]
	return [
		`## ${title} (${n})`,
		"",
		ONE_MODEL,
		"",
		"| Arm | Correct | Accuracy | 95% interval |",
		"| --- | --- | --- | --- |",
		...ARMS.map((arm) => {
			const correct = all.filter((v) => v[arm]).length
			return `| ${ARM_NAMES[arm]} | ${correct} | ${percent(correct / n)} | ${wilson(correct, n)} |`
		}),
		"",
		...(["vector", "history"] as const).map((other) => {
			const { gains, losses, pTwoSided, difference, half } = pair(
				verdicts,
				other,
			)
			return `- Memongo against ${ARM_NAMES[other]}: ${gains} wins, ${losses} losses, p ${pTwoSided < 0.0001 ? "< 0.0001" : `= ${pTwoSided.toFixed(4)}`}; difference ${(100 * difference).toFixed(1)} points (95% ${(100 * (difference - half)).toFixed(1)} to ${(100 * (difference + half)).toFixed(1)})`
		}),
		"",
	]
}

/** The rule fixed before the run: p < 0.05 on all; to beat, the unused must agree. */
function conclusion(all: Verdicts, unused: Verdicts, other: Arm): string {
	const whole = pair(all, other)
	const fresh = pair(unused, other)
	const name = ARM_NAMES[other]
	if (whole.pTwoSided < 0.05) {
		if (whole.gains > whole.losses && fresh.gains > fresh.losses)
			return `Memongo beats ${name}.`
		if (whole.gains < whole.losses) return `Memongo loses to ${name}.`
	}
	return `Memongo ties with ${name}.`
}

export function buildAnswerReport(params: {
	rows: AnswerRow[]
	questions: number
	usedIds: string[]
}): string {
	const graded = params.rows.filter((row) => row.correct !== undefined)
	const expected = params.questions * ARMS.length
	const verdicts: Verdicts = new Map()
	const types = new Map<string, string>()
	for (const row of graded) {
		const entry = verdicts.get(row.questionId) ?? ({} as Record<Arm, boolean>)
		entry[row.arm] = row.correct!
		verdicts.set(row.questionId, entry)
		types.set(row.questionId, row.questionType)
	}
	if (graded.length !== expected || verdicts.size !== params.questions) {
		throw new Error(
			`the run is not complete: ${graded.length} of ${expected} answers graded`,
		)
	}
	const only = (keep: (id: string) => boolean): Verdicts =>
		new Map([...verdicts].filter(([id]) => keep(id)))
	const used = new Set(params.usedIds)
	const unused = only((id) => !used.has(id))
	if (unused.size === 0) throw new Error("no unused questions to report")
	const groups: Array<[string, Verdicts]> = [
		...OFFICIAL_QA_QUESTION_TYPE_ORDER.map((type): [string, Verdicts] => [
			type,
			only((id) => types.get(id) === type && !isOfficialAbstentionQuestion(id)),
		]),
		["no answer exists", only(isOfficialAbstentionQuestion)],
	]
	const perArm = (rows: AnswerRow[]) =>
		ARMS.map(
			(arm) =>
				`${ARM_NAMES[arm]} ${rows.filter((row) => row.arm === arm).length}`,
		).join(", ")
	const unanswered = graded.filter((row) => row.answer === null)
	const unclear = graded.filter(
		(row) =>
			row.judgeReply !== undefined &&
			!/^(yes|no)[.!]?$/i.test(row.judgeReply.trim()),
	)
	return [
		"# Memongo on LongMemEval-S, answered and graded by DeepSeek",
		"",
		ONE_MODEL,
		"",
		...(["vector", "history"] as const).map(
			(other) => `- ${conclusion(verdicts, unused, other)}`,
		),
		"",
		...section("All questions", verdicts),
		...section("Not used while building", unused),
		"## By question type, correct answers",
		"",
		`| Type | Questions | ${ARMS.map((arm) => ARM_NAMES[arm]).join(" | ")} |`,
		"| --- | --- | --- | --- | --- |",
		...groups
			.filter(([, group]) => group.size > 0)
			.map(
				([name, group]) =>
					`| ${name} | ${group.size} | ${ARMS.map((arm) => [...group.values()].filter((v) => v[arm]).length).join(" | ")} |`,
			),
		"",
		`Replies still unreadable after ${CONTENT_TRIES} tries, or refused by the service, counted as wrong: ${perArm(unanswered)}.`,
		`Grades that were not a plain yes or no: ${perArm(unclear)}.`,
		"",
		DEEPSEEK_DISCLAIMER,
		"",
	].join("\n")
}
