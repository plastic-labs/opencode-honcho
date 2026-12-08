import { expect, test } from "bun:test"

import { __testing } from "../dist/index.js"

const { chunkContent } = __testing
const strip = (parts) => parts.map((part) => part.replace(/^\[Part \d+\/\d+\] /, "")).join("")

test("a short message is one part, unprefixed", () => {
  expect(chunkContent("hello")).toEqual(["hello"])
})

test("long messages split at line, word or hard boundaries and rejoin byte for byte", () => {
  const cases = {
    // Indented lines: every split lands on whitespace the parts must keep.
    lines: `Start\n${Array.from({ length: 1_200 }, (_, i) => `    line ${i}: ${"y".repeat(28)}\n`).join("")}tail`,
    words: Array.from({ length: 8_000 }, (_, i) => `word${i}`).join(" "),
    unbroken: "x".repeat(60_000),
  }
  for (const [name, text] of Object.entries(cases)) {
    const parts = chunkContent(text)
    expect(parts.length, name).toBeGreaterThan(1)
    expect(parts[0], name).toStartWith(`[Part 1/${parts.length}] `)
    expect(strip(parts), name).toBe(text)
  }
})
