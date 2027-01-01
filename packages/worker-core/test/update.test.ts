import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { digestBytes, generateKeyPair, signObject, updateIdOf } from "@schwartz/contracts"
import { Effect, Fiber, Logger } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fakeRuntimeLayer, maxBodySize, runForever, type WorkerConfig } from "../src/index.ts"
import { lockHome } from "../src/lock.ts"
import { readNode } from "../src/settings.ts"
import {
  askForUpdate,
  askRestart,
  describeOffer,
  fetchBundle,
  judge,
  restartAsked,
  restoreHome,
  saveHome,
  type UpdateSettings,
  updateSettings,
} from "../src/update.ts"
import { makeStub } from "./stub.ts"

const NOW = Date.parse("2026-06-10T00:00:00.000Z")
const [owner, thief] = [generateKeyPair(), generateKeyPair()]
const signed = (fields: { commit?: string; signedAt?: string } = {}, pair = owner) =>
  signObject(pair, {
    kind: "worker-update" as const,
    commit: "c".repeat(40),
    bundle: "b".repeat(64),
    size: 10,
    signedAt: "2026-06-02T00:00:00.000Z",
    releaseKey: pair.publicKey,
    ...fields,
  })
const settings = (fields: Partial<UpdateSettings> = {}): UpdateSettings => ({
  mode: "automatic",
  releaseKey: owner.publicKey,
  newest: null,
  failed: null,
  held: null,
  commit: "a".repeat(40),
  ...fields,
})
const state = (update: ReturnType<typeof signed>, fields: Partial<UpdateSettings> = {}) =>
  judge(update, settings(fields), NOW).state

describe("whether an update may be taken (SPEC §4.16)", () => {
  it("takes only what the pinned key signed", () => {
    expect(state(signed())).toBe("waiting")
    expect(state(signed(), { releaseKey: null })).toBe("no-key")
    expect(state(signed({}, thief))).toBe("refused")
    // The owner's name on the thief's signature, and the owner's signature on another commit.
    expect(state({ ...signed({}, thief), releaseKey: owner.publicKey })).toBe("refused")
    expect(state({ ...signed(), commit: "d".repeat(40) })).toBe("refused")
  })

  it("takes nothing signed before the newest it accepted, or far in the future", () => {
    const update = signed()
    const newest = (signedAt: string) => ({ newest: { signedAt, id: "e".repeat(64) } })
    expect(state(update, newest("2026-06-01T23:59:59.999Z"))).toBe("waiting")
    expect(state(update, newest(update.signedAt))).toBe("refused")
    expect(state(update, newest("2026-06-03T00:00:00.000Z"))).toBe("refused")
    // The newest itself still waits until it is installed.
    const same = { newest: { signedAt: update.signedAt, id: updateIdOf(update) } }
    expect(state(update, same)).toBe("waiting")
    expect(state(signed({ signedAt: "2026-06-10T23:00:00.000Z" }))).toBe("waiting")
    expect(state(signed({ signedAt: "2026-06-11T01:00:00.000Z" }))).toBe("refused")
  })

  it("goes back to an earlier commit only when that is signed anew", () => {
    const back = signed({ commit: "a".repeat(40), signedAt: "2026-06-05T00:00:00.000Z" })
    const newest = { signedAt: "2026-06-04T00:00:00.000Z", id: "e".repeat(64) }
    expect(state(back, { commit: "f".repeat(40), newest })).toBe("waiting")
    expect(state(back, { newest })).toBe("current")
  })

  it("asks the operator, in automatic mode too, about one that the command held back", () => {
    const update = signed()
    const text = (held: string | null, mode: "approve" | "automatic" = "automatic") => {
      const all = settings({ held, mode })
      return describeOffer(judge(update, all, NOW), all)
    }
    expect(text(null)).toContain("installed after the current job")
    expect(text(null, "approve")).toContain("waits for your approval")
    expect(text(updateIdOf(update))).toContain("does not install by itself")
    expect(text(updateIdOf(update))).toContain("automatic mode")
  })

  it("says that an update is approved only of that very one", () => {
    const update = signed()
    const text = (approved: string) => {
      const { mode, ...rest } = updateSettings({ UPDATE_APPROVED: approved })
      const all = { ...settings(), ...rest, mode, releaseKey: owner.publicKey }
      return describeOffer(judge(update, all, NOW), all)
    }
    expect(text(updateIdOf(update))).toContain("is approved")
    expect(text(updateIdOf(update))).not.toContain("waits for your approval")
    expect(text("e".repeat(64))).toContain("waits for your approval")
  })

  it("does not take what failed again", () => {
    expect(state(signed(), { failed: updateIdOf(signed()) })).toBe("failed")
  })
})

