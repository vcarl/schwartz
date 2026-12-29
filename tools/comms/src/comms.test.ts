import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import type { Ask } from "./agent.ts"
import { makeComms } from "./comms.ts"
import { problems } from "./guard.ts"
import { facets } from "./sources.ts"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "schwartz-comms-test-"))
  await writeFile(join(dir, "private-terms.txt"), "# machines\nbigbox\n")
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const entry = (id: number, login: string, body: string, more: object = {}) => ({
  id,
  body,
  html_url: `https://github.com/o/r/issues/1#${id}`,
  created_at: "2026-12-20T00:00:00Z",
  user: { login },
  author_association: login === "o" ? "OWNER" : "NONE",
  ...more,
})
const notification = (key: string, reason: string, text: string) => ({
  uri: `at://did:plc:them/app.bsky.feed.post/${key}`,
  cid: `cid-${key}`,
  author: { did: "did:plc:them", handle: "them.example" },
  reason,
  record: { text },
  indexedAt: "2026-12-21T00:00:00Z",
})

/** The two services, and a reader that answers everything with `reading`. */
const setUp = (
  given: {
    reading?: object
    problems?: Array<{ quote: string; why: string }>
    owner?: string
    postStatus?: number
  } = {},
) => {
  const posted: Array<{ url: string; body: Record<string, unknown> }> = []
  const asked: Array<string> = []
  const answers: Record<string, unknown> = {
    "/user": { login: given.owner ?? "bot" },
    "/repos/o/r/issues": [
      entry(1, "ann", "Does it run on my Mac?", { number: 1, title: "Mac?" }),
      entry(2, "o", "my own", { number: 2, title: "Mine" }),
    ],
    "/repos/o/r/issues/comments": [
      entry(30, "bob", "me too", { issue_url: "https://api.github.com/repos/o/r/issues/1" }),
      entry(31, "bot", "an answer", { issue_url: "https://api.github.com/repos/o/r/issues/1" }),
    ],
    "/repos/o/r/pulls/comments": [],
    "/xrpc/com.atproto.server.createSession": { accessJwt: "jwt", did: "did:plc:me" },
    "/xrpc/app.bsky.notification.listNotifications": {
      notifications: [
        notification("tagged", "mention", "hi, what is it?"),
        notification("untagged", "reply", "nice"),
      ],
    },
  }
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url)
    if (init.method === "POST" && !pathname.endsWith("createSession")) {
      posted.push({ url: pathname, body: JSON.parse(String(init.body)) })
      return Response.json(
        { html_url: "https://github.com/posted", uri: "at://did:plc:me/x/new", cid: "c" },
        { status: given.postStatus ?? 201 },
      )
    }
    return Response.json(answers[pathname] ?? {}, { status: pathname in answers ? 200 : 404 })
  }) as typeof globalThis.fetch
  const ask: Ask = async (_, input) => {
    asked.push(input)
    if (!input.startsWith("[")) return { problems: given.problems ?? [] }
    return {
      items: (JSON.parse(input) as Array<{ id: string }>).map(({ id }) => ({
        id,
        category: "question",
        summary: "Asks something.",
        reply: "The worker is written for Apple silicon Macs.",
        forCarl: null,
        ...given.reading,
      })),
    }
  }
  const comms = makeComms({
    dir,
    ask,
    fetch,
    docs: { claims: "", voice: "", join: "" },
    repo: "o/r",
    hostname: "studio.local",
    credentials: { githubToken: "t", blueskyHandle: "me", blueskyPassword: "p" },
  })
  return { comms, posted, asked }
}
const ids = (r: { items: Array<{ id: string }> }) => r.items.map((i) => i.id)

it("reviews what strangers wrote, and keeps their words out of the saved file", async () => {
  const { comms } = setUp()
  expect(ids(await comms.review())).toEqual([
    "gh-issue-1",
    "gh-comment-30",
    "bsky-tagged",
    "bsky-untagged",
  ])
  expect(await readFile(join(dir, "pending.json"), "utf8")).not.toContain("me too")
})

it("brings back what was not handled, and nothing twice", async () => {
  const { comms, posted } = setUp()
  await comms.review()
  await comms.reply("gh-comment-30", undefined, true)
  await comms.skip(["bsky-tagged"])
  expect(ids(await comms.review())).toEqual(["gh-issue-1", "bsky-untagged"])
  await expect(comms.reply("gh-comment-30", undefined, true)).rejects.toThrow()
  expect(posted).toEqual([
    {
      url: "/repos/o/r/issues/1/comments",
      body: { body: "The worker is written for Apple silicon Macs." },
    },
  ])
  await comms.skip(["gh-issue-1", "bsky-untagged"])
  expect(ids(await comms.review())).toEqual([])
})

