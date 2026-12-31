import {
	AGENT_ID_FIELD_DESCRIPTION,
	SCOPE_FIELD_DESCRIPTION,
	SCOPE_REF_FIELD_DESCRIPTION,
} from "@memongo/lib"
import {
	memoryScopeEnum,
	actorRoleSchema,
	lifecycleStructuredHandleSchema,
	lifecycleProcedureHandleSchema,
	lifecycleHandleSchema,
	structuredLifecyclePatchSchema,
	procedureLifecyclePatchSchema,
	lifecycleStructuredItemSchema,
	lifecycleProcedureItemSchema,
	lifecycleItemSchema,
	lifecycleHistoryEntrySchema,
} from "./openapi-schemas.js"

const unconfirmedFactSchema = {
	type: "object",
	description:
		"A fact read in one user message that nothing has repeated or confirmed. Send it to /v1/write-structured to keep it, with another value to correct it, or with state invalidated to reject it.",
	required: [
		"agentId",
		"scope",
		"scopeRef",
		"type",
		"key",
		"value",
		"validFrom",
		"sourceEventIds",
	],
	properties: {
		agentId: { type: "string" },
		scope: { type: "string", enum: memoryScopeEnum },
		scopeRef: { type: "string" },
		type: { type: "string", enum: ["fact"] },
		key: { type: "string" },
		value: { type: "string" },
		validFrom: { type: "string", format: "date-time" },
		validTo: { type: "string", format: "date-time" },
		sourceEventIds: { type: "array", items: { type: "string" } },
	},
}

