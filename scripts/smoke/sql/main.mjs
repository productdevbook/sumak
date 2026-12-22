import assert from "node:assert/strict"

import { answer } from "./answer.mjs"
import { expected } from "./expected.mjs"

assert.deepEqual(await answer(), expected)
console.log("the SQL file ran")
