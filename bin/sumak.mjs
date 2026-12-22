#!/usr/bin/env node
import { runCli } from "../dist/cli/index.mjs"

// A pipe is written after this returns, so the process must end by itself: process.exit() cuts it.
process.exitCode = await runCli(process.argv.slice(2))

const end = () => {
  if (process.stdout.writableLength > 0) return wait()
  process.stderr.write("warning: a connection is still open\n")
  process.exit()
}
const wait = () => setTimeout(end, 5000).unref()
wait()
