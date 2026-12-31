import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalBytes, digestOf, type ModelSpec } from "@schwartz/contracts"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { afterEach, expect, it, vi } from "vitest"
import { checkDriver } from "../src/doctor.ts"
import {
  addWeights,
  type Check,
  doctor,
  formatReport,
  loadMachine,
  saveModelSpec,
} from "../src/index.ts"
import { makeNetwork } from "../src/network.ts"
import { installStandIn } from "../src/testing/index.ts"
import { makeStub, type Options } from "./stub.ts"

afterEach(() => vi.unstubAllEnvs())
const temp = () => mkdtempSync(join(tmpdir(), "doctor-test-"))

/** Puts an `nvidia-smi` on the PATH that knows two questions. */
const withNvidia = (gpus: string, driver: string) => {
  const dir = temp()
  writeFileSync(
    join(dir, "nvidia-smi"),
    `#!/bin/sh\ncase "$1" in *driver_version*) printf '%s\\n' '${driver}';; *) printf '${gpus}';; esac\n`,
  )
  chmodSync(join(dir, "nvidia-smi"), 0o755)
  vi.stubEnv("PATH", `${dir}:${process.env["PATH"]}`)
}
const DEVICE = "  CUDA0: NVIDIA Example (24000 MiB, 23000 MiB free)"

const examine = async (
  options: Options & {
    readonly cuda?: boolean
    readonly joining?: boolean
    readonly chosen?: ReadonlyArray<ModelSpec>
    readonly weightsFile?: string
    /** Left by an earlier ticket. */
    readonly storageHost?: string
    /** A model spec file in a format this worker no longer runs. */
    readonly oldSpec?: object
  } = {},
) => {
  const standIn = await installStandIn(temp())
  if (options.cuda) {
    writeFileSync(join(standIn.env.RUNTIME_DIR, "libggml-cuda.so"), "")
    writeFileSync(join(standIn.env.RUNTIME_DIR, "libcudart.so.12"), "")
  }
  const stub = makeStub(options)
  const { home, coordinatorUrl, coordinatorPublicKey } = stub.config
  for (const spec of options.chosen ?? []) saveModelSpec(home, spec)
  if (options.oldSpec !== undefined) {
    mkdirSync(join(home, "models"), { recursive: true })
    const file = join(home, "models", `${digestOf(options.oldSpec)}.json`)
    writeFileSync(file, canonicalBytes(options.oldSpec))
  }
  if (options.storageHost !== undefined)
    writeFileSync(join(home, "storage-host"), `${options.storageHost}\n`)
  if (options.weightsFile !== undefined) await addWeights(home, options.weightsFile)
  const checks = await Effect.runPromise(
    doctor({
      home,
      runtime: { dir: standIn.env.RUNTIME_DIR, server: standIn.env.LLAMA_SERVER },
      node: { coordinatorUrl, coordinatorPublicKey },
      joining: options.joining ?? false,
    }).pipe(Effect.provide(stub.client)),
  )
  const check = (name: string): Check | undefined => checks.find((c) => c.name === name)
  return { checks, check, stub }
}

it("passes a machine that can work, and names every check once (SPEC §5.6)", async () => {
  const { modelSpec, weightsFile } = await installStandIn(temp())
  const { checks } = await examine({
    chosen: [modelSpec],
    weightsFile,
    models: () => [{ modelSpec, weightsSources: [] }],
  })
  expect(checks.map((c) => [c.name, c.status])).toEqual([
    ["runtime", "ok"],
    ["gpu", "ok"],
    ["weights", "ok"],
    ["disk", "ok"],
    ["node", "ok"],
    ["clock", "ok"],
    ["enrollment", "ok"],
  ])
})

it("names each chosen model that gets no work here, and a node that is too old (SPEC §5.6)", async () => {
  const { modelSpec } = await installStandIn(temp())
  const { check } = await examine({
    chosen: [modelSpec],
    models: () => [{ modelSpec: { ...modelSpec, name: "another" }, weightsSources: [] }],
  })
  expect(check("enrollment")).toMatchObject({ status: "ok" })
  expect(check("models")).toMatchObject({
    status: "warning",
    detail: expect.stringMatching(/^stand-in .*does not offer it/),
  })
  // An updated node to which no model has been added yet: the old choices are still named.
  const bare = await examine({ oldSpec: { ...modelSpec, maxTokens: 64 } })
  expect(bare.check("enrollment")).toMatchObject({
    status: "warning",
    fix: expect.stringMatching(/llamacpp .*[0-9a-f]{64}.*`runtime add-supported`/),
  })
  expect(bare.check("models")?.detail).toMatch(/^stand-in .*chosen again/)
  const outdated = await examine({ oldNode: true })
  expect(outdated.check("enrollment")).toMatchObject({
    status: "failure",
    detail: expect.stringContaining("ask its owner to update it"),
  })
})

