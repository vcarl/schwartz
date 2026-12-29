/** GitHub and Bluesky: what is new, and answering one item. */
import { linksIn } from "./guard.ts"

export interface Item {
  readonly id: string
  readonly source: "github" | "bluesky"
  readonly kind: string
  readonly author: string
  readonly at: string
  readonly url: string
  readonly text: string
  /** Bluesky: only a post that tags the account may be answered (docs/comms/VOICE.md). */
  readonly answerable: boolean
  /** Where an answer goes. */
  readonly target: { readonly issue: number } | { readonly root: Ref; readonly parent: Ref }
}
export interface Ref {
  readonly uri: string
  readonly cid: string
}

/** The service said no, so nothing was posted. Any other failure leaves that open. */
export class Refused extends Error {}

type Fetch = typeof fetch
const call = async (fetch: Fetch, url: string, init: RequestInit): Promise<unknown> => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
  if (res.ok) return res.json()
  const message = `${new URL(url).host} answered ${res.status}: ${(await res.text()).slice(0, 300)}`
  throw res.status < 500 ? new Refused(message) : new Error(message)
}

const GITHUB = "https://api.github.com"
interface GithubEntry {
  id: number
  number?: number
  title?: string
  body: string | null
  html_url: string
  created_at: string
  user: { login: string } | null
  author_association: string
  issue_url?: string
  pull_request_url?: string
  pull_request?: object
}

