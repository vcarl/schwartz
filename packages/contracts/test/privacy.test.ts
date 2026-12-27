import { expect, it } from "vitest"
import { privacyProblems, type ResultBody } from "../src/index.ts"
import { resultBody } from "./support.ts"

const withOutput = (output: string): ResultBody => ({
  ...resultBody,
  executions: resultBody.executions.slice(0, 1).map((e) => ({ ...e, output })),
})
const withError = (error: string): ResultBody => ({
  ...resultBody,
  executions: resultBody.executions.slice(0, 1).map((e) => ({ ...e, error })),
})
const withChip = (chip: string): ResultBody => ({
  ...resultBody,
  header: {
    ...resultBody.header,
    hardwareProfile: { ...resultBody.header.hardwareProfile, chip },
  },
})

it("passes a clean result", () => {
  expect(privacyProblems(resultBody, ["buildbox", "ada"])).toEqual([])
})

it.each([
  ["see /Users/ada/models/x.gguf", "host path"],
  ["file:///home/ada/x", "host path"],
  ["C:\\Users\\ada\\x", "host path"],
  ["write to ada.l@corp.io.", "email"],
])("refuses model output %j", (text, found) => {
  expect(privacyProblems(withOutput(text))).toEqual([`execution 0 output: ${found}`])
})

it.each([
  "#!/usr/bin/env python",
  "threading.local() and ~/.bashrc",
  "https://site.org/home/news",
  "mail ada@example.com",
  "@app.route('/x')",
])("allows model output %j, which says nothing about the host", (text) => {
  expect(privacyProblems(withOutput(text), ["ada"])).toEqual([])
})

it.each([
  ["cannot open /opt/models/x.gguf", "host path"],
  ["--model=/srv/x", "host path"],
  ["D:\\models\\x", "host path"],
  ["no route to studio.local", "hostname"],
  ["refused by BuildBox", "hostname or user name"],
])("refuses worker-written text %j", (text, found) => {
  expect(privacyProblems(withError(text), ["buildbox"])).toEqual([`execution 0 error: ${found}`])
})

it("checks every header string and names the field, not the data", () => {
  expect(privacyProblems(withChip("ada@corp.io"))).toEqual(["header.hardwareProfile.chip: email"])
})

it("stays fast on hostile text", () => {
  const start = performance.now()
  for (const unit of ["a", "a.", "/home", "a@a.", "/"]) {
    privacyProblems(withOutput(unit.repeat(1_000_000 / unit.length)))
    privacyProblems(withError(unit.repeat(1_000_000 / unit.length)))
  }
  expect(performance.now() - start).toBeLessThan(5_000)
})
