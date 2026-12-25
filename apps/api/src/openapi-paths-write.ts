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
import {
	AGENT_ID_FIELD_DESCRIPTION,
	SCOPE_FIELD_DESCRIPTION,
	SCOPE_REF_FIELD_DESCRIPTION,
} from "@memongo/lib"
import {
	memoryScopeEnum,
	IDEMPOTENCY_KEY_FIELD_DESCRIPTION,
	IDEMPOTENCY_KEY_HEADER_PARAMETER,
	EXPIRES_AT_FIELD_DESCRIPTION,
	searchBarrierRequestSchema,
	searchBarrierResultSchema,
} from "./openapi-schemas.js"

export const writePaths = {
	"/v1/add": {
		post: {
			summary: "Append a user message to conversational memory",
			parameters: [IDEMPOTENCY_KEY_HEADER_PARAMETER],
			requestBody: {
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["content"],
							properties: {
								content: { type: "string" },
								agentId: { type: "string" },
								sessionId: {
									type: "string",
									description:
										"Optional session identifier for this memory write.",
								},
								containerTag: {
									type: "string",
									deprecated: true,
									description: "Deprecated compatibility alias for sessionId.",
								},
								scope: {
									type: "string",
									enum: memoryScopeEnum,
									description: SCOPE_FIELD_DESCRIPTION,
								},
								scopeRef: {
									type: "string",
									description: SCOPE_REF_FIELD_DESCRIPTION,
								},
								metadata: {
									type: "object",
									description:
										"Optional metadata stored verbatim with the event (query-operator keys are rejected).",
								},
								customId: {
									type: "string",
									description: IDEMPOTENCY_KEY_FIELD_DESCRIPTION,
								},
								expiresAt: {
									type: "string",
									format: "date-time",
									description: EXPIRES_AT_FIELD_DESCRIPTION,
								},
								searchBarrier: searchBarrierRequestSchema,
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description:
						"Event id; a barrier write also carries its searchBarrier outcome",
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: { searchBarrier: searchBarrierResultSchema },
							},
						},
					},
				},
				"429": {
					description:
						"Per-agent write queue full; nothing written; retry later",
				},
			},
		},
	},
	"/v1/write-event": {
		post: {
			summary: "Write conversation event (any role)",
			parameters: [IDEMPOTENCY_KEY_HEADER_PARAMETER],
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["role", "body"],
							properties: {
								role: {
									type: "string",
									enum: ["user", "assistant", "system", "tool"],
								},
								body: { type: "string", minLength: 1 },
								agentId: { type: "string" },
								sessionId: { type: "string" },
								scope: {
									type: "string",
									enum: memoryScopeEnum,
								},
								scopeRef: { type: "string" },
								timestamp: { type: "string", format: "date-time" },
								validAt: {
									type: "string",
									format: "date-time",
									description:
										"When the event became valid; defaults to timestamp.",
								},
								invalidAt: {
									type: "string",
									format: "date-time",
									description:
										"When the event stopped being valid; omitted means still valid.",
								},
								metadata: { type: "object" },
								customId: {
									type: "string",
									description: IDEMPOTENCY_KEY_FIELD_DESCRIPTION,
								},
								expiresAt: {
									type: "string",
									format: "date-time",
									description: EXPIRES_AT_FIELD_DESCRIPTION,
								},
								searchBarrier: searchBarrierRequestSchema,
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description:
						"Event id; a barrier write also carries its searchBarrier outcome",
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: { searchBarrier: searchBarrierResultSchema },
							},
						},
					},
				},
				"429": {
					description:
						"Per-agent write queue full; nothing written; retry later",
				},
			},
		},
	},
	"/v1/write-events": {
		post: {
			summary:
				"Write a batch of conversation events (P3.9) with per-item receipts",
			description:
				"Bulk variant of /v1/write-event: one request writes up to 500 events through an amortized insertMany/bulkWrite path. Per-item idempotency keys (customId) follow the same IETF/Stripe semantics as the single write — a replayed item returns its original receipt, a key reused with a different payload yields a per-item IDEMPOTENCY_CONFLICT entry, and a per-item validation or idempotency failure returns its receipt instead of failing the batch. Operation-wide failures take the other path: an active erasure gate rejects the whole write with 409 ERASURE_GATE_CONFLICT, a saturated per-agent write queue rejects the whole request with 429 WRITE_QUEUE_FULL, and unexpected infrastructure errors reject it with a 500 error envelope — none returns receipts.",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["events"],
							properties: {
								events: {
									type: "array",
									minItems: 1,
									maxItems: 500,
									items: {
										type: "object",
										required: ["role", "body"],
										properties: {
											role: {
												type: "string",
												enum: ["user", "assistant", "system", "tool"],
											},
											body: { type: "string", minLength: 1 },
											sessionId: { type: "string" },
											scope: {
												type: "string",
												enum: memoryScopeEnum,
											},
											scopeRef: { type: "string" },
											timestamp: { type: "string", format: "date-time" },
											validAt: { type: "string", format: "date-time" },
											invalidAt: { type: "string", format: "date-time" },
											metadata: { type: "object" },
											customId: {
												type: "string",
												description:
													"Per-item idempotency key (same semantics as the Idempotency-Key header on /v1/write-event).",
											},
											expiresAt: {
												type: "string",
												format: "date-time",
												description:
													"Per-item TTL instant; an invalid or past value fails only this item with a VALIDATION_ERROR receipt.",
											},
										},
									},
								},
								agentId: { type: "string" },
								sessionId: {
									type: "string",
									description: "Default sessionId for items that omit one.",
								},
								scope: {
									type: "string",
									enum: memoryScopeEnum,
									description: SCOPE_FIELD_DESCRIPTION,
								},
								scopeRef: {
									type: "string",
									description: SCOPE_REF_FIELD_DESCRIPTION,
								},
							},
						},
					},
				},
			},
			responses: {
				"429": {
					description:
						"Per-agent write queue full; whole request rejected with nothing written and no receipts, including per-item validation receipts; retry later",
				},
				"200": {
					description:
						"Per-item receipts mirroring the single-write receipt shape",
				},
			},
		},
	},
	"/v1/extract": {
		post: {
			summary: "Schedule background extraction for one canonical event",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["eventId"],
							properties: {
								eventId: { type: "string", minLength: 1 },
								agentId: { type: "string" },
								scope: {
									type: "string",
									enum: memoryScopeEnum,
									description: SCOPE_FIELD_DESCRIPTION,
								},
								scopeRef: {
									type: "string",
									description: SCOPE_REF_FIELD_DESCRIPTION,
								},
							},
						},
					},
				},
			},
			responses: { "202": { description: "Extraction scheduled" } },
		},
	},
	"/v1/write-structured": {
		post: {
			summary: "Structured memory write",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["entry"],
							properties: {
								entry: {
									type: "object",
									description:
										"Structured memory entry to upsert (type, key, value, plus optional fields such as context, confidence, tags, salience, temporalScope).",
									properties: {
										validFrom: {
											type: "string",
											description:
												"Valid-time start as a parseable ISO timestamp with Z or a numeric UTC offset. Colonless offsets are also accepted. Past timestamps are allowed.",
										},
										validTo: {
											type: "string",
											description:
												"Valid-time end as a parseable ISO timestamp with Z or a numeric UTC offset. Colonless offsets are also accepted; this field does not set TTL expiry.",
										},
										lastConfirmedAt: {
											type: "string",
											description:
												"Confirmation time as a parseable ISO timestamp with Z or a numeric UTC offset. Colonless offsets are also accepted.",
										},
										expiresAt: {
											type: "string",
											format: "date-time",
											description: EXPIRES_AT_FIELD_DESCRIPTION,
										},
									},
								},
								agentId: {
									type: "string",
									description: AGENT_ID_FIELD_DESCRIPTION,
								},
								scope: {
									type: "string",
									enum: memoryScopeEnum,
									description: SCOPE_FIELD_DESCRIPTION,
								},
								scopeRef: {
									type: "string",
									description: SCOPE_REF_FIELD_DESCRIPTION,
								},
								searchBarrier: searchBarrierRequestSchema,
							},
						},
					},
				},
			},
			responses: {
				"409": {
					description:
						"STRUCTURED_MEMORY_REVISION_CONFLICT: concurrent structured revision conflict; fetch current state before retrying",
				},
				"200": {
					description:
						"Upsert result; a barrier write also carries its searchBarrier outcome. historyOnly is true when the value was older than the current one: it was filed in history and the current value did not change.",
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: {
									historyOnly: { type: "boolean" },
									searchBarrier: searchBarrierResultSchema,
								},
							},
						},
					},
				},
				"202": {
					description:
						"Accepted but quarantined (C-008): injection-likely entry is held in memory_quarantine pending human review; body carries quarantined=true, id (quarantine id) and matchedPatterns",
				},
			},
		},
	},
	"/v1/write-procedure": {
		post: {
			summary: "Upsert procedure",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["entry"],
							properties: {
								entry: {
									type: "object",
									description: "Procedure memory entry to upsert.",
								},
								agentId: {
									type: "string",
									description: AGENT_ID_FIELD_DESCRIPTION,
								},
								scope: {
									type: "string",
									enum: memoryScopeEnum,
									description: SCOPE_FIELD_DESCRIPTION,
								},
								scopeRef: {
									type: "string",
									description: SCOPE_REF_FIELD_DESCRIPTION,
								},
								searchBarrier: searchBarrierRequestSchema,
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description:
						"Upsert result; a barrier write also carries its searchBarrier outcome",
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: { searchBarrier: searchBarrierResultSchema },
							},
						},
					},
				},
			},
		},
	},
} as const
