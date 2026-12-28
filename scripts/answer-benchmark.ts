import { readFile, writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { readAnswerRows, runAnswers } from "./benchmark/longmemeval-answers.js"
import { buildAnswerReport } from "./benchmark/longmemeval-answers-report.js"
import { OFFICIAL_LONGMEMEVAL_S_CASE_COUNT } from "./benchmark/longmemeval-official-qa.js"

// Answers and grades the texts saved by `run-benchmark.ts --bundle`.
// The key comes from OPENSCALE_API_KEY.
const { values } = parseArgs({
	options: {
		contexts: { type: "string" },
		dataset: { type: "string" },
		out: { type: "string" },
		questions: { type: "string" },
		used: { type: "string" },
		report: { type: "string" },
	},
})
const readIds = async (file: string) =>
	JSON.parse(await readFile(file, "utf8")) as string[]

const apiKey = process.env.OPENSCALE_API_KEY
if (!values.contexts || !values.dataset || !values.out || !apiKey) {
	throw new Error("needs --contexts, --dataset, --out and OPENSCALE_API_KEY")
}
if (values.report && (!values.used || values.questions)) {
	throw new Error("--report needs --used, and all 500 questions")
}
const { done, failed } = await runAnswers({
	contextsPath: values.contexts,
	datasetPath: values.dataset,
	outputPath: values.out,
	apiKey,
	...(values.questions ? { questionIds: await readIds(values.questions) } : {}),
	concurrency: 32,
	// The service allows 100.
	requestsPerMinute: 90,
})
for (const failure of failed) console.error(failure)
console.log(`graded ${done}, failed ${failed.length}`)
if (failed.length > 0) process.exit(1)
if (values.report && values.used) {
	const rows = [...(await readAnswerRows(values.out)).values()]
	await writeFile(
		values.report,
		buildAnswerReport({
			rows,
			questions: OFFICIAL_LONGMEMEVAL_S_CASE_COUNT,
			usedIds: await readIds(values.used),
		}),
	)
}
