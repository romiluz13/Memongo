const MEMORY_MULTIMODAL_SPECS = {
	image: {
		labelPrefix: "Image file",
		extensions: [".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif"],
	},
	audio: {
		labelPrefix: "Audio file",
		extensions: [".mp3", ".wav", ".ogg", ".opus", ".m4a", ".aac", ".flac"],
	},
} as const

export type MemoryMultimodalModality = keyof typeof MEMORY_MULTIMODAL_SPECS

export type MemoryMultimodalSettings = {
	enabled: boolean
	modalities: MemoryMultimodalModality[]
	maxFileBytes: number
}

export const DEFAULT_MEMORY_MULTIMODAL_MAX_FILE_BYTES = 10 * 1024 * 1024

export function isMemoryMultimodalEnabled(
	settings: MemoryMultimodalSettings,
): boolean {
	return settings.enabled && settings.modalities.length > 0
}

export function getMemoryMultimodalExtensions(
	modality: MemoryMultimodalModality,
): readonly string[] {
	return MEMORY_MULTIMODAL_SPECS[modality].extensions
}

export function buildMemoryMultimodalLabel(
	modality: MemoryMultimodalModality,
	normalizedPath: string,
): string {
	return `${MEMORY_MULTIMODAL_SPECS[modality].labelPrefix}: ${normalizedPath}`
}

export function classifyMemoryMultimodalPath(
	filePath: string,
	settings: MemoryMultimodalSettings,
): MemoryMultimodalModality | null {
	if (!isMemoryMultimodalEnabled(settings)) {
		return null
	}
	const lower = filePath.trim().toLowerCase()
	for (const modality of settings.modalities) {
		for (const extension of getMemoryMultimodalExtensions(modality)) {
			if (lower.endsWith(extension)) {
				return modality
			}
		}
	}
	return null
}
