/** What a worker holds on disk: weights, model specs and a runtime build, all by digest (SPEC §4.5, §5.6). */
import { createHash } from "node:crypto"
import {
  accessSync,
  constants,
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { copyFile } from "node:fs/promises"
import { basename, join, sep } from "node:path"
import { pipeline } from "node:stream/promises"
import {
  canonicalBytes,
  Digest,
  decodeCanonical,
  decodeStrict,
  digestBytes,
  digestOf,
  LIMITS,
  ModelSpec,
  WeightsSources,
} from "@schwartz/contracts"
import { Effect, Schema } from "effect"
import { readGgufHeader } from "./gguf.ts"

/** A container's user is often not the one who owns the host's file. */
export const requireReadable = (file: string): void => {
  try {
    accessSync(file, constants.R_OK)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EACCES") throw e
    const name = basename(file)
    throw new Error(
      `${name} cannot be read by the worker, which runs as another user; allow it with: chmod a+r '${name}' (a directory: chmod -R a+rX '${name}')`,
    )
  }
}

/** Room to leave on the disk besides the models. */
export const FREE_MARGIN_BYTES = 2 * 2 ** 30

export const hashFile = async (path: string, signal?: AbortSignal): Promise<string> => {
  const hash = createHash("sha256")
  const file = createReadStream(path, { highWaterMark: 1024 * 1024 })
  await (signal === undefined ? pipeline(file, hash) : pipeline(file, hash, { signal }))
  return hash.digest("hex")
}

/**
 * A runtime build's artifact digest: the digest of `[{path, sha256}, ...]` sorted by path (SPEC §4.5).
 * `within` limits it to these directories. A symlink counts as a file with its target's content, and its target must be inside the build.
 */
export const buildDigest = async (
  dir: string,
  within: ReadonlyArray<string> = ["."],
): Promise<string> => {
  const root = realpathSync(dir)
  const paths = within
    .flatMap((sub) => readdirSync(join(root, sub), { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .map((path) => path.split(sep).join("/"))
    .sort((a, b) => (a < b ? -1 : 1))
  if (paths.length === 0) throw new Error("the runtime build is empty")
  const files: Array<{ path: string; sha256: string }> = []
  for (const path of paths) {
    const real = realpathSync(join(root, path))
    if (!real.startsWith(root + sep)) throw new Error(`${path} points outside the runtime build`)
    if (!statSync(real).isFile()) throw new Error(`${path} is not a file`)
    files.push({ path, sha256: await hashFile(real) })
  }
  return digestOf(files)
}

/** Tells a file from a changed one without reading it: size, modification time and inode. */
export const fileStamp = (path: string): string => {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
  return stat === undefined ? "missing" : `${stat.size} ${stat.mtimeNs} ${stat.ino}`
}

export const modelSpecPath = (home: string, digest: string) =>
  join(home, "models", `${digest}.json`)
/** Beside the spec, since where its weights come from is no part of it (SPEC §5.4). */
const sourcesPath = (home: string, digest: string) => join(home, "models", `${digest}.sources.json`)
/** Where the node keeps inputs and results, as last seen: the origin only, for `doctor`. */
export const storageHostPath = (home: string) => join(home, "storage-host")
/** Another place for them raises the number in apps/worker/host (SPEC §5.8). */
export const weightsPath = (home: string, digest: string) => join(home, "weights", digest)

const SHARD = /-(\d{5})-of-(\d{5})\.gguf$/

/** The files of a split GGUF, given its first one by its usual name; any other file is alone. */
export const ggufSet = (file: string): ReadonlyArray<string> => {
  const [suffix, no, count] = SHARD.exec(file) ?? []
  if (suffix === undefined) return [file]
  if (no !== "00001") throw new Error("name the first file of a split model, -00001-of-...")
  const files = Array.from(
    { length: Number(count) },
    (_, i) => `${file.slice(0, -suffix.length)}-${String(i + 1).padStart(5, "0")}-of-${count}.gguf`,
  )
  const missing = files.find((f) => !existsSync(f))
  if (missing !== undefined) throw new Error(`${basename(missing)} is missing from the set`)
  return files
}

/**
 * The path to start the runtime with. llama-server finds the other files of a split model by the
 * first one's name, so the set gets links with such names in a directory of its own. The order and
 * number come from the files' own headers: the runtime does not always refuse an incomplete set.
 */
export const presentWeights = (
  home: string,
  specDigest: string,
  files: ReadonlyArray<string>,
): string => {
  const numbers = files.map((file) => {
    const { metadata } = readGgufHeader(file)
    if (Number(metadata["split.count"] ?? 1) !== files.length)
      throw new Error("the weights are not one complete set of files")
    return Number(metadata["split.no"] ?? 0)
  })
  if (files.some((_, i) => !numbers.includes(i)))
    throw new Error("the weights are not one complete set of files")
  const [only] = files
  if (only !== undefined && files.length === 1) return only
  const dir = join(home, "loaded", specDigest)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const name = (i: number) =>
    join(
      dir,
      `model-${[i + 1, files.length].map((n) => String(n).padStart(5, "0")).join("-of-")}.gguf`,
    )
  for (const [at, file] of files.entries()) symlinkSync(realpathSync(file), name(numbers[at] ?? 0))
  return name(0)
}

/**
 * Puts a file into the cache under its digest: a link, so that nothing is copied. `copy` is for a
 * container, where a link to the host's file would lead nowhere once the container ends.
 */
export const addWeights = async (home: string, file: string, copy = false): Promise<string> => {
  requireReadable(file)
  const real = realpathSync(file)
  const digest = await hashFile(real)
  const target = weightsPath(home, digest)
  mkdirSync(join(home, "weights"), { recursive: true, mode: 0o700 })
  if (existsSync(target) && realpathSync(target) === real) return digest
  // The link may be there and dangle, or name a file that has changed since.
  rmSync(target, { force: true })
  try {
    linkSync(real, target)
  } catch {
    if (!copy) symlinkSync(real, target)
    else {
      const { bavail, bsize } = statfsSync(join(home, "weights"))
      if (bavail * bsize < statSync(real).size + FREE_MARGIN_BYTES)
        throw new Error("not enough disk space to copy the weights")
      await copyFile(real, `${target}.copy`)
      if ((await hashFile(`${target}.copy`)) !== digest) {
        rmSync(`${target}.copy`)
        throw new Error("the file changed while it was copied")
      }
      renameSync(`${target}.copy`, target)
    }
  }
  return digest
}

/** Tells the worker about a model spec, so that it can advertise it. */
export const addModelSpec = async (home: string, file: string): Promise<string> => {
  requireReadable(file)
  if (statSync(file).size > LIMITS.blobBytes) throw new Error("the model spec is too large")
  const spec = await Effect.runPromise(
    decodeStrict(ModelSpec)(JSON.parse(readFileSync(file, "utf8"))),
  )
  return saveModelSpec(home, spec)
}

const replaceFile = (path: string, value: unknown) => {
  writeFileSync(`${path}.tmp`, canonicalBytes(value))
  renameSync(`${path}.tmp`, path)
}

export const saveSources = (home: string, digest: string, sources: WeightsSources): void =>
  replaceFile(sourcesPath(home, digest), sources)

/** Without `sources`, those it has stay. Takes the place of old-format files for the same weights. */
export const saveModelSpec = (home: string, spec: ModelSpec, sources?: WeightsSources): string => {
  const digest = digestOf(spec)
  mkdirSync(join(home, "models"), { recursive: true, mode: 0o700 })
  if (sources !== undefined) saveSources(home, digest, sources)
  replaceFile(modelSpecPath(home, digest), spec)
  for (const [old, { weightsDigests }] of oldModelSpecs(home))
    if (weightsDigests.every((w) => spec.weightsDigests.includes(w)))
      rmSync(modelSpecPath(home, old))
  return digest
}

const decodeSources = decodeCanonical(WeightsSources, LIMITS.blobBytes)

/** Where the node said this spec's weights come from. */
export const knownSources = (home: string, digest: string): WeightsSources => {
  const path = sourcesPath(home, digest)
  if (!existsSync(path)) return []
  return Effect.runSync(
    decodeSources(readFileSync(path)).pipe(Effect.orElseSucceed((): WeightsSources => [])),
  )
}

const decodeSpec = decodeCanonical(ModelSpec, LIMITS.blobBytes)

/** The spec files, whatever is in them, by the digest that names each. */
const specFiles = (home: string): ReadonlyArray<readonly [string, Uint8Array]> => {
  const dir = join(home, "models")
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /^[0-9a-f]{64}\.json$/.test(name))
    .map((name) => [name.slice(0, 64), readFileSync(join(dir, name))] as const)
    .filter(([digest, bytes]) => digestBytes(bytes) === digest)
}

/** Every model spec this worker was told about, by digest. A damaged file is left out. */
export const knownModelSpecs = (home: string): ReadonlyMap<string, ModelSpec> => {
  const specs = new Map<string, ModelSpec>()
  for (const [digest, bytes] of specFiles(home)) {
    const spec = Effect.runSync(Effect.option(decodeSpec(bytes)))
    if (spec._tag === "Some") specs.set(digest, spec.value)
  }
  return specs
}

const OldSpec = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, weightsDigests: Schema.Array(Digest) }),
)

