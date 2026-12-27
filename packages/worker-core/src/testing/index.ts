/** Test support: a runtime build, weights and model spec that need no model. */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { digestBytes, type ModelSpec } from "@schwartz/contracts"
import { buildDigest } from "../weights.ts"

/** What the stand-in reports from `/props` unless told otherwise. */
export const STAND_IN_TEMPLATE =
  "{% for m in messages %}<|{{ m.role }}|>{{ m.content }}\n{% endfor %}<|assistant|>"

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const u64 = (n: number) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
const text = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])

/** A real GGUF header with no tensors. `split` makes it one file of a set, counted from 0. */
export const standInGguf = (
  template = STAND_IN_TEMPLATE,
  split?: { readonly no: number; readonly count: number },
): Buffer =>
  Buffer.concat([
    Buffer.from("GGUF"),
    u32(3),
    u64(0),
    u64(split === undefined ? 4 : 6),
    ...[text("general.architecture"), u32(8), text("stand-in")],
    ...[text("stand-in.context_length"), u32(4), u32(4096)],
    ...[text("tokenizer.ggml.tokens"), u32(9), u32(8), u64(2), text("a"), text("b")],
    // Real files end the template with a newline that llama-server does not report.
    ...[text("tokenizer.chat_template"), u32(8), text(`${template}\n`)],
    ...(split === undefined
      ? []
      : [text("split.no"), u32(4), u32(split.no), text("split.count"), u32(4), u32(split.count)]),
  ])

export interface StandIn {
  /** For the worker process. The stand-in's own switches (`STAND_IN_*`) go next to these. */
  readonly env: { readonly RUNTIME: string; RUNTIME_DIR: string; readonly LLAMA_SERVER: string }
  /** For `coordinator runtime add` and `worker weights add`. */
  readonly runtimeBuild: string
  readonly weightsFile: string
  /** For `coordinator model add` and `worker model add`. */
  readonly modelSpec: ModelSpec
}

/** Writes a runtime build holding only the stand-in server, and a weights file, under `dir`. */
export const installStandIn = async (dir: string): Promise<StandIn> => {
  const runtimeDir = join(dir, "stand-in-build")
  const weightsFile = join(dir, "stand-in.gguf")
  mkdirSync(runtimeDir, { recursive: true })
  copyFileSync(
    fileURLToPath(new URL("./llama-server.mjs", import.meta.url)),
    join(runtimeDir, "llama-server.mjs"),
  )
  writeFileSync(weightsFile, standInGguf())
  const runtimeBuild = await buildDigest(runtimeDir)
  return {
    env: { RUNTIME: "llamacpp", RUNTIME_DIR: runtimeDir, LLAMA_SERVER: "llama-server.mjs" },
    runtimeBuild,
    weightsFile,
    modelSpec: {
      kind: "model-spec",
      name: "stand-in",
      weightsDigests: [digestBytes(standInGguf())],
      weightsSources: [],
      runtimeFamily: "llamacpp",
      runtimeBuilds: [runtimeBuild],
      chatTemplateDigest: digestBytes(Buffer.from(STAND_IN_TEMPLATE)),
      sampling: { temperature: 0, topP: 1, topK: 0, minP: 0 },
      systemPrompt: "Answer with the answer only.",
      contextSize: 4096,
      maxTokens: 64,
    },
  }
}