export const github = (fetch: Fetch, repo: string, token: string | undefined) => {
  const request = (path: string, init: RequestInit = {}) =>
    call(fetch, `${GITHUB}${path}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
    })
  const all = async (path: string) => {
    const entries: Array<GithubEntry> = []
    for (let page = 1; ; page += 1) {
      const got = (await request(`${path}&per_page=100&page=${page}`)) as Array<GithubEntry>
      entries.push(...got)
      if (got.length < 100) return entries
    }
  }
  /** Never as Carl: the token has to belong to another account. */
  const login = async () => {
    if (token === undefined) throw new Refused("GitHub is read-only until GITHUB_TOKEN is set.")
    const me = ((await request("/user")) as { login: string }).login
    if (me.toLowerCase() === repo.split("/")[0]?.toLowerCase())
      throw new Refused("GITHUB_TOKEN belongs to the repository's owner. Use the bot account's.")
    return me
  }
  return {
    since: async (since: string): Promise<Array<Item>> => {
      const query = `sort=updated&direction=asc&since=${encodeURIComponent(since)}`
      const [issues, comments, reviews] = await Promise.all([
        all(`/repos/${repo}/issues?state=all&${query}`),
        all(`/repos/${repo}/issues/comments?${query}`),
        all(`/repos/${repo}/pulls/comments?${query}`),
      ])
      const me = token === undefined ? undefined : await login()
      const item = (kind: string, e: GithubEntry): Item => ({
        id: `gh-${kind}-${e.number ?? e.id}`,
        source: "github",
        kind,
        author: e.user?.login ?? "ghost",
        at: e.created_at,
        url: e.html_url,
        text: [e.title, e.body].filter(Boolean).join("\n\n"),
        answerable: true,
        target: {
          issue: e.number ?? Number((e.issue_url ?? e.pull_request_url)?.split("/").at(-1)),
        },
      })
      const strangers = (e: GithubEntry) => e.author_association !== "OWNER" && e.user?.login !== me
      return [
        ...issues.filter(strangers).map((e) => item(e.pull_request ? "pr" : "issue", e)),
        ...comments.filter(strangers).map((e) => item("comment", e)),
        ...reviews.filter(strangers).map((e) => item("review", e)),
      ]
    },
    reply: async (issue: number, body: string) => {
      await login()
      const made = await request(`/repos/${repo}/issues/${issue}/comments`, {
        method: "POST",
        body: JSON.stringify({ body }),
      })
      return (made as { html_url: string }).html_url
    },
  }
}

const BLUESKY = "https://bsky.social/xrpc"
interface Notification {
  uri: string
  cid: string
  author: { did: string; handle: string }
  reason: string
  record: { text?: string; reply?: { root: Ref } }
  indexedAt: string
}

/** Links are clickable only with byte ranges into the UTF-8 text. */
export const facets = (text: string) =>
  linksIn(text).map(({ url, index }) => {
    const byteStart = Buffer.byteLength(text.slice(0, index))
    return {
      index: { byteStart, byteEnd: byteStart + Buffer.byteLength(url) },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: url }],
    }
  })

const postUrl = (did: string, uri: string) =>
  `https://bsky.app/profile/${did}/post/${uri.split("/").at(-1)}`

export const bluesky = (fetch: Fetch, identifier: string, password: string) => {
  let session: Promise<{ accessJwt: string; did: string }> | undefined
  const request = async (path: string, body?: object) => {
    session ??= call(fetch, `${BLUESKY}/com.atproto.server.createSession`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier, password }),
    }) as Promise<{ accessJwt: string; did: string }>
    const { accessJwt, did } = await session
    const answer = await call(fetch, `${BLUESKY}/${path}`, {
      headers: { authorization: `Bearer ${accessJwt}`, "content-type": "application/json" },
      ...(body === undefined
        ? {}
        : { method: "POST", body: JSON.stringify({ repo: did, ...body }) }),
    })
    return { answer, did }
  }
  return {
    since: async (since: string): Promise<Array<Item>> => {
      const found: Array<Item> = []
      let cursor = ""
      for (;;) {
        const { answer, did } = await request(
          `app.bsky.notification.listNotifications?limit=100&reasons=mention&reasons=reply&reasons=quote${cursor}`,
        )
        const page = answer as { notifications: Array<Notification>; cursor?: string }
        const fresh = page.notifications.filter((n) => n.indexedAt >= since)
        for (const n of fresh)
          if (n.author.did !== did && ["mention", "reply", "quote"].includes(n.reason))
            found.push({
              id: `bsky-${n.uri.split("/").at(-1)}`,
              source: "bluesky",
              kind: n.reason,
              author: n.author.handle,
              at: n.indexedAt,
              url: postUrl(n.author.did, n.uri),
              text: n.record.text ?? "",
              answerable: n.reason === "mention",
              target: {
                root: n.record.reply?.root ?? { uri: n.uri, cid: n.cid },
                parent: { uri: n.uri, cid: n.cid },
              },
            })
        // Newest first, so a page with an old one is the last that matters.
        if (page.cursor === undefined || fresh.length < page.notifications.length) return found
        if (page.notifications.length === 0) return found
        cursor = `&cursor=${encodeURIComponent(page.cursor)}`
      }
    },
    post: async (text: string, reply?: { root: Ref; parent: Ref }) => {
      const { answer, did } = await request("com.atproto.repo.createRecord", {
        collection: "app.bsky.feed.post",
        record: {
          $type: "app.bsky.feed.post",
          text,
          facets: facets(text),
          langs: ["en"],
          createdAt: new Date().toISOString(),
          ...(reply === undefined ? {} : { reply }),
        },
      })
      return postUrl(did, (answer as Ref).uri)
    },
    /** The profile label that marks the account as automated; everything else on the profile stays. */
    labelAsBot: async () => {
      const at = "collection=app.bsky.actor.profile&rkey=self"
      const { did } = await request("com.atproto.server.getSession")
      const { answer } = await request(`com.atproto.repo.getRecord?repo=${did}&${at}`)
      const { value, cid } = answer as { value: object; cid: string }
      await request("com.atproto.repo.putRecord", {
        collection: "app.bsky.actor.profile",
        rkey: "self",
        swapRecord: cid,
        record: {
          ...value,
          labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "bot" }] },
        },
      })
    },
  }
}
