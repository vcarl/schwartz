/** The review and everything that posts. Rules: docs/comms/VOICE.md. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type Ask, CATEGORIES, type Docs, type Reading, read, unsupported } from "./agent.ts"
import { problems } from "./guard.ts"
import { bluesky, github, type Item, Refused } from "./sources.ts"

export interface Options {
  /** Local and never committed: state.json, pending.json, private-terms.txt. */
  readonly dir: string
  readonly docs: Docs
  readonly ask: Ask
  readonly fetch: typeof fetch
  readonly repo: string
  readonly hostname: string
  readonly credentials: {
    readonly githubToken?: string | undefined
    readonly blueskyHandle?: string | undefined
    readonly blueskyPassword?: string | undefined
  }
  readonly now?: () => Date
}
interface State {
  since: string
  handled: Array<string>
  /** `source:author` of people who asked not to be answered. */
  muted: Array<string>
  /** Bluesky posts and replies so far: the first few need Carl's approval. */
  sent: number
}
/** Without the stranger's text: what reads this file has tools. */
export type Pending = Omit<Item, "text"> & Omit<Reading, "id">

const APPROVED_FIRST = 5
const BLUESKY_LIMIT = 300
/** Clocks and slow indexes differ; what this fetches twice is known by its id. */
const OVERLAP_MS = 10 * 60_000

