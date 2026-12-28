import { readFile, writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { readAnswerRows, runAnswers } from "./benchmark/longmemeval-answers.js"
import { buildAnswerReport } from "./benchmark/longmemeval-answers-report.js"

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
		concurrency: { type: "string", default: "32" },
		"requests-per-minute": { type: "string", default: "90" },
	},
})
const readIds = async (file: string) =>
	JSON.parse(await readFile(file, "utf8")) as string[]

const apiKey = process.env.OPENSCALE_API_KEY
if (!values.contexts || !values.dataset || !values.out || !apiKey) {
	throw new Error("needs --contexts, --dataset, --out and OPENSCALE_API_KEY")
}
const { done, failed } = await runAnswers({
	contextsPath: values.contexts,
	datasetPath: values.dataset,
	outputPath: values.out,
	apiKey,
	...(values.questions ? { questionIds: await readIds(values.questions) } : {}),
	concurrency: Number(values.concurrency),
	requestsPerMinute: Number(values["requests-per-minute"]),
})
for (const failure of failed) console.error(failure)
console.log(`graded ${done}, failed ${failed.length}`)
if (failed.length > 0) process.exit(1)
if (values.report) {
	const rows = [...(await readAnswerRows(values.out)).values()]
	await writeFile(
		values.report,
		buildAnswerReport({
			rows,
			questions: new Set(rows.map((row) => row.questionId)).size,
			usedIds: values.used ? await readIds(values.used) : [],
		}),
	)
}
