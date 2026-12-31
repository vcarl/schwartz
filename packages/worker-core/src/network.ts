/**
 * Every connection a worker makes (SPEC §5.2): a node must not steer its workers into their
 * operators' networks. The address is checked inside the connection's own name lookup, so what is
 * checked is what is connected to, and no redirect is ever followed here.
 */
import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"
import { Readable } from "node:stream"

type Kind = "public" | "private" | "loopback" | "link-local" | "shared" | "reserved"

const list = (...ranges: ReadonlyArray<string>): BlockList => {
  const blocks = new BlockList()
  for (const range of ranges) {
    const [address = "", bits] = range.split("/")
    blocks.addSubnet(address, Number(bits), isIP(address) === 6 ? "ipv6" : "ipv4")
  }
  return blocks
}
/** The first match counts, so narrow ranges come before the ones they lie in. */
const RANGES: ReadonlyArray<readonly [Kind, BlockList]> = [
  // The second is Tailscale's, which uses the first for IPv4.
  ["shared", list("100.64.0.0/10", "fd7a:115c:a1e0::/48")],
  ["loopback", list("127.0.0.0/8", "::1/128")],
  // 198.18.0.0/15 is for tests of network devices, and some VPN clients answer from it.
  [
    "private",
    list("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "fc00::/7", "fec0::/10"),
  ],
  ["link-local", list("169.254.0.0/16", "fe80::/10")],
  // Never a server: "this host", protocol assignments, multicast, broadcast, tunnels to other addresses.
  [
    "reserved",
    list(
      "0.0.0.0/8",
      "192.0.0.0/24",
      "224.0.0.0/4",
      "240.0.0.0/4",
      "::/96",
      "::ffff:0:0:0/96",
      "64:ff9b:1::/48",
      "ff00::/8",
      "2001::/32",
      "2002::/16",
    ),
  ],
]

/** IPv6 spellings of an IPv4 address: mapped, and NAT64 on networks without IPv4. */
const embeddedIpv4 = (address: string): string | null => {
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const [, high, low] =
    /^(?:::ffff|64:ff9b:):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical) ?? []
  if (high === undefined || low === undefined) return null
  const n = Number.parseInt(high, 16) * 65_536 + Number.parseInt(low, 16)
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".")
}

export const kindOf = (address: string): Kind => {
  const plain = address.split("%")[0] ?? ""
  const family = isIP(plain)
  if (family === 0) return "reserved"
  const ipv4 = family === 6 ? embeddedIpv4(plain) : plain
  const [checked, type] = ipv4 === null ? ([plain, "ipv6"] as const) : ([ipv4, "ipv4"] as const)
  return RANGES.find(([, blocks]) => blocks.check(checked, type))?.[0] ?? "public"
}

/** We will not connect there. Trying again changes nothing. */
export class AddressRefused extends Error {}

/** The `AddressRefused` that an error is, or that caused it, or null. */
export const refusalIn = (e: unknown): AddressRefused | null => {
  for (let at = e, depth = 0; at !== undefined && at !== null && depth < 8; depth++) {
    if (at instanceof AddressRefused) return at
    const { cause, reason } = at as { cause?: unknown; reason?: unknown }
    at = cause ?? reason
  }
  return null
}
export const isAddressRefused = (e: unknown): boolean => refusalIn(e) !== null

/** Localhost by name, as written in a URL. */
const isLocalhost = (url: URL): boolean => {
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return /^(.+\.)?localhost$/.test(host) || (isIP(host) !== 0 && kindOf(host) === "loopback")
}

export interface Network {
  /**
   * `fetch`, but it follows no redirect. To the node it connects anywhere the node really is; to
   * any other host, only to a public address or one of the node's own kind. Plain HTTP reaches
   * only this machine, unless `allowHttp`.
   */
  readonly fetch: typeof globalThis.fetch
  /** Says which node this worker belongs to. Throws a sentence for the operator if it is not HTTPS. */
  readonly trust: (coordinatorUrl: string) => void
}

