// A kb_chunks collection double that EVALUATES the fusion aggregate the KB
// lane emits, so a test can assert which chunks the lane returns, not only the
// pipeline it built.
//
// Modeled the way mongot and mongod split the work:
//   - the first stage of each fusion input ($vectorSearch or $search) selects
//     candidates from the INDEXED copy using only its prefilter (the vector
//     `filter`, the compound `filter` equals/in clauses);
//   - every later stage ($match, $limit) runs on the document mongod holds now.
// A document can therefore pass the Search prefilter and still be dropped by
// the hydrated `$match`, which is what the lifecycle re-check relies on.
//
// Not modeled: analyzers, ANN recall. Every candidate scores `score`, unless
// the chunks carry raw scores (`vectorScore`, `textScore`; absent = that input
// does not find the chunk). Then each input ranks and limits by its raw score
// and $scoreFusion is computed the way atlas-local 9.0.9 computes it:
// minMaxScaler gives 0 when max equals min and cancels the weights (it scales
// the weighted score), a missed pipeline counts as 0, and avg divides by the
// number of pipelines.
import type { Collection, Document } from "mongodb"
import { matchesFilter } from "./stateful-mongo-fake.js"

export type KbFusionDouble = {
	collection: Collection
	/** Every pipeline the lane ran, in order. */
	pipelines: Document[][]
	/** Runs after the candidates were chosen and before the fusion result is returned. */
	duringSearch: { hook?: () => void }
}

function prefilterMatches(doc: Document, clause: Document): boolean {
	const equals = clause.equals as { path: string; value: unknown } | undefined
	if (equals) return doc[equals.path] === equals.value
	const inClause = clause.in as { path: string; value: unknown[] } | undefined
	if (inClause) return inClause.value.includes(doc[inClause.path])
	const compound = clause.compound as { filter?: Document[] } | undefined
	if (compound) {
		return (compound.filter ?? []).every((inner) =>
			prefilterMatches(doc, inner),
		)
	}
	throw new Error(
		`kb fusion double: unsupported prefilter ${Object.keys(clause)}`,
	)
}

function evaluate(
	expression: unknown,
	variables: Record<string, number>,
): number {
	if (typeof expression === "number") return expression
	if (typeof expression === "string") {
		const value = variables[expression.slice(2)]
		if (expression.startsWith("$$") && value !== undefined) return value
		throw new Error(`kb fusion double: unknown variable ${expression}`)
	}
	const [[operator, operands]] = Object.entries(expression as Document)
	const values = (operands as unknown[]).map((operand) =>
		evaluate(operand, variables),
	)
	const [first = 0, second = 0, third = 0] = values
	switch (operator) {
		case "$add":
			return values.reduce((sum, value) => sum + value, 0)
		case "$multiply":
			return values.reduce((product, value) => product * value, 1)
		case "$subtract":
			return first - second
		case "$divide":
			return first / second
		case "$gt":
			return first > second ? 1 : 0
		case "$cond":
			return first ? second : third
		default:
			throw new Error(`kb fusion double: unsupported operator ${operator}`)
	}
}

function hasRawScores(doc: Document): boolean {
	return doc.vectorScore !== undefined || doc.textScore !== undefined
}

function chunkKey(doc: Document): string {
	return `${doc.docId}:${doc.path}:${doc.startLine}`
}

