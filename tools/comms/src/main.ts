import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs, parseEnv, stripVTControlCharacters } from "node:util"
import { askClaude } from "./agent.ts"
import { makeComms } from "./comms.ts"
import { Refused } from "./sources.ts"

const USAGE = `Usage: node tools/comms/src/main.ts <command>
  review                               what came in since last time, with proposed replies
  reply <id> [--text file] [--approved]  post the proposed reply, or the file's text
  skip <id>...                         done, without a reply
  mute <id>                            done, and never answer this person again
  check <file>                         would this text be refused?
  post <file> [--approved]             post on Bluesky
  label-bot                            mark the Bluesky profile as automated (once)`

const root = fileURLToPath(new URL("../../..", import.meta.url))
const doc = (path: string) => readFileSync(join(root, "docs", path), "utf8")

// Every worktree shares the main checkout's drafts/: removing a worktree deletes ignored files.
const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
  cwd: root,
  encoding: "utf8",
}).trim()

// Read here and passed on, never put in the environment, which the model's process inherits.
const secrets = (() => {
  try {
    return parseEnv(readFileSync(join(homedir(), ".config/schwartz-comms/env"), "utf8"))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw e
  }
})()

const comms = makeComms({
  dir: join(gitDir, "../drafts/comms"),
  docs: { claims: doc("comms/CLAIMS.md"), voice: doc("comms/VOICE.md"), join: doc("JOIN.md") },
  ask: askClaude,
  fetch,
  repo: "vcarl/schwartz",
  hostname: hostname(),
  credentials: {
    githubToken: secrets["GITHUB_TOKEN"],
    blueskyHandle: secrets["BLUESKY_HANDLE"],
    blueskyPassword: secrets["BLUESKY_APP_PASSWORD"],
  },
})

/** Names and model output can hold terminal codes and line breaks. */
const plain = (text: string) => stripVTControlCharacters(text).replace(/\s+/g, " ").trim()

const run = async () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { text: { type: "string" }, approved: { type: "boolean", default: false } },
  })
  const [command, ...args] = positionals
  const [first] = args
  if (command === "review") {
    const { items, bluesky } = await comms.review()
    if (!bluesky) console.log("Bluesky is not set up, so it was not read.\n")
    const spam = items.filter((i) => i.category === "spam")
    for (const i of items.filter((i) => i.category !== "spam")) {
      console.log(`[${i.category}] ${i.id}  ${i.kind} by ${plain(i.author)}, ${i.at}\n  ${i.url}`)
      console.log(`  ${plain(i.summary)}`)
      if (i.forCarl !== null) console.log(`  For Carl: ${plain(i.forCarl)}`)
      if (i.reply !== null) console.log(`  Proposed reply: ${plain(i.reply)}`)
      console.log()
    }
    if (spam.length > 0) console.log(`Spam (${spam.length}): ${spam.map((i) => i.id).join(" ")}`)
    if (items.length === 0) console.log("Nothing new.")
  } else if (command === "reply" && first !== undefined) {
    const text = values.text === undefined ? undefined : await readFile(values.text, "utf8")
    console.log(`Posted: ${await comms.reply(first, text, values.approved)}`)
  } else if (command === "skip" && first !== undefined) {
    await comms.skip(args)
  } else if (command === "mute" && first !== undefined) {
    await comms.mute(first)
  } else if (command === "check" && first !== undefined) {
    const found = await comms.check(await readFile(first, "utf8"))
    console.log(found.length === 0 ? "Nothing found." : found.map((p) => `- ${p}`).join("\n"))
    if (found.length > 0) process.exitCode = 1
  } else if (command === "post" && first !== undefined) {
    console.log(`Posted: ${await comms.post(await readFile(first, "utf8"), values.approved)}`)
  } else if (command === "label-bot") {
    await comms.labelAsBot()
    console.log("The profile is labelled as a bot.")
  } else {
    console.error(USAGE)
    process.exitCode = 2
  }
}

run().catch((e: unknown) => {
  console.error(e instanceof Refused ? e.message : e)
  process.exitCode = 1
})