describe("settings from the command", () => {
  it("are automatic only if that is exactly what they say", () => {
    for (const mode of [undefined, "", "approve", "Automatic", "automatic "])
      expect(updateSettings({ UPDATE_MODE: mode }).mode).toBe("approve")
    expect(updateSettings({ UPDATE_MODE: "automatic" }).mode).toBe("automatic")
    expect(() => updateSettings({ UPDATE_NEWEST: "yesterday" })).toThrow("UPDATE_NEWEST")
    expect(() => updateSettings({ RELEASE_KEY: "x" })).toThrow("RELEASE_KEY")
  })
})

describe("what a hostile node answers", () => {
  const answers = (body: string, status = 200) =>
    (async () => new Response(body, { status })) as unknown as typeof fetch
  const ask = (body: string, status?: number) =>
    askForUpdate(answers(body, status), "https://node.example.org", settings())

  it("is an update, or nothing, or refused, but never installed by mistake", async () => {
    expect((await ask(JSON.stringify(signed()))).state).toBe("waiting")
    expect((await ask("", 404)).state).toBe("nothing")
    expect((await ask("<!doctype html>")).state).toBe("nothing")
    expect((await ask("[".repeat(100_000))).state).toBe("nothing")
    expect((await ask(JSON.stringify({ ...signed(), mode: "automatic" }))).state).toBe("refused")
    expect((await ask(JSON.stringify({ ...signed(), bundle: "../../x" }))).state).toBe("refused")
    await expect(ask("", 500)).rejects.toThrow("500")
  })

  it("is a bundle only if every byte is the signed one", async () => {
    const chunks: Array<Buffer> = []
    const sink = () => {
      chunks.length = 0
      return new Writable({
        write: (chunk, _, done) => {
          chunks.push(chunk)
          done()
        },
      })
    }
    const good = "0123456789"
    const digest = digestBytes(Buffer.from(good))
    const get = (body: string) =>
      fetchBundle(answers(body), "https://node.example.org", digest, good.length, sink())
    await get(good)
    expect(Buffer.concat(chunks).toString()).toBe(good)
    await expect(get("0123456780")).rejects.toThrow("not what the owner signed")
    await expect(get("012345678")).rejects.toThrow("not what the owner signed")
    await expect(get(good.repeat(1000))).rejects.toThrow("larger")
  })
})