export const lifecyclePaths = {
	"/v1/lifecycle/list": {
		post: {
			summary: "List stored facts, or those still unconfirmed",
			requestBody: {
				required: false,
				content: {
					"application/json": {
						schema: {
							type: "object",
							properties: {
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
								state: {
									type: "string",
									enum: ["active", "unconfirmed"],
									default: "active",
								},
								limit: {
									type: "integer",
									minimum: 1,
									maximum: 100,
									default: 50,
								},
								offset: { type: "integer", minimum: 0, default: 0 },
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description:
						"Newest first. Active: stored facts, each with its handle. Unconfirmed: proposals from the newest 1,000 messages that hold any.",
					content: {
						"application/json": {
							schema: {
								type: "object",
								required: ["items"],
								properties: {
									items: {
										type: "array",
										items: {
											oneOf: [
												lifecycleStructuredItemSchema,
												unconfirmedFactSchema,
											],
										},
									},
								},
							},
						},
					},
				},
				"400": { description: "Validation error" },
				"500": { description: "Lifecycle list failed" },
			},
		},
	},
	"/v1/lifecycle/get": {
		post: {
			summary: "Fetch the current lifecycle item for a stable handle",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["handle"],
							properties: {
								handle: lifecycleHandleSchema,
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description: "Lifecycle item",
					content: {
						"application/json": {
							schema: lifecycleItemSchema,
						},
					},
				},
				"400": { description: "Validation error" },
				"404": { description: "Not found" },
				"500": { description: "Lifecycle read failed" },
			},
		},
	},
	"/v1/lifecycle/update": {
		post: {
			summary: "Update a lifecycle item using a family-aware patch",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["handle", "patch"],
							properties: {
								handle: lifecycleHandleSchema,
								patch: {
									oneOf: [
										structuredLifecyclePatchSchema,
										procedureLifecyclePatchSchema,
									],
									description:
										"Patch shape must match the stable handle family.",
								},
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description: "Updated lifecycle item",
					content: {
						"application/json": {
							schema: lifecycleItemSchema,
						},
					},
				},
				"202": {
					description:
						"Accepted but quarantined (C-008): patch content tripped the injection classifier and is held in memory_quarantine pending review; the canonical document is unchanged; body carries quarantined=true, quarantineId and matchedPatterns",
				},
				"400": { description: "Validation error" },
				"404": { description: "Not found" },
				"409": {
					description:
						"MEMORY_LIFECYCLE_CONFLICT: stale or invalidated handle; STRUCTURED_MEMORY_REVISION_CONFLICT: concurrent structured revision conflict. Fetch current state before retrying",
				},
				"500": { description: "Lifecycle update failed" },
			},
		},
	},
	"/v1/lifecycle/delete": {
		post: {
			summary:
				"Delete a lifecycle item using invalidate-with-history semantics",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["handle"],
							properties: {
								handle: lifecycleHandleSchema,
								invalidatedBy: {
									type: "object",
									description:
										"Optional provenance describing why the item was invalidated.",
								},
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description: "Invalidated lifecycle item",
					content: {
						"application/json": {
							schema: lifecycleItemSchema,
						},
					},
				},
				"400": { description: "Validation error" },
				"404": { description: "Not found" },
				"409": {
					description:
						"MEMORY_LIFECYCLE_CONFLICT: stale or invalidated handle; STRUCTURED_MEMORY_REVISION_CONFLICT: concurrent structured revision conflict. Fetch current state before retrying",
				},
				"500": { description: "Lifecycle invalidation failed" },
			},
		},
	},
	"/v1/lifecycle/history": {
		post: {
			summary: "List lifecycle revision history for a stable handle",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["handle"],
							properties: {
								handle: lifecycleHandleSchema,
								limit: {
									type: "integer",
									minimum: 1,
									maximum: 200,
								},
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description: "Ordered lifecycle history",
					content: {
						"application/json": {
							schema: {
								type: "array",
								items: lifecycleHistoryEntrySchema,
							},
						},
					},
				},
				"400": { description: "Validation error" },
				"404": { description: "Not found" },
				"500": { description: "Lifecycle history failed" },
			},
		},
	},
	"/v1/procedures/outcome": {
		post: {
			summary:
				"Record a success or failure outcome on a procedure using its stable handle",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							type: "object",
							required: ["handle", "success"],
							properties: {
								handle: lifecycleProcedureHandleSchema,
								success: { type: "boolean" },
								note: { type: "string" },
								actorRole: actorRoleSchema,
							},
						},
					},
				},
			},
			responses: {
				"200": {
					description: "Updated procedure lifecycle item",
					content: {
						"application/json": {
							schema: lifecycleProcedureItemSchema,
						},
					},
				},
				"400": { description: "Validation error" },
				"404": { description: "Not found" },
				"500": { description: "Procedure outcome reporting failed" },
			},
		},
	},
	"/v1/memory/feedback": {
		post: {
			summary:
				"Apply structured memory feedback using stable handles without bypassing revision history",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: {
							oneOf: [
								{
									type: "object",
									required: ["handle", "signal"],
									properties: {
										handle: lifecycleStructuredHandleSchema,
										signal: { type: "string", enum: ["confirm"] },
										note: { type: "string" },
										actorRole: actorRoleSchema,
									},
								},
								{
									type: "object",
									required: ["handle", "signal", "patch"],
									properties: {
										handle: lifecycleStructuredHandleSchema,
										signal: { type: "string", enum: ["correct"] },
										patch: structuredLifecyclePatchSchema,
										note: { type: "string" },
										actorRole: actorRoleSchema,
									},
								},
								{
									type: "object",
									required: ["handle", "signal"],
									properties: {
										handle: lifecycleStructuredHandleSchema,
										signal: { type: "string", enum: ["irrelevant"] },
										invalidatedBy: {
											type: "object",
											description:
												"Optional provenance describing why the memory was marked irrelevant.",
										},
										note: { type: "string" },
										actorRole: actorRoleSchema,
									},
								},
							],
						},
					},
				},
			},
			responses: {
				"200": {
					description: "Updated structured lifecycle item",
					content: {
						"application/json": {
							schema: lifecycleStructuredItemSchema,
						},
					},
				},
				"202": {
					description:
						"Accepted: a signal=correct patch tripped the injection classifier and was routed to memory_quarantine for review (body: { quarantined, quarantineId, matchedPatterns }); the canonical memory is unchanged",
				},
				"400": { description: "Validation error" },
				"404": { description: "Not found" },
				"409": {
					description:
						"MEMORY_LIFECYCLE_CONFLICT: stale or invalidated handle; STRUCTURED_MEMORY_REVISION_CONFLICT: concurrent structured revision conflict. Fetch current state before retrying",
				},
				"500": { description: "Memory feedback failed" },
			},
		},
	},
} as const