export const makeComms = (o: Options) => {
  const now = o.now ?? (() => new Date())
  const gh = github(o.fetch, o.repo, o.credentials.githubToken)
  const { blueskyHandle, blueskyPassword } = o.credentials
  const sky =
    blueskyHandle && blueskyPassword ? bluesky(o.fetch, blueskyHandle, blueskyPassword) : undefined
  const needSky = () => {
    if (sky === undefined) throw new Refused("Bluesky is not set up.")
    return sky
  }

  const load = async <A>(name: string, otherwise: A): Promise<A> => {
    const text = await readFile(join(o.dir, name), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined
      throw e
    })
    return text === undefined ? otherwise : (JSON.parse(text) as A)
  }
  const save = async (name: string, value: unknown) => {
    await mkdir(o.dir, { recursive: true })
    const file = join(o.dir, name)
    await writeFile(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`)
    await rename(`${file}.new`, file)
  }
  const loadState = () =>
    load<State>("state.json", { since: "2026-01-01T00:00:00Z", handled: [], muted: [], sent: 0 })
  const loadPending = () =>
    load<{ fetchedAt: string; items: Array<Pending> }>("pending.json", { fetchedAt: "", items: [] })

  const settle = async (state: State) => {
    const { fetchedAt, items } = await loadPending()
    // ponytail: ids are kept forever; prune those older than `since` if the file gets large.
    if (fetchedAt !== "" && items.every((i) => state.handled.includes(i.id)))
      state.since = new Date(Date.parse(fetchedAt) - OVERLAP_MS).toISOString()
    await save("state.json", state)
  }

  const find = async (id: string) => {
    const item = (await loadPending()).items.find((i) => i.id === id)
    if (item === undefined) throw new Refused(`No item ${id} in the last review.`)
    if ((await loadState()).handled.includes(id)) throw new Refused(`${id} is already handled.`)
    return item
  }

  const check = async (text: string, maxSegments?: number) => {
    const terms = await readFile(join(o.dir, "private-terms.txt"), "utf8").catch(() => undefined)
    if (terms === undefined)
      throw new Refused(
        `Make ${join(o.dir, "private-terms.txt")} first: one machine name, address or other private term per line.`,
      )
    const privateTerms = [
      ...terms.split("\n").map((t) => t.trim()),
      o.hostname.replace(/\..*$/, ""),
    ].filter((t) => t.length > 2 && !t.startsWith("#"))
    const found = problems(text, {
      privateTerms,
      ...(maxSegments === undefined ? {} : { maxSegments }),
    })
    // A private detail goes to nobody, the model included.
    return found.length > 0 ? found : unsupported(o.ask, o.docs, text)
  }
  const mustPass = async (text: string, maxSegments?: number) => {
    const found = await check(text, maxSegments)
    if (found.length > 0) throw new Refused(`Not posted:\n${found.map((p) => `- ${p}`).join("\n")}`)
  }
  const mustBeApproved = (state: State, source: Item["source"], approved: boolean) => {
    if (approved) return
    if (source === "github") throw new Refused("Carl approves every GitHub reply: --approved.")
    if (state.sent < APPROVED_FIRST)
      throw new Refused(`Carl approves the first ${APPROVED_FIRST} on Bluesky: --approved.`)
  }

  return {
    check,

    review: async () => {
      const state = await loadState()
      const fetchedAt = now().toISOString()
      const found = [
        ...(await gh.since(state.since)),
        ...(sky === undefined ? [] : await sky.since(state.since)),
      ].filter((i) => !state.handled.includes(i.id))
      const readings = await read(
        o.ask,
        o.docs,
        found.map(({ id, source, kind, author, text }) => ({
          id,
          source,
          kind,
          author,
          text: text.slice(0, 8000),
        })),
      )
      const items = found.map(({ text, ...item }): Pending => {
        const r = readings.find((x) => x.id === item.id)
        if (r === undefined)
          return {
            ...item,
            category: "other",
            summary: "The reader skipped this one.",
            reply: null,
            forCarl: "Read it yourself.",
          }
        const { id: _, ...reading } = r
        const silent =
          !item.answerable ||
          state.muted.includes(`${item.source}:${item.author}`) ||
          ["security", "complaint", "stop", "spam"].includes(r.category)
        return { ...item, ...reading, reply: silent ? null : r.reply }
      })
      const rank = (i: Pending) => CATEGORIES.indexOf(i.category)
      items.sort((a, b) => rank(a) - rank(b) || a.at.localeCompare(b.at))
      await save("pending.json", { fetchedAt, items })
      await settle(state)
      return { items, bluesky: sky !== undefined }
    },

    reply: async (id: string, given: string | undefined, approved: boolean) => {
      const item = await find(id)
      const state = await loadState()
      if (item.category === "security")
        throw new Refused("Security reports are not answered from here.")
      if (!item.answerable) throw new Refused("It does not tag the account, so it gets no answer.")
      if (state.muted.includes(`${item.source}:${item.author}`))
        throw new Refused(`${item.author} asked not to be answered.`)
      const text = (given ?? item.reply ?? "").trim()
      mustBeApproved(state, item.source, approved)
      await mustPass(text, item.source === "bluesky" ? BLUESKY_LIMIT : undefined)

      // Written first: if this stops halfway, it is better to answer nobody than to answer twice.
      state.handled.push(id)
      if (item.source === "bluesky") state.sent += 1
      await settle(state)
      try {
        return "issue" in item.target
          ? await gh.reply(item.target.issue, text)
          : await needSky().post(text, item.target)
      } catch (e) {
        if (!(e instanceof Refused))
          throw new Error(`It may have been posted. Look before trying again: ${item.url}`, {
            cause: e,
          })
        state.handled = state.handled.filter((h) => h !== id)
        if (item.source === "bluesky") state.sent -= 1
        await save("state.json", state)
        throw e
      }
    },

    skip: async (ids: ReadonlyArray<string>) => {
      for (const id of ids) await find(id)
      const state = await loadState()
      state.handled.push(...ids)
      await settle(state)
    },

    mute: async (id: string) => {
      const item = await find(id)
      const state = await loadState()
      state.muted.push(`${item.source}:${item.author}`)
      state.handled.push(id)
      await settle(state)
    },

    post: async (text: string, approved: boolean) => {
      const state = await loadState()
      mustBeApproved(state, "bluesky", approved)
      const account = needSky()
      await mustPass(text.trim(), BLUESKY_LIMIT)
      const url = await account.post(text.trim())
      state.sent += 1
      await save("state.json", state)
      return url
    },

    labelAsBot: () => needSky().labelAsBot(),
  }
}
