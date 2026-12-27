import { MongoClient } from "mongodb"
import { expect, it } from "vitest"
import { resolveMemoryBackendConfig } from "./backend-config.js"
import { mongodbDeploymentIdentity } from "./mongodb-capability-registry.js"
import { buildMongoClientOptions } from "./mongodb-manager.js"

// #126: Atlas with AWS IAM has no user or password in the address. The host is
// not mongodb+srv only because building that client would need DNS.
const URI =
	"mongodb://cluster.example.net:27017/?authSource=%24external&authMechanism=MONGODB-AWS"

it("hands an address without a user or password to the driver as AWS IAM", async () => {
	const { mongodb } = resolveMemoryBackendConfig({
		cfg: { memory: { backend: "mongodb", mongodb: { uri: URI } } },
		agentId: "main",
	})
	if (!mongodb) throw new Error("no MongoDB config")
	expect(mongodb.uri).toBe(URI)

	const client = new MongoClient(mongodb.uri, buildMongoClientOptions(mongodb))
	try {
		expect(client.options.credentials).toMatchObject({
			mechanism: "MONGODB-AWS",
			source: "$external",
			username: "",
		})
	} finally {
		await client.close()
	}
})

it("identifies the deployment as it does with a password", () => {
	expect(mongodbDeploymentIdentity(URI, "memongo")).toBe(
		mongodbDeploymentIdentity(
			"mongodb://user:secret@cluster.example.net:27017/",
			"memongo",
		),
	)
})