export const makeNetwork = (options: {
  /** For development: `ALLOW_HTTP=1`. */
  readonly allowHttp: boolean
  /**
   * Told once of each address in a private network that the guard of the container refused (SPEC §5.6).
   * Only for a worker that has a guard: elsewhere such an address is just not there.
   */
  readonly blocked?: (host: string, address: string) => void
  /** Replaced in tests. */
  readonly lookup?: typeof dns.lookup
}): Network => {
  let nodeOrigin: string | undefined
  /** Of the address that last answered as the node: a name could be pointed elsewhere. */
  let nodeKind: Kind = "public"
  const told = new Set<string>()
  /** Of several addresses that were tried, each has an error of its own. */
  const tell = (host: string, e: NodeJS.ErrnoException & { address?: string }): void => {
    if (e instanceof AggregateError) for (const each of e.errors) tell(host, each)
    const { code, address } = e
    if (code !== "EHOSTUNREACH" || address === undefined || kindOf(address) === "public") return
    if (told.has(address)) return
    told.add(address)
    options.blocked?.(host, address)
  }

  const connect = (url: URL, init: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const toNode = url.origin === nodeOrigin
      const plain = url.protocol === "http:"
      if (!plain && url.protocol !== "https:") throw new AddressRefused(`${url.host} is not HTTPS`)
      const refusal = (addresses: ReadonlyArray<string>): AddressRefused =>
        new AddressRefused(
          plain && !options.allowHttp
            ? `${url.host} is not HTTPS`
            : `${url.host} is on a ${addresses.map(kindOf)[0] ?? "reserved"} network, which this node may not use`,
        )
      const allowed = (address: string): boolean => {
        const kind = kindOf(address)
        if (kind === "reserved" || (plain && !options.allowHttp && kind !== "loopback"))
          return false
        return toNode || kind === "public" || kind === nodeKind
      }
      const host = url.hostname.replace(/^\[|\]$/g, "")
      // An address in the URL is never looked up.
      if (isIP(host) !== 0 && !allowed(host)) throw refusal([host])
      const lookup: LookupFunction = (name, how, done) =>
        (options.lookup ?? dns.lookup)(name, { ...how, all: true }, (error, found) => {
          if (error) return done(error, [])
          const usable = found.filter(({ address }) => allowed(address))
          const [first] = usable
          if (first === undefined) return done(refusal(found.map((f) => f.address)), [])
          return how.all ? done(null, usable) : done(null, first.address, first.family)
        })

      const { body } = init
      if (
        body !== undefined &&
        body !== null &&
        typeof body !== "string" &&
        !(body instanceof Uint8Array)
      )
        throw new TypeError("unsupported request body")
      const bytes = body ? Buffer.from(body as string | Uint8Array) : undefined
      const request = (plain ? http : https).request(
        url,
        {
          method: init.method ?? "GET",
          headers: {
            ...Object.fromEntries(new Headers(init.headers)),
            ...(bytes === undefined ? {} : { "content-length": String(bytes.length) }),
          },
          agent: false,
          lookup,
          ...(init.signal ? { signal: init.signal } : {}),
        },
        (message) => {
          if (toNode) nodeKind = kindOf(message.socket.remoteAddress ?? "")
          const status = message.statusCode ?? 0
          const headers = new Headers()
          for (const [name, values] of Object.entries(message.headersDistinct))
            for (const value of values ?? []) headers.append(name, value)
          // Nothing but the node has an error worth reading.
          const empty =
            [204, 205, 304].includes(status) || (!toNode && (status < 200 || status > 299))
          if (empty) message.resume()
          if (!toNode && empty) message.destroy()
          if (status < 200 || status > 599) return reject(new Error("invalid HTTP status"))
          const stream = empty ? null : (Readable.toWeb(message) as ReadableStream<Uint8Array>)
          resolve(new Response(stream, { status, headers }))
        },
      )
      request.on("error", (e) => {
        tell(url.host, e)
        reject(e)
      })
      request.end(bytes)
    })

  return {
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) =>
      connect(new URL(input instanceof Request ? input.url : input), init)) as typeof fetch,
    trust: (coordinatorUrl) => {
      const url = new URL(coordinatorUrl)
      if (url.protocol !== "https:" && !options.allowHttp && !isLocalhost(url))
        throw new Error(
          `${url.origin} is not HTTPS, so anyone on the way could read or change what passes; ask the node's owner for an https:// address (for development, ALLOW_HTTP=1 permits it)`,
        )
      nodeOrigin = url.origin
      nodeKind = "public"
    },
  }
}