describe("the worker's data during a trial (SPEC §5.8)", () => {
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "schwartz-home-"))
    writeFileSync(join(dir, "machine-key.pem"), "key", { mode: 0o600 })
    writeFileSync(join(dir, "lock"), "")
    mkdirSync(join(dir, "models"))
    writeFileSync(join(dir, "models/a.json"), "a")
    mkdirSync(join(dir, "weights"), { mode: 0o700 })
    writeFileSync(join(dir, "weights/big"), "weights")
    symlinkSync("/elsewhere/model.gguf", join(dir, "weights/linked"))
    return dir
  }

  it("comes back as it was, but for weights, which stay where they are", () => {
    const dir = home()
    writeFileSync(join(dir, "weights/grown"), "short")
    const { ino } = statSync(join(dir, "weights/big"))
    saveHome(dir)
    // They may be on another disk, where no link or copy is possible.
    expect(readdirSync(join(dir, "before-update")).sort()).toEqual([
      "before-update.weights",
      "machine-key.pem",
      "models",
    ])
    // What an update may do to it.
    writeFileSync(join(dir, "machine-key.pem"), "other")
    chmodSync(join(dir, "machine-key.pem"), 0o644)
    writeFileSync(join(dir, "models/b.json"), "b")
    mkdirSync(join(dir, "new"))
    writeFileSync(join(dir, "weights/added"), "")
    mkdirSync(join(dir, "weights/more/deep"), { recursive: true })
    writeFileSync(join(dir, "weights/grown"), "longer than it was")
    writeFileSync(join(dir, "lock-junk"), "junk")
    writeFileSync(join(dir, "before-update.junk"), "junk")
    restoreHome(dir)
    expect(readdirSync(dir).sort()).toEqual(["lock", "machine-key.pem", "models", "weights"])
    expect(readFileSync(join(dir, "machine-key.pem"), "utf8")).toBe("key")
    expect(statSync(join(dir, "machine-key.pem")).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(dir, "models"))).toEqual(["a.json"])
    expect(readdirSync(join(dir, "weights")).sort()).toEqual(["big", "linked"])
    expect(statSync(join(dir, "weights/big")).ino).toBe(ino)
    expect(readlinkSync(join(dir, "weights/linked"))).toBe("/elsewhere/model.gguf")
    // Nothing is saved now, so nothing changes.
    restoreHome(dir)
    expect(existsSync(join(dir, "machine-key.pem"))).toBe(true)
  })

  it("is saved without what is no file, so that nothing put there can stop an update", async () => {
    const dir = home()
    execFileSync("mkfifo", [join(dir, "pipe"), join(dir, "models/pipe")])
    const socket = createServer()
    await new Promise<void>((r) => socket.listen(join(dir, "s"), r))
    saveHome(dir)
    restoreHome(dir)
    await new Promise((r) => socket.close(r))
    expect(readdirSync(dir).sort()).toEqual(["lock", "machine-key.pem", "models", "weights"])
    expect(readdirSync(join(dir, "models"))).toEqual(["a.json"])
  })

  // What the version before finds, whatever the new one did in its trial, but for the copy.
  it.each<[string, (dir: string) => void]>([
    ["a garbled lock", (dir) => writeFileSync(join(dir, "lock"), "x".repeat(5000))],
    [
      "a directory as the lock",
      (dir) => {
        unlinkSync(join(dir, "lock"))
        mkdirSync(join(dir, "lock/full"), { recursive: true })
      },
    ],
    [
      "directories that nobody may enter",
      (dir) => {
        mkdirSync(join(dir, "closed/deep"), { recursive: true })
        chmodSync(join(dir, "closed/deep"), 0)
        chmodSync(join(dir, "closed"), 0)
        chmodSync(join(dir, "weights"), 0)
        chmodSync(dir, 0)
      },
    ],
    ...["weights", "lock", "models", "machine-key.pem", "before-update.returning"].map(
      (name): [string, (dir: string) => void] => [
        `a link to itself as ${name}`,
        (dir) => {
          rmSync(join(dir, name), { recursive: true, force: true })
          symlinkSync(name, join(dir, name))
        },
      ],
    ),
    [
      "a link to all of the data as the weights",
      (dir) => {
        rmSync(join(dir, "weights"), { recursive: true })
        symlinkSync(".", join(dir, "weights"))
      },
    ],
    [
      "a file as the weights",
      (dir) => {
        renameSync(join(dir, "weights"), join(dir, "elsewhere"))
        writeFileSync(join(dir, "weights"), "")
      },
    ],
  ])("comes back over %s", async (_what, spoil) => {
    const dir = home()
    saveHome(dir)
    writeFileSync(join(dir, "machine-key.pem"), "other")
    spoil(dir)
    await Effect.runPromise(
      lockHome(dir).pipe(Effect.andThen(Effect.sync(() => restoreHome(dir))), Effect.scoped),
    )
    expect(readFileSync(join(dir, "machine-key.pem"), "utf8")).toBe("key")
    expect(readdirSync(dir)).not.toContain("closed")
    mkdirSync(join(dir, "weights/usable"), { recursive: true })
    // And it is a lock again.
    await expect(
      Effect.runPromise(lockHome(dir).pipe(Effect.andThen(lockHome(dir)), Effect.scoped)),
    ).rejects.toThrow("another worker")
  })

  it("is never put back from a copy that is half deleted", () => {
    const dir = home()
    // What stopping while the copy is deleted leaves behind.
    mkdirSync(join(dir, "before-update.tmp"))
    writeFileSync(join(dir, "before-update.tmp/hardware-id"), "")
    restoreHome(dir)
    expect(readFileSync(join(dir, "machine-key.pem"), "utf8")).toBe("key")
  })

  it("comes back even if restoring stopped half way", () => {
    const dir = home()
    saveHome(dir)
    // As if it had stopped after deleting, and after some of it was in its place again.
    rmSync(join(dir, "machine-key.pem"))
    rmSync(join(dir, "models"), { recursive: true })
    rmSync(join(dir, "before-update/before-update.weights"))
    renameSync(join(dir, "before-update"), join(dir, "before-update.returning"))
    renameSync(join(dir, "before-update.returning/models"), join(dir, "models"))
    restoreHome(dir)
    expect(readFileSync(join(dir, "machine-key.pem"), "utf8")).toBe("key")
    expect(readdirSync(join(dir, "models"))).toEqual(["a.json"])
    expect(readdirSync(dir).sort()).toEqual(["lock", "machine-key.pem", "models", "weights"])
  })

  it("takes its place again without a copy, so that a full disk does not matter", () => {
    const dir = home()
    chmodSync(join(dir, "models"), 0o500)
    saveHome(dir)
    const inode = (path: string) => statSync(join(dir, path)).ino
    const [key, models] = [inode("before-update/machine-key.pem"), inode("before-update/models")]
    restoreHome(dir)
    expect([inode("machine-key.pem"), inode("models")]).toEqual([key, models])
    expect(statSync(join(dir, "models")).mode & 0o777).toBe(0o500)
    chmodSync(join(dir, "models"), 0o700)
  })

  it("comes back with a link in place of the weights, if there was one", () => {
    const dir = home()
    const disk = mkdtempSync(join(tmpdir(), "schwartz-disk-"))
    rmSync(join(dir, "weights"), { recursive: true })
    symlinkSync(disk, join(dir, "weights"))
    writeFileSync(join(disk, "big"), "weights")
    saveHome(dir)
    rmSync(join(dir, "weights"))
    mkdirSync(join(dir, "weights"))
    restoreHome(dir)
    expect(readlinkSync(join(dir, "weights"))).toBe(disk)
    expect(readdirSync(disk)).toEqual(["big"])
  })
})

