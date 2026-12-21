import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
  root: "src",
  unbundle: true,
  format: "esm",
  fixedExtension: true,
  dts: true,
  sourcemap: true,
  outputOptions: {
    sourcemapExcludeSources: true,
    comments: { legal: true, annotation: true, jsdoc: false },
  },
})