it("posts nothing on GitHub, nor the first five on Bluesky, without approval", async () => {
  const { comms, posted } = setUp()
  await comms.review()
  await expect(comms.reply("gh-issue-1", undefined, false)).rejects.toThrow("--approved")
  await expect(comms.reply("bsky-tagged", undefined, false)).rejects.toThrow("--approved")
  await expect(comms.post("Hello.", false)).rejects.toThrow("--approved")
  expect(posted).toEqual([])
  for (let n = 0; n < 5; n += 1) await comms.post("Hello.", true)
  await comms.reply("bsky-tagged", undefined, false)
  expect(posted.at(-1)?.body["record"]).toMatchObject({
    reply: { parent: { cid: "cid-tagged" }, root: { cid: "cid-tagged" } },
  })
})

it("answers on Bluesky only who tagged it, and nobody who asked it to stop", async () => {
  const { comms, posted } = setUp()
  await comms.review()
  await expect(comms.reply("bsky-untagged", "Thanks!", true)).rejects.toThrow("does not tag")
  await comms.mute("bsky-untagged")
  await expect(comms.reply("bsky-tagged", "Hi!", true)).rejects.toThrow("asked not to be")
  expect(posted).toEqual([])
})

it("proposes and posts no answer to a security report, whatever the reader says", async () => {
  const { comms, posted } = setUp({ reading: { category: "security" } })
  expect((await comms.review()).items.map((i) => i.reply)).toEqual([null, null, null, null])
  await expect(comms.reply("gh-issue-1", "Thanks!", true)).rejects.toThrow("Security")
  expect(posted).toEqual([])
})

it("shows an item that the reader left out", async () => {
  const { comms } = setUp({ reading: { id: "something-else" } })
  const { items } = await comms.review()
  expect(items).toHaveLength(4)
  expect(items[0]?.forCarl).toBe("Read it yourself.")
})

it("does not post what the claims check refuses, or as the repository's owner", async () => {
  const claims = setUp({ problems: [{ quote: "It pays", why: "never say" }] })
  await claims.comms.review()
  await expect(claims.comms.reply("gh-issue-1", "It pays.", true)).rejects.toThrow("never say")
  await expect(claims.comms.post("It pays.", true)).rejects.toThrow("never say")
  expect(claims.posted).toEqual([])

  const owner = setUp({ owner: "O" })
  await expect(owner.comms.review()).rejects.toThrow("bot account")
})

it("offers a refused reply again, but not one that may have been posted", async () => {
  const refused = setUp({ postStatus: 403 })
  await refused.comms.review()
  await expect(refused.comms.reply("gh-issue-1", undefined, true)).rejects.toThrow("403")
  expect(ids(await refused.comms.review())).toContain("gh-issue-1")

  const unclear = setUp({ postStatus: 502 })
  await expect(unclear.comms.reply("gh-issue-1", undefined, true)).rejects.toThrow("may have been")
  expect(ids(await unclear.comms.review())).not.toContain("gh-issue-1")
})

it("shows a private detail to nobody, the model included", async () => {
  const { comms, asked } = setUp()
  expect(await comms.check("It runs on BigBox.")).toHaveLength(1)
  expect(await comms.check("It runs on studio.")).toHaveLength(1)
  expect(asked).toEqual([])
  await rm(join(dir, "private-terms.txt"))
  await expect(comms.check("Hello.")).rejects.toThrow("private-terms.txt")
})

it.each([
  "at 192.168.1.20",
  "at 100.101.102.103",
  "https://node.tail1234.ts.net",
  "in /Users/ada/models",
  "ada@example.org",
  "ghp_abcdefghijklmnop",
  "thanks @ada",
  "see https://evil.example/x",
  "see https://github.com/vcarl/schwartz-evil",
  " ",
])("refuses %j", (text) => {
  expect(problems(text, { privateTerms: [] })).not.toEqual([])
})

it("lets ordinary text through, and counts what a reader would call characters", () => {
  const text =
    "See https://github.com/vcarl/schwartz/blob/main/docs/JOIN.md. It needs `@effect/sql`."
  expect(problems(text, { privateTerms: [] })).toEqual([])
  expect(problems("👩‍🚀".repeat(300), { privateTerms: [], maxSegments: 300 })).toEqual([])
  expect(problems("a".repeat(301), { privateTerms: [], maxSegments: 300 })).toHaveLength(1)
})

it("links by bytes, not characters", () => {
  const [link] = facets("é https://vcarl.com/evals.")
  expect(link?.index).toEqual({ byteStart: 3, byteEnd: 26 })
})
