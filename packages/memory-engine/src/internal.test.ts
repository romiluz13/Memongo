import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	buildFileEntry,
	chunkMarkdown,
	listMemoryFiles,
	normalizeExtraMemoryPaths,
} from "./internal.js"
import {
	DEFAULT_MEMORY_MULTIMODAL_MAX_FILE_BYTES,
	type MemoryMultimodalSettings,
} from "./multimodal.js"

function setupTempDirLifecycle(prefix: string): () => string {
	let tmpDir = ""
	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
	})
	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true })
	})
	return () => tmpDir
}

describe("normalizeExtraMemoryPaths", () => {
	it("trims, resolves, and dedupes paths", () => {
		const workspaceDir = path.join(os.tmpdir(), "memory-test-workspace")
		const absPath = path.resolve(path.sep, "shared-notes")
		const result = normalizeExtraMemoryPaths(workspaceDir, [
			" notes ",
			"./notes",
			absPath,
			absPath,
			"",
		])
		expect(result).toEqual([path.resolve(workspaceDir, "notes"), absPath])
	})
})

describe("listMemoryFiles", () => {
	const getTmpDir = setupTempDirLifecycle("memory-test-")
	const multimodal: MemoryMultimodalSettings = {
		enabled: true,
		modalities: ["image", "audio"],
		maxFileBytes: DEFAULT_MEMORY_MULTIMODAL_MAX_FILE_BYTES,
	}

	it("includes files from additional paths (directory)", async () => {
		const tmpDir = getTmpDir()
		await fs.mkdir(path.join(tmpDir, "memory"), { recursive: true })
		await fs.writeFile(
			path.join(tmpDir, "memory", "default.md"),
			"# Default memory",
		)
		const extraDir = path.join(tmpDir, "extra-notes")
		await fs.mkdir(extraDir, { recursive: true })
		await fs.writeFile(path.join(extraDir, "note1.md"), "# Note 1")
		await fs.writeFile(path.join(extraDir, "note2.md"), "# Note 2")
		await fs.writeFile(path.join(extraDir, "ignore.txt"), "Not a markdown file")

		const files = await listMemoryFiles(tmpDir, [extraDir])
		expect(files).toHaveLength(3)
		expect(files.some((file) => file.endsWith("default.md"))).toBe(true)
		expect(files.some((file) => file.endsWith("note1.md"))).toBe(true)
		expect(files.some((file) => file.endsWith("note2.md"))).toBe(true)
		expect(files.some((file) => file.endsWith("ignore.txt"))).toBe(false)
	})

	it("includes files from additional paths (single file)", async () => {
		const tmpDir = getTmpDir()
		const singleFile = path.join(tmpDir, "standalone.md")
		await fs.writeFile(singleFile, "# Standalone")

		const files = await listMemoryFiles(tmpDir, [singleFile])
		expect(files).toHaveLength(1)
		expect(files.some((file) => file.endsWith("standalone.md"))).toBe(true)
	})

	it("handles relative paths in additional paths", async () => {
		const tmpDir = getTmpDir()
		const extraDir = path.join(tmpDir, "subdir")
		await fs.mkdir(extraDir, { recursive: true })
		await fs.writeFile(path.join(extraDir, "nested.md"), "# Nested")

		const files = await listMemoryFiles(tmpDir, ["subdir"])
		expect(files).toHaveLength(1)
		expect(files.some((file) => file.endsWith("nested.md"))).toBe(true)
	})

	it("rejects non-existent configured additional paths", async () => {
		const tmpDir = getTmpDir()
		await expect(
			listMemoryFiles(tmpDir, ["/does/not/exist"]),
		).rejects.toMatchObject({
			code: "ENOENT",
		})
	})

	it("ignores symlinked files and directories", async () => {
		const tmpDir = getTmpDir()
		const extraDir = path.join(tmpDir, "extra")
		await fs.mkdir(extraDir, { recursive: true })
		await fs.writeFile(path.join(extraDir, "note.md"), "# Note")

		const targetFile = path.join(tmpDir, "target.md")
		await fs.writeFile(targetFile, "# Target")
		const linkFile = path.join(extraDir, "linked.md")

		const targetDir = path.join(tmpDir, "target-dir")
		await fs.mkdir(targetDir, { recursive: true })
		await fs.writeFile(path.join(targetDir, "nested.md"), "# Nested")
		const linkDir = path.join(tmpDir, "linked-dir")

		let symlinksOk = true
		try {
			await fs.symlink(targetFile, linkFile, "file")
			await fs.symlink(targetDir, linkDir, "dir")
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code
			if (code === "EPERM" || code === "EACCES") {
				symlinksOk = false
			} else {
				throw err
			}
		}

		const files = await listMemoryFiles(tmpDir, [extraDir, linkDir])
		expect(files.some((file) => file.endsWith("note.md"))).toBe(true)
		if (symlinksOk) {
			expect(files.some((file) => file.endsWith("linked.md"))).toBe(false)
			expect(files.some((file) => file.endsWith("nested.md"))).toBe(false)
		}
	})

	it("dedupes overlapping extra paths that resolve to the same file", async () => {
		const tmpDir = getTmpDir()
		await fs.mkdir(path.join(tmpDir, "memory"), { recursive: true })
		await fs.writeFile(path.join(tmpDir, "memory", "note.md"), "# Note")
		const files = await listMemoryFiles(tmpDir, [
			tmpDir,
			".",
			path.join(tmpDir, "memory", "note.md"),
		])
		const noteMatches = files.filter((file) => file.endsWith("note.md"))
		expect(noteMatches).toHaveLength(1)
	})

	it("includes image and audio files from extra paths when multimodal is enabled", async () => {
		const tmpDir = getTmpDir()
		const extraDir = path.join(tmpDir, "media")
		await fs.mkdir(extraDir, { recursive: true })
		await fs.writeFile(path.join(extraDir, "diagram.png"), Buffer.from("png"))
		await fs.writeFile(path.join(extraDir, "note.wav"), Buffer.from("wav"))
		await fs.writeFile(path.join(extraDir, "ignore.bin"), Buffer.from("bin"))

		const files = await listMemoryFiles(tmpDir, [extraDir], multimodal)
		expect(files.some((file) => file.endsWith("diagram.png"))).toBe(true)
		expect(files.some((file) => file.endsWith("note.wav"))).toBe(true)
		expect(files.some((file) => file.endsWith("ignore.bin"))).toBe(false)
	})
})

