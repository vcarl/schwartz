/** Real connections on this machine; names resolve through a stand-in for DNS. */
import { EventEmitter } from "node:events"
import { createServer, type RequestListener, type Server } from "node:http"
import https from "node:https"
import type { AddressInfo } from "node:net"
import { afterEach, expect, it, vi } from "vitest"
import { AddressRefused, isAddressRefused, kindOf, makeNetwork } from "../src/network.ts"

const servers: Array<Server> = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})
const listen = async (answer: RequestListener = (_, res) => res.end("ok")) => {
  let hits = 0
  const server = createServer((req, res) => {
    hits += 1
    answer(req, res)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { port: (server.address() as AddressInfo).port, hits: () => hits }
}

/** Every name has a list of answers; each lookup takes the next, and the last one stays. */
const network = (names: Record<string, Array<string>>, allowHttp = true) => {
  const asked: Array<string> = []
  const lookup = (name: string, _: unknown, done: (e: null, found: Array<object>) => void) => {
    asked.push(name)
    const answers = names[name] ?? []
    const address = (answers.length > 1 ? answers.shift() : answers[0]) ?? "203.0.113.1"
    done(null, [{ address, family: address.includes(":") ? 6 : 4 }])
  }
  return { ...makeNetwork({ allowHttp, lookup: lookup as never }), asked }
}

it.each([
  ["93.184.216.34", "public"],
  ["2606:4700::1111", "public"],
  ["127.8.8.8", "loopback"],
  ["::1", "loopback"],
  ["10.1.2.3", "private"],
  ["172.31.255.255", "private"],
  ["172.32.0.1", "public"],
  ["192.168.65.254", "private"],
  ["fd00::1", "private"],
  ["169.254.169.254", "link-local"],
  ["fe80::1%en0", "link-local"],
  ["100.64.0.1", "shared"],
  ["100.128.0.1", "public"],
  ["fd7a:115c:a1e0::5", "shared"],
  ["fd7a:115c:a1e1::5", "private"],
  // Old and local ways to write an IPv4 address in an IPv6 one.
  ["::192.168.1.1", "reserved"],
  ["::ffff:0:192.168.1.1", "reserved"],
  ["64:ff9b:1::c0a8:101", "reserved"],
  // An IPv4 address inside an IPv6 one is still that address.
  ["::ffff:127.0.0.1", "loopback"],
  ["::ffff:c0a8:1", "private"],
  ["64:ff9b::a9fe:a9fe", "link-local"],
  ["64:ff9b::5db8:d822", "public"],
  ["0.0.0.0", "reserved"],
  ["::", "reserved"],
  ["2002:7f00:1::", "reserved"],
  ["224.0.0.1", "reserved"],
])("%s is %s", (address, kind) => {
  expect(kindOf(address)).toBe(kind)
})

it("does not connect to a private address a public node names (SPEC §5.2)", async () => {
  const inside = await listen()
  const { fetch } = network({ "storage.example": ["127.0.0.1"] })
  for (const host of [
    "storage.example",
    "127.0.0.1",
    "[::ffff:127.0.0.1]",
    "2130706433",
    "0.0.0.0",
  ]) {
    const refused = await fetch(`http://${host}:${inside.port}/x`, { method: "PUT" }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(isAddressRefused(refused), host).toBe(true)
  }
  expect(inside.hits()).toBe(0)
})

it("connects to the address it checked, whatever DNS says next (SPEC §5.2)", async () => {
  const inside = await listen()
  const node = await listen()
  // The name is loopback when checked and private afterwards.
  const { fetch, trust, asked } = network({ "rebind.example": ["127.0.0.1", "10.0.0.1"] })
  trust(`http://127.0.0.1:${node.port}`)
  await fetch(`http://127.0.0.1:${node.port}/`)
  expect((await fetch(`http://rebind.example:${inside.port}/`)).status).toBe(200)
  expect(asked).toEqual(["rebind.example"])
  await expect(fetch(`http://rebind.example:${inside.port}/`)).rejects.toBeInstanceOf(
    AddressRefused,
  )
})

it("a node on this machine may name storage here, but not elsewhere inside (SPEC §5.2)", async () => {
  const node = await listen()
  const storage = await listen()
  const { fetch, trust } = network({ "nas.example": ["192.168.1.5"] })
  trust(`http://127.0.0.1:${node.port}`)
  // Not on its word: only once the node has answered from there.
  await expect(fetch(`http://127.0.0.1:${storage.port}/`)).rejects.toBeInstanceOf(AddressRefused)
  await fetch(`http://127.0.0.1:${node.port}/`)
  expect((await fetch(`http://127.0.0.1:${storage.port}/`)).status).toBe(200)
  await expect(fetch("http://nas.example/")).rejects.toBeInstanceOf(AddressRefused)
})

it("names the private address that the container's guard refused, once (SPEC §5.6)", async () => {
  const told: Array<string> = []
  // Node.js's own, since no address on every machine refuses a connection like this.
  const unreachable = (address: string) =>
    Object.assign(new Error("no"), { code: "EHOSTUNREACH", address })
  const request = vi.spyOn(https, "request").mockImplementation((() => {
    const fake = Object.assign(new EventEmitter(), { end: () => {} })
    const [a, b, c] = ["192.168.1.7", "93.184.216.34", "100.64.0.9"].map(unreachable)
    setImmediate(() => fake.emit("error", told.length === 0 ? a : new AggregateError([a, b, c])))
    return fake
  }) as never)
  try {
    const { fetch } = makeNetwork({
      allowHttp: false,
      blocked: (host, address) => told.push(`${host} ${address}`),
    })
    for (let twice = 0; twice < 2; twice++)
      await expect(fetch("https://node.test/")).rejects.toThrow()
    expect(told).toEqual(["node.test 192.168.1.7", "node.test 100.64.0.9"])
  } finally {
    request.mockRestore()
  }
})

it("follows no redirect, and sends and reads bodies whole", async () => {
  const target = await listen()
  const node = await listen(async (req, res) => {
    if (req.url === "/away") {
      res.writeHead(307, { location: `http://127.0.0.1:${target.port}/` })
      return res.end()
    }
    const chunks: Array<Buffer> = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    res.writeHead(201, { "x-method": req.method ?? "" })
    return res.end(Buffer.concat(chunks))
  })
  const { fetch, trust } = network({})
  trust(`http://localhost:${node.port}`)
  const base = `http://127.0.0.1:${node.port}`
  trust(base)
  expect((await fetch(`${base}/away`, { method: "PUT", body: "x" })).status).toBe(307)
  expect(target.hits()).toBe(0)
  const body = new Uint8Array(300_000).fill(7)
  const echoed = await fetch(base, { method: "POST", body })
  expect([echoed.status, echoed.headers.get("x-method")]).toEqual([201, "POST"])
  expect(Buffer.from(await echoed.arrayBuffer()).equals(Buffer.from(body))).toBe(true)
  await expect(fetch(base, { signal: AbortSignal.abort() })).rejects.toThrow()
})

it("speaks plain HTTP only to this machine, unless told otherwise (SPEC §5.2)", async () => {
  const node = await listen()
  const strict = network({ localhost: ["127.0.0.1"], "node.example": ["203.0.113.9"] }, false)
  expect(() => strict.trust("http://node.example")).toThrow(/not HTTPS.*ALLOW_HTTP=1/)
  expect(() => strict.trust("http://192.168.1.2:8080")).toThrow(/not HTTPS/)
  for (const url of ["https://node.example", "http://[::1]:1", "http://localhost:1"])
    expect(() => strict.trust(url)).not.toThrow()
  strict.trust(`http://localhost:${node.port}`)
  expect((await strict.fetch(`http://localhost:${node.port}/`)).status).toBe(200)
  await expect(strict.fetch("http://node.example/")).rejects.toThrow(/not HTTPS/)
  expect(() => network({}).trust("http://node.example")).not.toThrow()
})