it("does not ask, while joining, for the storage of the node before (SPEC §5.6)", async () => {
  const storageHost = "http://stub.test/s3"
  expect((await examine({ storageHost })).check("storage")).toBeDefined()
  expect((await examine({ storageHost, joining: true })).check("storage")).toBeUndefined()
})

it("tells a storage host that the worker itself refuses from one that does not answer (SPEC §5.2)", async () => {
  const { home, coordinatorPublicKey } = makeStub().config
  // An address of Tailscale's, which nobody is asked for here.
  writeFileSync(join(home, "storage-host"), "http://100.64.0.1:9000\n")
  const node = createServer((_req, res) => res.end())
  await new Promise<void>((r) => node.listen(0, "127.0.0.1", r))
  const coordinatorUrl = `http://127.0.0.1:${(node.address() as { port: number }).port}`
  const storage = async (joining: boolean) => {
    const { fetch, trust } = makeNetwork({ allowHttp: true })
    trust(coordinatorUrl)
    const checks = await Effect.runPromise(
      doctor({
        ...{ home, runtime: null, joining },
        // As launcher.sh asks before `join`: of no node at all.
        node: joining ? null : { coordinatorUrl, coordinatorPublicKey },
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      ),
    )
    return checks.find((c) => c.name === "storage")
  }
  try {
    expect(await storage(true)).toBeUndefined()
    expect(await storage(false)).toMatchObject({
      status: "failure",
      detail: expect.stringMatching(/100\.64\.0\.1:9000 is on a shared network/),
      fix: expect.stringContaining("node's owner"),
    })
  } finally {
    node.close()
  }
  // From a node that is silent the worker does not know yet which private networks are the node's.
  expect(await storage(false)).toMatchObject({ status: "note" })
})

it("every failure and warning comes with a fix", async () => {
  const { checks, check } = await examine({ cuda: true, clockAheadMs: 45_000 })
  expect(check("gpu")).toMatchObject({ status: "failure", fix: expect.stringContaining("--gpus") })
  expect(check("clock")).toMatchObject({
    status: "failure",
    detail: expect.stringMatching(/^this machine's clock is 4[45] s behind/),
  })
  // The node lists no model for this build: maybe its owner has not listed the build.
  expect(check("enrollment")).toMatchObject({ status: "warning" })
  for (const c of checks) if (c.status !== "ok") expect(c.fix, c.name).toBeTruthy()
  expect(formatReport(checks)).toMatch(/^FAILURE {2}clock .*\n +-> turn on time/m)
})

it("warns when the runtime finds fewer GPUs than the machine has", async () => {
  withNvidia("NVIDIA Example, 24000\\nNVIDIA Example, 24000\\n", "570.124.06")
  vi.stubEnv("STAND_IN_DEVICES", DEVICE)
  const { check } = await examine({ cuda: true })
  expect(check("driver")).toMatchObject({ status: "ok" })
  expect(check("gpu")).toMatchObject({
    status: "warning",
    detail: expect.stringContaining("1 of 2 GPUs"),
  })
})

it("fails only below the driver a CUDA version needs, and says which", () => {
  expect(checkDriver("525.60.12", "12")).toMatchObject({
    status: "failure",
    fix: expect.stringContaining("525.60.13"),
  })
  expect(checkDriver("525.60.13", "12").status).toBe("note")
  expect(checkDriver("570.124.06", "12").status).toBe("ok")
  expect(checkDriver("595.10", "12").status).toBe("ok")
  expect(checkDriver("579.99", "13").status).toBe("failure")
})

it("reports a runtime that does not start, a dead node and a refused machine", async () => {
  const stub = makeStub()
  const { home, coordinatorPublicKey } = stub.config
  loadMachine(home, coordinatorPublicKey, true, "cpu")
  const checks = await Effect.runPromise(
    doctor({
      home,
      runtime: { dir: temp(), server: "llama-server" },
      node: { coordinatorUrl: "http://stub.test/s3/none", coordinatorPublicKey },
      joining: false,
    }).pipe(Effect.provide(stub.client)),
  )
  expect(checks.find((c) => c.name === "runtime")).toMatchObject({ status: "failure" })
  stub.fail("nowhere", 1)
  const dead = await Effect.runPromise(
    doctor({
      home,
      runtime: null,
      node: { coordinatorUrl: "http://stub.test/nowhere", coordinatorPublicKey },
      joining: false,
    }).pipe(Effect.provide(stub.client)),
  )
  expect(dead.find((c) => c.name === "node")).toMatchObject({ status: "failure" })
  expect(dead.map((c) => c.name)).not.toContain("enrollment")
})