describe("buildFileEntry", () => {
	const getTmpDir = setupTempDirLifecycle("memory-build-entry-")
	const multimodal: MemoryMultimodalSettings = {
		enabled: true,
		modalities: ["image", "audio"],
		maxFileBytes: DEFAULT_MEMORY_MULTIMODAL_MAX_FILE_BYTES,
	}

	it("returns null when the file disappears before reading", async () => {
		const tmpDir = getTmpDir()
		const target = path.join(tmpDir, "ghost.md")
		await fs.writeFile(target, "ghost", "utf-8")
		await fs.rm(target)
		const entry = await buildFileEntry(target, tmpDir)
		expect(entry).toBeNull()
	})

	it("returns metadata when the file exists", async () => {
		const tmpDir = getTmpDir()
		const target = path.join(tmpDir, "note.md")
		await fs.writeFile(target, "hello", "utf-8")
		const entry = await buildFileEntry(target, tmpDir)
		expect(entry).not.toBeNull()
		expect(entry?.path).toBe("note.md")
		expect(entry?.size).toBeGreaterThan(0)
	})

	it("returns multimodal metadata for eligible image files", async () => {
		const tmpDir = getTmpDir()
		const target = path.join(tmpDir, "diagram.png")
		await fs.writeFile(target, Buffer.from("png"))

		const entry = await buildFileEntry(target, tmpDir, multimodal)

		expect(entry).toMatchObject({
			path: "diagram.png",
			kind: "multimodal",
			modality: "image",
			mimeType: "image/png",
			contentText: "Image file: diagram.png",
		})
	})
})

describe("chunkMarkdown", () => {
	it("splits overly long lines into max-sized chunks", () => {
		const chunkTokens = 400
		const maxChars = chunkTokens * 4
		const content = "a".repeat(maxChars * 3 + 25)
		const chunks = chunkMarkdown(content, { tokens: chunkTokens, overlap: 0 })
		expect(chunks.length).toBeGreaterThan(1)
		for (const chunk of chunks) {
			expect(chunk.text.length).toBeLessThanOrEqual(maxChars)
		}
	})
})
