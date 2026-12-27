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

const OWN = ["buildbox.local", "ada", "/Users/ada"]

it.each(["see /Users/ada/models/x.gguf", "I am ada", "running on buildbox.local."])(
  "refuses model output %j, which names this machine or its user",
  (text) => {
    expect(privacyProblems(withOutput(text), OWN)).toEqual([
      "execution 0 output: this machine's hostname, user name or home directory",
    ])
    expect(privacyProblems(withOutput(text))).toEqual([])
  },
)

it.each([
  "#!/usr/bin/env python",
  "threading.local() and ~/.bashrc",
  "https://site.org/home/news",
  "git clone git@github.com:org/repo.git",
  "cd /home/user/project",
  "C:\\Users\\name\\x",
  "Ada Lovelace wrote to grace@corp.io about Canada",
  "@app.route('/x')",
])("allows model output %j, which says nothing about the host", (text) => {
  expect(privacyProblems(withOutput(text), OWN)).toEqual([])
})

it("ignores a hostname, user name or home directory that is or ends in an ordinary word (SPEC §5.6)", () => {
  const own = ["ubuntu", "root", "/root"]
  expect(privacyProblems(withOutput("log in to ubuntu as root"), own)).toEqual([])
  expect(privacyProblems(withError("the root cause"), own)).toEqual([])
  expect(privacyProblems(withOutput("Edit /root/.bashrc"), own)).toEqual([])
  expect(privacyProblems(withOutput("cd /home/ubuntu/app"), ["/home/ubuntu"])).toEqual([])
  expect(privacyProblems(withOutput("cd /home/ubuntu/ada"), ["/home/ubuntu/ada"])).toHaveLength(1)
  // What the worker writes may hold no path at all.
  expect(privacyProblems(withError("cannot read /root/x"), own)).toHaveLength(1)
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
