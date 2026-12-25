import path from "node:path"
import type { NextConfig } from "next"

const staticExport = process.env.MEMONGO_WEB_STATIC_EXPORT === "true"

const nextConfig: NextConfig = {
	output: staticExport ? "export" : undefined,
	outputFileTracingRoot: path.join(__dirname, "../../"),
	reactStrictMode: true,
	images: {
		unoptimized: staticExport,
	},
	transpilePackages: ["@memongo/client"],
}

export default nextConfig
