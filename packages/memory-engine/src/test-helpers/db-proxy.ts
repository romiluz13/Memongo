import type { Collection, Db } from "mongodb"

/** `db`, with methods of one collection replaced. */
export function withCollection(
	db: Db,
	name: string,
	patch: (collection: Collection) => Record<string, unknown>,
): Db {
	return new Proxy(db, {
		get(target, property) {
			if (property === "collection") {
				return (requested: string) => {
					const collection = target.collection(requested)
					if (requested !== name) return collection
					const replaced = patch(collection)
					return new Proxy(collection, {
						get(inner, key) {
							const value =
								Reflect.get(replaced, key) ?? Reflect.get(inner, key, inner)
							return typeof value === "function" ? value.bind(inner) : value
						},
					})
				}
			}
			const value = Reflect.get(target, property, target)
			return typeof value === "function" ? value.bind(target) : value
		},
	})
}
