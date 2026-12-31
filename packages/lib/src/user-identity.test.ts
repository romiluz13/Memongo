import { describe, expect, it } from "vitest"
import {
	normalizeUserId,
	resolveUserIdentity,
	routeAcceptsUserId,
	UserIdentityError,
} from "./user-identity.js"

describe("normalizeUserId", () => {
	it.each<[unknown, string]>([
		["dana", "dana"],
		[" dana ", "dana"],
		[42, "42"],
		[0, "0"],
	])("reads %j as %j", (value, id) => {
		expect(normalizeUserId(value)).toBe(id)
	})

	it.each([
		"",
		"  ",
		"x\ud800",
		2 ** 53,
		1.5,
		Number.NaN,
		null,
		undefined,
		true,
		{ id: 1 },
	])("refuses %j", (value) => {
		expect(() => normalizeUserId(value)).toThrow(UserIdentityError)
	})
})

describe("resolveUserIdentity", () => {
	const dana = { scope: "user", scopeRef: "user:dana" }

	it.each([
		{},
		{ scope: "user" },
		{ scope: " " },
		{ scopeRef: "user:dana" },
		{ scope: "user", scopeRef: " user:dana " },
	])("addresses the user for %j", (named) => {
		expect(resolveUserIdentity({ userId: "dana", ...named })).toEqual(dana)
	})

	it.each([
		{ scope: "session" },
		{ scope: "agent" },
		{ scope: "workspace" },
		{ scope: "global" },
		{ scope: "tenant", scopeRef: "tenant-a" },
		{ scope: "agent", scopeRef: "agent:bot" },
	])("keeps the shared scope the caller names: %j", (named) => {
		expect(resolveUserIdentity({ userId: "dana", ...named })).toEqual(named)
	})

	it.each([
		{ scopeRef: "user:bob" },
		{ scope: "user", scopeRef: "user:bob" },
		{ scope: "tenant", scopeRef: "user:bob" },
		{ scope: "user", scopeRef: "dana" },
		{ scopeRef: "tenant-a" },
		{ scopeRef: "agent:bot" },
		{ scope: "usr" },
	])("refuses %j", (named) => {
		expect(() => resolveUserIdentity({ userId: "dana", ...named })).toThrow(
			UserIdentityError,
		)
	})
})

describe("routeAcceptsUserId", () => {
	it.each([
		"/v1/write-event",
		"/v1/search-kb",
		"/v1/state",
		"/v1/lifecycle/get",
		"/v1/admin/quarantine",
		// The userId it deletes is a required field.
		"/v1/admin/erase-user",
	])("%s reads one scope", (path) => {
		expect(routeAcceptsUserId(path)).toBe(true)
	})

	it.each([
		"/v1/admin/erase",
		"/v1/self-edit",
		"/v1/read-file",
		"/v1/status",
		"/v1/jobs/abc",
		"/v1/unknown",
	])("%s has no scope", (path) => {
		expect(routeAcceptsUserId(path)).toBe(false)
	})
})
