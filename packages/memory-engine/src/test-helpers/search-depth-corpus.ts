/**
 * A corpus where many texts share the question's common words and the one that
 * answers it does not, for live tests of how deep a search reads.
 */
export const DEPTH_QUERY =
	"How many fish are there in total in both of my aquariums?"
export const DEPTH_ANSWER =
	"There are ten neon tetras, five golden honey gouramis and a small pleco catfish in my 20-gallon tank."
const TOPICS = [
	"chairs in the hall",
	"pages in this report",
	"stairs in the tower",
	"songs on the album",
	"invoices for March",
	"players in the squad",
	"parking spaces downtown",
	"tiles for the kitchen",
	"seats on the coach",
	"lessons in the course",
	"stops on the bus line",
	"letters in the alphabet",
]
export const DEPTH_TEXTS = [
	DEPTH_ANSWER,
	"Bubbles the betta swims alone in the old 10-gallon aquarium.",
	...TOPICS.flatMap((topic) => [
		`How many ${topic} are there in total?`,
		`Are there many ${topic}, and how many in total in both of my lists?`,
		`In total, how many ${topic} are there in both of my notes?`,
	]),
]
