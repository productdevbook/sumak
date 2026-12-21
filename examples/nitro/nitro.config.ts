// Standalone Nitro server — no Nuxt layer on top. File-system
// routes under `routes/` and server-only plugins under `plugins/`.
// Deploys to Node, Deno, Bun, Cloudflare Workers, AWS Lambda,
// Vercel edge — same code.

import { defineConfig } from "nitro"

export default defineConfig({
  serverDir: "./",
  compatibilityDate: "2025-07-01",
  runtimeConfig: {
    // NITRO_DATABASE_URL overrides this at runtime.
    databaseUrl: "",
  },
})
