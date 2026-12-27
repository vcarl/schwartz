/** What this machine is (SPEC §4.3): nothing that names the host or its owner. */
import { execFileSync } from "node:child_process"
import os from "node:os"
import { type HardwareProfile, sortedGpus } from "@schwartz/contracts"

const GIB = 2 ** 30
const MIB = 2 ** 20

type Gpus = HardwareProfile["gpus"]

/** Printable, single-spaced, and short enough for its field. */
const label = (text: string, max: number) =>
  text
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, max)
    .trim()

/** A program's output, or null if it is not installed. */
const outputOf = (command: string, args: ReadonlyArray<string>): string | null => {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new Error(
      `${command} failed; run it by hand to see why (after a driver update, restart the machine)`,
    )
  }
}

/** `nvidia-smi --query-gpu=... --format=csv,noheader,nounits`, or null without an NVIDIA driver. */
export const nvidiaSmi = (fields: string): string | null =>
  outputOf("nvidia-smi", [`--query-gpu=${fields}`, "--format=csv,noheader,nounits"])

/**
 * One entry per line of `name, memory in MiB`. A device that shares the machine's memory reports
 * `[N/A]` and gets no entry, as the profile asks.
 */
export const parseGpus = (csv: string): Gpus => {
  const gpus = csv
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const [, name = "", memory = ""] = /^(.+), *([^,]+)$/.exec(line.trim()) ?? []
      const model = label(name, 128)
      if (model === "" || !/^(\d{1,9}|\[?N\/A\]?|\[Not Supported\])$/.test(memory))
        throw new Error("nvidia-smi listed a GPU in a format this worker does not know")
      const mib = Number(memory)
      return mib > 0 ? [{ model, memoryBytes: mib * MIB }] : []
    })
  if (gpus.length > 16) throw new Error("this worker supports at most 16 GPUs")
  return sortedGpus(gpus)
}

/** Node reports `unknown` for most ARM processors; lscpu knows the common ones by number. */
export const parseLscpu = (output: string): string => {
  const field = (name: string) =>
    label(new RegExp(`^ *${name}: *(.*)$`, "m").exec(output)?.[1] ?? "", 100)
  const [vendor, model] = [field("Vendor ID"), field("Model name")]
  return model !== "" && model !== "-" ? model : vendor
}

const chip = (): string => {
  const reported = label(os.cpus()[0]?.model ?? "", 128)
  if (reported !== "" && reported !== "unknown") return reported
  const listed = process.platform === "linux" ? outputOf("lscpu", []) : null
  return parseLscpu(listed ?? "") || `${process.arch} processor`
}

/**
 * Whole GiB: what the kernel keeps for itself changes with every update, and the hardware id must
 * not. A container's or service's memory limit counts, if it is lower.
 */
export const memoryBytes = (total = os.totalmem(), limit = process.constrainedMemory()): number =>
  Math.max(1, Math.round((limit > 0 ? Math.min(limit, total) : total) / GIB)) * GIB

/** GPUs count only for a runtime that uses them, and only memory of their own. */
export const probeHardware = (backend: string): HardwareProfile => ({
  chip: chip(),
  cpuCores: os.availableParallelism(),
  memoryBytes: memoryBytes(),
  gpus: backend === "cuda" ? parseGpus(nvidiaSmi("name,memory.total") ?? "") : [],
  os: label(`${os.type()} ${os.release()}`, 64),
})

/**
 * SPEC §4.11: the GPUs, counted, or else the processor; then memory and the runtime's backend, such
 * as `2x NVIDIA GPU, 24 GiB, cuda`. The memory is one GPU's own.
 */
export const hardwareClassOf = (profile: HardwareProfile, backend: string): string => {
  const kinds = new Map<string, number>()
  for (const gpu of profile.gpus) {
    const kind = `${gpu.model.slice(0, 60)}, ${Math.round(gpu.memoryBytes / GIB)} GiB`
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  const what =
    kinds.size > 0
      ? [...kinds].map(([kind, n]) => `${n}x ${kind}`).join(" + ")
      : `${profile.chip.slice(0, 80)}, ${Math.round(profile.memoryBytes / GIB)} GiB`
  return `${what.slice(0, 110)}, ${backend}`
}
