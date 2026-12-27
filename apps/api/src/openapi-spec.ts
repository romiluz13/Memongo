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
	API_ERROR_OPENAPI_REF,
	API_ERROR_OPENAPI_SCHEMA,
	apiErrorOpenApiResponse,
	BEARER_SECURITY_SCHEME,
	BEARER_SECURITY_SCHEME_NAME,
	MEMONGO_API_ROUTES,
} from "@memongo/lib"
import { MEMONGO_API_VERSION } from "./version.js"

import { searchPaths } from "./openapi-paths-search.js"
import { contextPaths } from "./openapi-paths-context.js"
import { lifecyclePaths } from "./openapi-paths-lifecycle.js"
import { writePaths } from "./openapi-paths-write.js"
import { statusPaths } from "./openapi-paths-status.js"
import { adminPaths } from "./openapi-paths-admin.js"
import { maintenancePaths } from "./openapi-paths-maintenance.js"

const openApiSpecDocument = {
	openapi: "3.0.3",
	info: {
		title: "Memongo API",
		version: MEMONGO_API_VERSION,
		description:
			"HTTP API for the Memongo memory platform. Configure it with MEMONGO_MONGODB_URI and, optionally, ~/.memongo/memongo.json.",
	},
	servers: [{ url: "/", description: "Default" }],
	paths: {
		...searchPaths,
		...contextPaths,
		...lifecyclePaths,
		...writePaths,
		...statusPaths,
		...adminPaths,
		...maintenancePaths,
	},
	components: {
		schemas: {
			ApiError: API_ERROR_OPENAPI_SCHEMA,
		},
		securitySchemes: {
			[BEARER_SECURITY_SCHEME_NAME]: BEARER_SECURITY_SCHEME,
		},
	},
	security: [{ [BEARER_SECURITY_SCHEME_NAME]: [] }],
} as const

/**
 * P2.2 derivation pass: every contract route's documented error statuses get
 * the shared ApiError envelope ($ref), so no route can drift to its own error
 * body shape. Existing descriptions are preserved; missing statuses are
 * added. Path/method coverage itself is enforced by
 * apps/api/src/contract-conformance.test.ts against the live router.
 */
const ERROR_STATUS_DESCRIPTIONS: Record<number, string> = {
	400: "Validation error",
	404: "Not found",
	409: "Erasure gate conflict",
	422: "Request rejected",
	500: "Internal server error",
}

// A route may add fields beside the envelope with `allOf` on the ApiError $ref;
// that schema is kept.
function extendsApiError(content: unknown): boolean {
	const typed = content as
		| Record<string, { schema?: { allOf?: { $ref?: string }[] } }>
		| undefined
	return (
		typed?.["application/json"]?.schema?.allOf?.some(
			(part) => part.$ref === API_ERROR_OPENAPI_REF,
		) ?? false
	)
}

function withContractConformance<T>(document: T): T {
	type MutableRecord = Record<string, unknown>
	const doc = document as MutableRecord
	const paths = doc.paths as MutableRecord
	for (const route of MEMONGO_API_ROUTES) {
		const pathItem = paths[route.path] as MutableRecord | undefined
		const operation = pathItem?.[route.method] as MutableRecord | undefined
		if (!operation) {
			// The conformance test fails on the missing operation; nothing to
			// derive onto here.
			continue
		}
		const existingResponses = (operation.responses ?? {}) as MutableRecord
		const responses: MutableRecord = { ...existingResponses }
		for (const status of route.errorStatuses) {
			const key = String(status)
			const existing = existingResponses[key] as MutableRecord | undefined
			const fragment = apiErrorOpenApiResponse(
				(typeof existing?.description === "string"
					? existing.description
					: undefined) ??
					ERROR_STATUS_DESCRIPTIONS[status] ??
					"Error",
			)
			responses[key] = existing
				? {
						...existing,
						content: extendsApiError(existing.content)
							? existing.content
							: fragment.content,
					}
				: fragment
		}
		operation.responses = responses
		if (route.optionalFields.includes("userId")) {
			documentUserId(operation, route.method)
		}
	}
	return document
}

const USER_ID_DESCRIPTION =
	"Your application's id for the user. Without a shared scope it means scope user, scopeRef user:<userId>; a scope or scopeRef naming someone else is a 400. Batch items and entries may carry their own."

function documentUserId(
	operation: Record<string, unknown>,
	method: string,
): void {
	const userId = {
		oneOf: [{ type: "string" }, { type: "integer" }],
		description: USER_ID_DESCRIPTION,
	}
	if (method === "get") {
		operation.parameters = [
			...((operation.parameters as unknown[] | undefined) ?? []),
			{
				name: "userId",
				in: "query",
				description: USER_ID_DESCRIPTION,
				schema: { type: "string" },
			},
		]
		return
	}
	type Schema = { properties?: Record<string, unknown>; oneOf?: Schema[] }
	const body = operation.requestBody as
		| { content: { "application/json": { schema: Schema } } }
		| undefined
	const media = body?.content["application/json"]
	if (!media) {
		return
	}
	const withUserId = (schema: Schema): Schema => ({
		...schema,
		properties: { ...schema.properties, userId },
	})
	media.schema = media.schema.oneOf
		? { ...media.schema, oneOf: media.schema.oneOf.map(withUserId) }
		: withUserId(media.schema)
}

export const openApiSpec = withContractConformance(openApiSpecDocument)