/**
 * Specs saved in a format this worker no longer runs (SPEC §5.6). Their models have to be chosen
 * again; their weights stay until then.
 */
export const oldModelSpecs = (home: string): ReadonlyMap<string, typeof OldSpec.Type> => {
  const known = knownModelSpecs(home)
  const old = new Map<string, typeof OldSpec.Type>()
  for (const [digest, bytes] of specFiles(home)) {
    if (known.has(digest)) continue
    const spec = Schema.decodeUnknownOption(OldSpec)(Buffer.from(bytes).toString("utf8"))
    if (spec._tag === "Some") old.set(digest, spec.value)
  }
  return old
}

/** Digests of the known specs of this runtime family whose weights are in the cache. */
export const heldModelSpecs = (home: string, runtimeFamily: string): ReadonlyArray<string> =>
  [...knownModelSpecs(home)]
    .filter(
      ([, spec]) =>
        spec.runtimeFamily === runtimeFamily &&
        spec.weightsDigests.every((digest) => existsSync(weightsPath(home, digest))),
    )
    .map(([digest]) => digest)

/** Forgets a model spec, and deletes the weights no other known spec needs. */
export const dropModelSpec = (home: string, digest: string): void => {
  const chosen = () => new Map([...knownModelSpecs(home), ...oldModelSpecs(home)])
  const spec = chosen().get(digest)
  if (spec === undefined) throw new Error("this model was not chosen")
  rmSync(modelSpecPath(home, digest))
  rmSync(sourcesPath(home, digest), { force: true })
  rmSync(join(home, "loaded", digest), { recursive: true, force: true })
  const needed = new Set([...chosen().values()].flatMap((s) => s.weightsDigests))
  for (const file of spec.weightsDigests)
    if (!needed.has(file))
      for (const path of [weightsPath(home, file), `${weightsPath(home, file)}.part`])
        rmSync(path, { force: true })
}
