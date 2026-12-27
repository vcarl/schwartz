/** Reads a GGUF file's header, with no runtime (ggml `gguf.h`, versions 2 and 3, little-endian). */
import { closeSync, openSync, readSync } from "node:fs"
import { digestBytes } from "@schwartz/contracts"

const TEMPLATE_KEY = "tokenizer.chat_template"

/** SPEC §5.6: without one trailing newline, which Jinja ignores and llama-server does not report. */
export const templateDigest = (template: Uint8Array): string =>
  digestBytes(template.at(-1) === 0x0a ? template.subarray(0, -1) : template)
const MAX_KEYS = 65_536
const MAX_STRING = 16 * 1024 * 1024
const MAX_SHOWN = 256
const STRING = 8
const ARRAY = 9
/** Bytes of each fixed-size value type. */
const SIZES: Readonly<Record<number, number>> = {
  0: 1,
  1: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  7: 1,
  10: 8,
  11: 8,
  12: 8,
}

export interface GgufHeader {
  /** Digest of the template's UTF-8 bytes, as the worker computes it from `/props`; null if none. */
  readonly chatTemplateDigest: string | null
  /** Every scalar value but the template; long strings are cut. */
  readonly metadata: Readonly<Record<string, string | number | boolean>>
}

export const readGgufHeader = (path: string): GgufHeader => {
  const fd = openSync(path, "r")
  try {
    let at = 0
    let chunk = Buffer.alloc(0)
    let chunkAt = 0
    const read = (length: number): Buffer => {
      if (at < chunkAt || at + length > chunkAt + chunk.length) {
        const next = Buffer.alloc(Math.max(length, 1024 * 1024))
        chunk = next.subarray(0, readSync(fd, next, 0, next.length, at))
        chunkAt = at
        if (chunk.length < length) throw new Error("the GGUF header is cut short")
      }
      const bytes = chunk.subarray(at - chunkAt, at - chunkAt + length)
      at += length
      return bytes
    }
    const u32 = () => read(4).readUInt32LE()
    const count = (max: number, what: string): number => {
      const n = read(8).readBigUInt64LE()
      if (n > BigInt(max)) throw new Error(`the GGUF header has too many ${what}`)
      return Number(n)
    }
    const text = () => read(count(MAX_STRING, "characters in a string"))
    const scalar = (type: number): string | number | boolean => {
      const bytes = read(SIZES[type] ?? 0)
      switch (type) {
        case 0:
          return bytes.readUInt8()
        case 1:
          return bytes.readInt8()
        case 2:
          return bytes.readUInt16LE()
        case 3:
          return bytes.readInt16LE()
        case 4:
          return bytes.readUInt32LE()
        case 5:
          return bytes.readInt32LE()
        case 6:
          return bytes.readFloatLE()
        case 7:
          return bytes.readUInt8() !== 0
        case 10:
          return Number(bytes.readBigUInt64LE())
        case 11:
          return Number(bytes.readBigInt64LE())
        case 12:
          return bytes.readDoubleLE()
        default:
          throw new Error("the GGUF header has an unknown value type")
      }
    }

    if (read(4).toString("latin1") !== "GGUF") throw new Error("not a GGUF file")
    const version = u32()
    if (version !== 2 && version !== 3) throw new Error("unsupported GGUF version")
    read(8) // tensor count
    const keys = count(MAX_KEYS, "keys")
    const metadata: Array<[string, string | number | boolean]> = []
    let chatTemplateDigest: string | null = null
    for (let i = 0; i < keys; i++) {
      const key = text().toString("utf8")
      const type = u32()
      if (type === ARRAY) {
        const item = u32()
        const length = count(Number.MAX_SAFE_INTEGER, "items in an array")
        const size = SIZES[item]
        if (size !== undefined) at += length * size
        else if (item === STRING) for (let n = 0; n < length; n++) text()
        else throw new Error("the GGUF header has an unknown array type")
      } else if (type === STRING) {
        const value = text()
        if (key === TEMPLATE_KEY) chatTemplateDigest = templateDigest(value)
        else metadata.push([key, value.toString("utf8").slice(0, MAX_SHOWN)])
      } else metadata.push([key, scalar(type)])
    }
    return { chatTemplateDigest, metadata: Object.fromEntries(metadata) }
  } finally {
    closeSync(fd)
  }
}