function scoreFusion(
	fusion: Document,
	outputs: Record<string, Document[]>,
): Document[] {
	const { normalization } = fusion.input
	const normalized = Object.entries(outputs).map(([name, docs]) => {
		const field = name === "vector" ? "vectorScore" : "textScore"
		const raw = docs.map((doc) => doc[field] as number)
		const min = Math.min(...raw)
		const range = Math.max(...raw) - min
		const normalize = (value: number): number => {
			if (normalization === "none") return value
			if (normalization === "minMaxScaler") {
				return range === 0 ? 0 : (value - min) / range
			}
			throw new Error(`kb fusion double: unsupported ${normalization}`)
		}
		return {
			name,
			scores: new Map(
				docs.map((doc) => [chunkKey(doc), normalize(doc[field] as number)]),
			),
		}
	})
	const { method, expression } = fusion.combination
	const weights =
		normalization === "minMaxScaler" ? {} : (fusion.combination.weights ?? {})
	const union = new Map(
		Object.values(outputs)
			.flat()
			.map((doc) => [chunkKey(doc), doc]),
	)
	return [...union]
		.map(([key, doc]) => {
			const variables = Object.fromEntries(
				normalized.map(({ name, scores }) => [name, scores.get(key) ?? 0]),
			)
			const score =
				method === "expression"
					? evaluate(expression, variables)
					: normalized.reduce(
							(sum, { name }) =>
								sum + (variables[name] ?? 0) * (weights[name] ?? 1),
							0,
						) / normalized.length
			return { ...doc, score }
		})
		.toSorted((a, b) => b.score - a.score)
}

function runInput(chunks: Document[], input: Document[]): Document[] {
	const [searchStage, ...rest] = input
	let candidates: Document[]
	if (searchStage.$vectorSearch) {
		const filter = (searchStage.$vectorSearch.filter ?? {}) as Document
		candidates = chunks.filter((doc) => matchesFilter(doc, filter))
	} else if (searchStage.$search) {
		const filter = (searchStage.$search.compound?.filter ?? []) as Document[]
		candidates = chunks.filter((doc) =>
			filter.every((clause) => prefilterMatches(doc, clause)),
		)
	} else {
		throw new Error("kb fusion double: input must start with a Search stage")
	}
	const field = searchStage.$vectorSearch ? "vectorScore" : "textScore"
	let docs = candidates
	if (chunks.some(hasRawScores)) {
		docs = candidates
			.filter((doc) => doc[field] !== undefined)
			.toSorted((a, b) => b[field] - a[field])
			.slice(0, searchStage.$vectorSearch?.limit ?? candidates.length)
	}
	for (const stage of rest) {
		if (stage.$match) {
			docs = docs.filter((doc) => matchesFilter(doc, stage.$match as Document))
		} else if (stage.$limit !== undefined) {
			docs = docs.slice(0, stage.$limit as number)
		} else {
			throw new Error(
				`kb fusion double: unsupported input stage ${Object.keys(stage)}`,
			)
		}
	}
	return docs
}

export function createKbFusionDouble(
	chunks: Document[],
	options: { score?: number } = {},
): KbFusionDouble {
	const pipelines: Document[][] = []
	const duringSearch: KbFusionDouble["duringSearch"] = {}
	const collection = {
		estimatedDocumentCount: async () => chunks.length,
		aggregate: (pipeline: Document[]) => {
			pipelines.push(pipeline)
			return {
				toArray: async () => {
					const fusion =
						pipeline[0].$scoreFusion ?? pipeline[0].$rankFusion ?? undefined
					if (!fusion) {
						throw new Error("kb fusion double: pipeline has no fusion stage")
					}
					const outputs = Object.fromEntries(
						Object.entries(
							fusion.input.pipelines as Record<string, Document[]>,
						).map(([name, input]) => [name, runInput(chunks, input)]),
					)
					duringSearch.hook?.()
					const limit = (pipeline.find((stage) => stage.$limit !== undefined)
						?.$limit ?? 100) as number
					if (pipeline[0].$scoreFusion && chunks.some(hasRawScores)) {
						return scoreFusion(fusion, outputs).slice(0, limit)
					}
					const merged = new Map(
						Object.values(outputs)
							.flat()
							.map((doc) => [chunkKey(doc), doc]),
					)
					return [...merged.values()]
						.slice(0, limit)
						.map((doc) => ({ ...doc, score: options.score ?? 0.9 }))
				},
			}
		},
	}
	return {
		collection: collection as unknown as Collection,
		pipelines,
		duringSearch,
	}
}
