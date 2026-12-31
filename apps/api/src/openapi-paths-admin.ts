/**
 * OpenAPI 3.0 document for the Memongo HTTP API.
 * Keep this aligned with the supported route contract in `routes/v1.ts`.
 *
 * P2.2: shared fragments derive from the single contract source in
 * @memongo/lib (canonical scope enum, ApiError envelope, bearer scheme,
 * route table). `withContractConformance` below fills every contract
 * route's error responses with the ApiError $ref so error bodies cannot
 * drift, and apps/api/src/contract-conformance.test.ts fails CI when the
 * hand-written paths and the live router disagree.
 */
import { AGENT_ID_FIELD_DESCRIPTION } from "@memongo/lib"
import { memoryScopeEnum } from "./openapi-schemas.js"
import {
	searchFailureResponses,
	searchOutcomesSchema,
} from "./openapi-paths-search.js"

export const adminPaths = {
	"/v1/admin/relevance/explain": {
		post: {
			summary: "Relevance explain (diagnostic)",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["query"],
							properties: {
								query: { type: "string", minLength: 1 },
								agentId: {
									type: "string",
									description: AGENT_ID_FIELD_DESCRIPTION,
								},
								sourceScope: {
									type: "string",
									enum: ["all", "memory", "kb", "structured"],
								},
								sessionKey: { type: "string" },
								maxResults: { type: "integer", minimum: 1 },
								minScore: { type: "number", minimum: 0 },
								deep: { type: "boolean" },
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description:
						"Explain payload. `health` is `insufficient-data` when any lane failed or was budget-denied (failed lanes are not a relevance verdict); the lane rows are in `outcomes`. `persistFailure` is set, and `runId` absent, when the diagnostic run could not be stored.",
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: {
									runId: { type: "string" },
									persistFailure: {
										type: "object",
										properties: {
											reason: {
												type: "string",
												enum: [
													"lane-unavailable",
													"index-missing",
													"index-not-ready",
													"query-timeout",
													"dependency-unavailable",
													"query-error",
													"internal-error",
													"erasure-in-progress",
												],
											},
										},
									},
									outcomes: searchOutcomesSchema,
								},
							},
						},
					},
				},
				...searchFailureResponses,
			},
		},
	},
	"/v1/admin/relevance/report": {
		get: {
			summary: "Relevance report",
			parameters: [
				{
					name: "windowMs",
					in: "query",
					required: false,
					schema: { type: "number" },
					description:
						"Rolling window in milliseconds. Non-finite values are ignored.",
				},
			],
			responses: { "200": { description: "Report" } },
		},
	},
	"/v1/admin/relevance/sample-rate": {
		get: {
			summary: "Relevance sampling state",
			responses: { "200": { description: "Sample rate" } },
		},
	},
	"/v1/admin/access-trends": {
		get: {
			summary:
				"Rolling 7-day access trends from the access_events time series collection",
			parameters: [
				{ name: "agentId", in: "query", schema: { type: "string" } },
				{
					name: "collection",
					in: "query",
					schema: {
						type: "string",
						enum: [
							"events",
							"structured_mem",
							"procedures",
							"episodes",
							"entities",
							"relations",
						],
					},
				},
				{
					name: "memoryIds",
					in: "query",
					schema: {
						type: "string",
						description: "Comma-separated canonical memory ids",
					},
				},
				{
					name: "windowDays",
					in: "query",
					schema: { type: "integer", minimum: 1 },
				},
				{
					name: "limit",
					in: "query",
					schema: { type: "integer", minimum: 1, maximum: 100 },
				},
			],
			responses: { "200": { description: "Access trend points" } },
		},
	},
	"/v1/admin/traces": {
		get: {
			summary: "List recent recall traces",
			parameters: [
				{ name: "agentId", in: "query", schema: { type: "string" } },
				{
					name: "limit",
					in: "query",
					schema: { type: "integer", minimum: 1, maximum: 100 },
				},
			],
			responses: { "200": { description: "Recall trace list" } },
		},
	},
	"/v1/admin/traces/{traceId}": {
		get: {
			summary: "Get one recall trace by traceId",
			parameters: [
				{
					name: "traceId",
					in: "path",
					required: true,
					schema: { type: "string", minLength: 1 },
				},
				{ name: "agentId", in: "query", schema: { type: "string" } },
			],
			responses: {
				"200": { description: "Recall trace" },
				"404": { description: "Trace not found" },
			},
		},
	},
	"/v1/admin/erase": {
		post: {
			summary:
				"Irreversibly erase every collection entry for one agent (tenant erasure)",
			description:
				'Deletes all tenant data across every collection that stores agent data and returns a per-collection receipt. Requires an explicit nonblank agentId in the body, query, or a supported nested identity container; environment/default targets are never selected. Requires the literal confirmation string and the global admin token; scoped API keys are rejected. An optional recovery:"takeover" deliberately replaces a paused live erasure owner (the observed owner of an erasing gate, which may still be live or paused) and never begins a fresh erase; it conflicts on an open or absent gate or a raced finalize. An ordinary erase starts on an open or absent gate; an active erasure yields a typed 409 gate conflict.',
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["confirm"],
							properties: {
								confirm: {
									type: "string",
									enum: ["erase"],
									description: "Typed confirmation; anything else is a 400",
								},
								agentId: {
									type: "string",
									description:
										"Explicit agent to erase; provide here, in the agentId query parameter, or a supported nested identity container. No environment/default target.",
								},
								recovery: {
									type: "string",
									enum: ["takeover"],
									description:
										'Typed recovery option; the literal string "takeover" replaces the observed owner of an erasing gate, possibly still live or paused, and never begins a fresh erase; it conflicts on an open or absent gate or a raced finalize. Any other value is a 400.',
								},
							},
						},
					},
				},
			},
			responses: {
				"200": { description: "Per-collection tenant erasure receipt" },
				"400": {
					description: "Invalid confirm or recovery value, or missing agentId",
				},
				"409": {
					description:
						'Erasure gate conflict: the typed 409 carries the ERASURE_GATE_CONFLICT code and the agentId, never a gate snapshot. An ordinary request conflicts with an active erasure; recovery:"takeover" replaces the observed owner of an erasing gate and conflicts on an open or absent gate or a raced finalize (the original owner may have finalized before the takeover landed).',
				},
			},
		},
	},
	"/v1/admin/erase-user": {
		post: {
			summary: "Irreversibly delete everything held for one user of an agent",
			description:
				"Deletes every row the agent holds under scopeRef user:<userId>; the agent's other users keep their data and keep working. The answer lists a receipt per collection, and notReached says what this erase cannot delete, such as rows written under a shared scope. status is \"partial\" when something is left: call again. A request of another user of the same agent that is in flight when the erase finishes can get one 409. A running import from a file is not stopped, so stop the user's writes and imports first. All three fields are required and no default agent is used. Requires the global admin token; scoped API keys are rejected.",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["confirm", "agentId", "userId"],
							properties: {
								confirm: {
									type: "string",
									enum: ["erase-user"],
									description: "Typed confirmation; anything else is a 400",
								},
								agentId: {
									type: "string",
									description: "The agent that holds the user's memory",
								},
								userId: {
									oneOf: [{ type: "string" }, { type: "integer" }],
									description: "The user to delete",
								},
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description:
						"agentId, userId, status, receipts, remaining, mutationId, notReached and completedAt",
				},
				"400": { description: "Missing or invalid confirm, agentId or userId" },
				"409": {
					description:
						"An erase of the whole agent holds the gate: ERASURE_GATE_CONFLICT with the agentId",
				},
				"500": { description: "ERASE_USER_FAILED: call again" },
			},
		},
	},
	"/v1/admin/quarantine": {
		get: {
			summary: "List quarantined memories awaiting review (oldest first)",
			description:
				"Returns the injection-classified memories held for review, oldest first, with the matched patterns and decision metadata. kind is procedure or kb-document; an entry without one is a fact. content holds every field to review; a long document is cut, with truncated=true, unless quarantineId selects it. Admin-only: scoped and agent-scoped API keys are rejected, because quarantined payloads must not flow back to agent credentials.",
			parameters: [
				{
					name: "scope",
					in: "query",
					required: true,
					description: "Tenant scope whose quarantine queue is listed.",
					schema: { type: "string", enum: memoryScopeEnum },
				},
				{
					name: "scopeRef",
					in: "query",
					required: true,
					description:
						"Tenant scope reference whose quarantine queue is listed.",
					schema: { type: "string" },
				},
				{ name: "agentId", in: "query", schema: { type: "string" } },
				{
					name: "status",
					in: "query",
					description:
						"Filter by review state; omit to list every entry including the decided history",
					schema: {
						type: "string",
						enum: ["pending-review", "promoting", "promoted", "rejected"],
					},
				},
				{
					name: "quarantineId",
					in: "query",
					description: "Return only this entry, with its text in full",
					schema: { type: "string" },
				},
				{
					name: "limit",
					in: "query",
					schema: { type: "integer", minimum: 1, maximum: 100 },
				},
			],
			responses: {
				"200": { description: "Quarantine review queue" },
				"400": { description: "Invalid quarantine status filter" },
			},
		},
	},
	"/v1/admin/quarantine/promote": {
		post: {
			summary:
				"Overrule the injection classifier and store a quarantined fact, procedure or knowledge base document",
			description:
				"Writes the fact, procedure or document the quarantine row holds, or else the quarantined text verbatim as one fact, with provenance back to the quarantine row. The decision (reviewer, notes, timestamp) is recorded on the row and in the mutation audit log. Admin-only: scoped and agent-scoped API keys are rejected.",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["quarantineId"],
							properties: {
								quarantineId: {
									type: "string",
									minLength: 1,
									description: "The quarantine entry to approve",
								},
								agentId: {
									type: "string",
									description: AGENT_ID_FIELD_DESCRIPTION,
								},
								reviewerId: {
									type: "string",
									description: "Who reviewed the entry",
								},
								reviewNotes: {
									type: "string",
									description: "Why the decision was made",
								},
							},
						},
					},
				},
			},
			responses: {
				"404": { description: "Quarantine entry not found" },
				"409": {
					description:
						"Quarantine entry was reviewed or is being reviewed, or the stored procedure or document changed after this version was held; refresh its state before deciding again. Also when another agent owns the stored document; reject the entry then",
				},
				"200": {
					description:
						"Review receipt with the written memory and mutation ids. historyOnly is true when the approved statement was older than the current value: it was filed in history and the current value did not change.",
				},
			},
		},
	},
	"/v1/admin/quarantine/reject": {
		post: {
			summary:
				"Discard a quarantined memory (kept as audit trail; only unreviewed entries expire)",
			description:
				"Flips the entry to rejected and records the decision (reviewer, notes, timestamp) on the row and in the mutation audit log. The row itself is kept as durable audit trail; the retention TTL only removes entries still pending review. Admin-only: scoped and agent-scoped API keys are rejected.",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["quarantineId"],
							properties: {
								quarantineId: {
									type: "string",
									minLength: 1,
									description: "The quarantine entry to reject",
								},
								agentId: {
									type: "string",
									description: AGENT_ID_FIELD_DESCRIPTION,
								},
								reviewerId: {
									type: "string",
									description: "Who reviewed the entry",
								},
								reviewNotes: {
									type: "string",
									description: "Why the decision was made",
								},
							},
						},
					},
				},
			},
			responses: {
				"404": { description: "Quarantine entry not found" },
				"409": {
					description:
						"Quarantine entry was reviewed or is being reviewed; refresh its state before deciding again",
				},
				"200": { description: "Review receipt with the mutation audit id" },
			},
		},
	},
	"/v1/admin/access-summaries": {
		get: {
			summary:
				"Aggregate access counts and last-access timestamps from the access_events time series collection",
			parameters: [
				{ name: "agentId", in: "query", schema: { type: "string" } },
				{
					name: "collection",
					in: "query",
					required: true,
					schema: {
						type: "string",
						enum: [
							"events",
							"structured_mem",
							"procedures",
							"episodes",
							"entities",
							"relations",
						],
					},
				},
				{
					name: "memoryIds",
					in: "query",
					required: true,
					schema: { type: "string" },
				},
				{
					name: "windowDays",
					in: "query",
					schema: { type: "integer", minimum: 1 },
				},
			],
			responses: {
				"200": {
					description: "Access summaries",
					content: {
						"application/json": {
							schema: {
								type: "array",
								items: {
									type: "object",
									properties: {
										collection: { type: "string" },
										memoryId: { type: "string" },
										accessCount: { type: "integer" },
										lastAccessedAt: {
											type: "string",
											format: "date-time",
										},
									},
								},
							},
						},
					},
				},
			},
		},
	},
	"/v1/jobs": {
		get: {
			summary: "List background memory jobs",
			parameters: [
				{ name: "agentId", in: "query", schema: { type: "string" } },
				{
					name: "status",
					in: "query",
					schema: {
						type: "string",
						enum: ["pending", "running", "completed", "failed", "cancelled"],
					},
				},
				{
					name: "jobType",
					in: "query",
					schema: {
						type: "string",
						enum: [
							"consolidation",
							"extraction",
							"import",
							"materialization",
							"enrichment",
						],
					},
				},
				{
					name: "limit",
					in: "query",
					schema: { type: "integer", minimum: 1, maximum: 100 },
				},
			],
			responses: { "200": { description: "Memory job list" } },
		},
	},
	"/v1/jobs/{jobId}": {
		get: {
			summary: "Get one background memory job by jobId",
			parameters: [
				{
					name: "jobId",
					in: "path",
					required: true,
					schema: { type: "string", minLength: 1 },
				},
				{ name: "agentId", in: "query", schema: { type: "string" } },
			],
			responses: {
				"200": { description: "Memory job" },
				"404": { description: "Job not found" },
			},
		},
	},
} as const
