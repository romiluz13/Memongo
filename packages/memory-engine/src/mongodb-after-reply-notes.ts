import { createSubsystemLogger } from "@memongo/lib"

const log = createSubsystemLogger("memory:mongodb")

/**
 * How many notes may wait before a new one of this kind is dropped. Minor ones
 * are what a refused search can write, a denial or a shortened query. They stop
 * at half, so a flood of refused searches leaves room for recall traces.
 * Spend is billing data. A flush only starts the access tracker, which queues
 * one at a time and keeps its counts.
 */
const MAX_WAITING = {
	note: 1000,
	minor: 500,
	spend: Number.POSITIVE_INFINITY,
	flush: Number.POSITIVE_INFINITY,
}

const CLOSE_WAIT_MS = 5_000

type NoteKind = keyof typeof MAX_WAITING

type Note = {
	kind: NoteKind
	write: () => Promise<unknown>
	onError: (err: unknown) => void
}

/**
 * Writes after-reply notes in order, one at a time: every fenced write changes
 * the agent's gate document, so two at once conflict and retry. Never add a
 * note from inside a fenced write that waits for it.
 */
export class AfterReplyNotes {
	private waiting: Note[] = []
	private writing: Promise<void> | undefined
	private closed = false
	private dropped = 0

	add(
		kind: NoteKind,
		write: Note["write"],
		onError: Note["onError"] = () => {},
	): void {
		if (this.closed) {
			if (kind === "flush") return
			this.dropped++
			this.reportDropped()
			return
		}
		if (this.waiting.length >= MAX_WAITING[kind]) {
			if (this.dropped === 0) {
				log.warn("too many after-reply notes wait; dropping new ones")
			}
			this.dropped++
			return
		}
		this.waiting.push({ kind, write, onError })
		this.writing ??= this.writeWaiting()
	}

	/** Waits a bounded time for the queue, then drops and counts the rest. */
	async close(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined
		await Promise.race([
			this.writing,
			new Promise((resolve) => {
				timer = setTimeout(resolve, CLOSE_WAIT_MS)
			}),
		])
		clearTimeout(timer)
		this.closed = true
		this.dropped += this.waiting.filter((note) => note.kind !== "flush").length
		this.waiting = []
		this.reportDropped()
	}

	private async writeWaiting(): Promise<void> {
		for (let note = this.waiting.shift(); note; note = this.waiting.shift()) {
			try {
				// Started inside a promise: a write that throws at once must not end
				// this function before add() has stored its promise.
				await new Promise((resolve) => resolve(note.write()))
			} catch (err) {
				note.onError(err)
			}
		}
		this.writing = undefined
		this.reportDropped()
	}

	private reportDropped(): void {
		if (this.dropped === 0) return
		log.warn(`dropped ${this.dropped} after-reply notes`)
		this.dropped = 0
	}
}