it("waits for no pipe that an update put in the data (SPEC §5.2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "schwartz-home-"))
  execFileSync("mkfifo", [join(dir, "restart"), join(dir, "node.json")])
  askRestart(dir, "mark")
  expect(readFileSync(join(dir, "restart"), "utf8")).toBe("mark")
  const node = {
    coordinatorUrl: "https://node.example.org",
    coordinatorPublicKey: owner.publicKey,
  }
  expect(
    readNode(dir, {
      COORDINATOR_URL: node.coordinatorUrl,
      COORDINATOR_PUBLIC_KEY: node.coordinatorPublicKey,
    }),
  ).toEqual(node)
})

it("a restart counts once, and only if the command did not know of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "schwartz-home-"))
  expect(restartAsked(dir, "")).toBe(false)
  askRestart(dir, "1-1")
  // The command looked after that, be it in the same second.
  expect(restartAsked(dir, "1-1")).toBe(false)
  askRestart(dir, "1-2")
  expect(restartAsked(dir, "1-1")).toBe(true)
  expect(restartAsked(dir, "1-1")).toBe(false)
  // Left behind by something else, it ends one start and not every one.
  mkdirSync(join(dir, "restart"))
  expect(restartAsked(dir, "1-1")).toBe(true)
  expect(restartAsked(dir, "1-1")).toBe(false)
})

