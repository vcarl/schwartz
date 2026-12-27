import { HardwareProfile } from "@schwartz/contracts"
import { Schema } from "effect"
import { expect, it } from "vitest"
import {
  hardwareClassOf,
  memoryBytes,
  parseGpus,
  parseLscpu,
  probeHardware,
} from "../src/hardware.ts"

const GIB = 2 ** 30
const profile = (csv: string) => ({ ...probeHardware("cpu"), gpus: parseGpus(csv) })

it("lists each NVIDIA device from nvidia-smi, in one order (SPEC §4.3)", () => {
  const gpus = parseGpus("NVIDIA Example B, 24576\nNVIDIA Example A, 16384\n")
  expect(gpus).toEqual([
    { model: "NVIDIA Example A", memoryBytes: 16 * GIB },
    { model: "NVIDIA Example B", memoryBytes: 24 * GIB },
  ])
  expect(parseGpus("")).toEqual([])
  // Memory shared with the processor is not the GPU's own.
  expect(parseGpus("NVIDIA Example C, [N/A]\n")).toEqual([])
})

it.each(["No devices were found", "NVIDIA A, lots", "\u0007, 1", "a, 1\n".repeat(17)])(
  "refuses nvidia-smi output %j",
  (csv) => {
    expect(() => parseGpus(csv)).toThrow()
  },
)

it("names the hardware class by count, model, memory and backend (SPEC §4.11)", () => {
  const two = profile("NVIDIA Example, 24564\nNVIDIA Example, 24564\n")
  expect(hardwareClassOf(two, "cuda")).toBe("2x NVIDIA Example, 24 GiB, cuda")
  const mixed = profile("NVIDIA B, 16384\nNVIDIA A, 8192\n")
  expect(hardwareClassOf(mixed, "cuda")).toBe("1x NVIDIA A, 8 GiB + 1x NVIDIA B, 16 GiB, cuda")
  const long = profile(
    Array.from({ length: 16 }, (_, i) => `${"x".repeat(100)}${i}, 1024`).join("\n"),
  )
  expect(hardwareClassOf(long, "cuda").length).toBeLessThanOrEqual(128)
  expect(hardwareClassOf(long, "cuda")).toMatch(/, cuda$/)
  expect(
    hardwareClassOf({ ...two, chip: "Example CPU", memoryBytes: 8 * GIB, gpus: [] }, "cpu"),
  ).toBe("Example CPU, 8 GiB, cpu")
})

it("names an ARM processor from lscpu", () => {
  // Newer versions indent it.
  expect(parseLscpu("Vendor ID:   ARM\n  Model name:  Neoverse-N1\n")).toBe("Neoverse-N1")
  expect(parseLscpu("Vendor ID:  ARM\nModel name:  Neoverse-N1\n")).toBe("Neoverse-N1")
  expect(parseLscpu("Vendor ID:  Apple\nModel name:  -\n")).toBe("Apple")
  expect(parseLscpu("")).toBe("")
})

it("rounds memory to GiB, so a kernel update is not new hardware, and respects a limit", () => {
  expect(memoryBytes(62.6 * GIB, 0)).toBe(63 * GIB)
  expect(memoryBytes(62.7 * GIB, 0)).toBe(63 * GIB)
  expect(memoryBytes(62.6 * GIB, 8 * GIB)).toBe(8 * GIB)
  // An unlimited cgroup reports an enormous number.
  expect(memoryBytes(62.6 * GIB, 2 ** 63)).toBe(63 * GIB)
})

it("probes this machine into a valid profile", () => {
  const here = Schema.decodeUnknownSync(HardwareProfile)(probeHardware("cpu"))
  expect(here.chip).not.toBe("unknown")
  expect(here.gpus).toEqual([])
})
