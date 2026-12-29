import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { digestBytes, generateKeyPair, signObject, updateIdOf } from "@schwartz/contracts"
import { describe, expect, it } from "vitest"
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
    expect(text(updateIdOf(update))).toContain("waits for your approval")
    expect(text(updateIdOf(update))).toContain("automatic mode")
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
    const { ino } = statSync(join(dir, "weights/big"))
    saveHome(dir)
    // They may be on another disk, where no link or copy is possible.
    expect(readdirSync(join(dir, "before-update")).sort()).toEqual(["machine-key.pem", "models"])
    // What an update may do to it.
    writeFileSync(join(dir, "machine-key.pem"), "other")
    chmodSync(join(dir, "machine-key.pem"), 0o644)
    writeFileSync(join(dir, "models/b.json"), "b")
    mkdirSync(join(dir, "new"))
    writeFileSync(join(dir, "weights/added"), "")
    restoreHome(dir)
    expect(readdirSync(dir).sort()).toEqual(["lock", "machine-key.pem", "models", "weights"])
    expect(readFileSync(join(dir, "machine-key.pem"), "utf8")).toBe("key")
    expect(statSync(join(dir, "machine-key.pem")).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(dir, "models"))).toEqual(["a.json"])
    expect(readdirSync(join(dir, "weights")).sort()).toEqual(["added", "big", "linked"])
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
    // As if it had stopped after deleting, and in the middle of copying.
    writeFileSync(join(dir, "machine-key.pem"), "ke")
    restoreHome(dir)
    expect(readFileSync(join(dir, "machine-key.pem"), "utf8")).toBe("key")
  })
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