describe("a running worker asks for an update (SPEC §5.8)", () => {
  afterEach(() => vi.useRealTimers())

  /** On a fake clock, so that no machine is too slow for it: until the worker ends, or `done`. */
  const running = async (
    stub: ReturnType<typeof makeStub>,
    config: Partial<WorkerConfig>,
    logs: Array<string>,
    done: () => boolean = () => false,
  ) => {
    const capture = Logger.layer([
      Logger.make(({ message }) => void logs.push([message].flat().join(" "))),
    ])
    let over = false
    const ended = Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* Effect.forkChild(
          runForever({ ...stub.config, pollSeconds: 30, ...config }),
        )
        while (!done() && worker.pollUnsafe() === undefined) yield* Effect.sleep(1_000)
        return done() ? yield* Fiber.interrupt(worker) : yield* Fiber.join(worker)
      }).pipe(
        Effect.provide(fakeRuntimeLayer({ delayMs: 0 })),
        Effect.provide(stub.client),
        Effect.provide(capture),
        maxBodySize,
      ),
    ).finally(() => {
      over = true
    })
    while (!over) await vi.advanceTimersByTimeAsync(1_000)
    return ended
  }
  const polls = (stub: ReturnType<typeof makeStub>) =>
    stub.kinds().filter((kind) => kind === "poll").length

  it("again at the next poll if that fails, and says so once", async () => {
    vi.useFakeTimers()
    const stub = makeStub({ idle: () => true })
    const logs: Array<string> = []
    const said = () => logs.filter((line) => line.includes("for an update"))
    let failures = 0
    let answers = 0
    let pollsThen = 0
    const fetch = (async () => {
      // It goes on failing for a while after it was logged.
      if (said().length === 0 || failures < 10) {
        failures++
        return new Response(null, { status: 502 })
      }
      answers++
      pollsThen ||= polls(stub)
      return new Response(null, { status: 404 })
    }) as unknown as typeof globalThis.fetch
    await running(
      stub,
      { fetch, updateSeconds: 86_400 },
      logs,
      () => answers > 0 && polls(stub) > pollsThen + 5,
    )
    expect(said()).toEqual([expect.stringContaining("the node answers HTTP 502")])
    // Then it is content for as long as ever.
    expect(answers).toBe(1)
    expect(stub.updateStatuses).toHaveLength(1)
  })

  it("without a word when the node is down, which the poll reports", async () => {
    vi.useFakeTimers()
    const stub = makeStub({ idle: () => true })
    const logs: Array<string> = []
    let down = true
    let asked = 0
    stub.fail("poll", Number.POSITIVE_INFINITY)
    const fetch = (async () => {
      asked++
      if (down) throw new TypeError("fetch failed")
      return new Response(null, { status: 404 })
    }) as unknown as typeof globalThis.fetch
    await running(stub, { fetch }, logs, () => {
      // It comes back during a poll, after another request for an update has failed.
      if (asked === 4 && down) {
        down = false
        stub.fail("poll", 0)
      }
      return stub.updateStatuses.length > 0
    })
    expect(asked).toBe(5)
    expect(logs.some((line) => line.startsWith("poll failed"))).toBe(true)
    expect(logs.filter((line) => line.includes("update"))).toEqual([])
  })

  it("and reports its version at once, but does not end again at once for an update", async () => {
    vi.useFakeTimers({ now: NOW })
    const stub = makeStub({ idle: () => true })
    const logs: Array<string> = []
    const fetch = (async () => Response.json(signed())) as unknown as typeof globalThis.fetch
    const start = Date.now()
    const updates = settings()
    expect(await running(stub, { fetch, updates, updateSeconds: 600 }, logs)).toBe("update")
    expect(Date.now() - start).toBeGreaterThanOrEqual(600_000)
    const [first, ...later] = stub.updateStatuses
    expect(first?.body).toMatchObject({ commit: updates.commit, state: "waiting" })
    expect((first?.at ?? 0) - start).toBeLessThan(300_000)
    expect(later).toHaveLength(1)
    // Said when it is true.
    expect(logs.filter((line) => line.includes("installed after the current job"))).toHaveLength(1)
  })
})
