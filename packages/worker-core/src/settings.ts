/** Which node a worker home belongs to. Pairing saves it, so `run` needs nothing else (SPEC §4.3). */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PublicKey, Token } from "@schwartz/contracts"
import { Schema } from "effect"
import { storageHostPath } from "./weights.ts"

const CoordinatorUrl = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter((s) => {
    const url = URL.parse(s)
    return (
      (url !== null && /^https?:$/.test(url.protocol) && url.username === "") ||
      "Expected an http(s) URL"
    )
  }),
)
export const NodeAddress = Schema.Struct({
  coordinatorUrl: CoordinatorUrl,
  coordinatorPublicKey: PublicKey,
})
export type NodeAddress = typeof NodeAddress.Type
const Pairing = Schema.Struct({
  ...NodeAddress.fields,
  token: Token,
  releaseKey: Schema.NullOr(PublicKey),
})

/**
 * The program that was installed by hand reads this file as later versions write it, so another form of
 * it raises the number in apps/worker/host (SPEC §5.8).
 */
const pathOf = (home: string) => join(home, "node.json")

export const saveNode = (home: string, node: NodeAddress): void => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(`${pathOf(home)}.tmp`, `${JSON.stringify(node)}\n`, { mode: 0o600 })
  renameSync(`${pathOf(home)}.tmp`, pathOf(home))
  // The next ticket says where this node keeps things.
  rmSync(storageHostPath(home), { force: true })
}

/** `COORDINATOR_URL` and `COORDINATOR_PUBLIC_KEY` win over what pairing saved, which is not even read then. Null if neither. */
export const readNode = (
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): NodeAddress | null => {
  const given = env["COORDINATOR_URL"] && env["COORDINATOR_PUBLIC_KEY"]
  const saved =
    !given && existsSync(pathOf(home))
      ? Schema.decodeUnknownSync(NodeAddress)(JSON.parse(readFileSync(pathOf(home), "utf8")))
      : undefined
  const coordinatorUrl = env["COORDINATOR_URL"] || saved?.coordinatorUrl
  const coordinatorPublicKey = env["COORDINATOR_PUBLIC_KEY"] || saved?.coordinatorPublicKey
  return coordinatorUrl === undefined || coordinatorPublicKey === undefined
    ? null
    : Schema.decodeUnknownSync(NodeAddress)({ coordinatorUrl, coordinatorPublicKey })
}

/** What `enrollArguments` in the contracts wrote, however the shell split it. */
export const parsePairing = (args: ReadonlyArray<string>) => {
  const value = (name: string) => {
    const found = args.filter((a) => a.startsWith(`--${name}=`))
    return found.length === 1 ? found[0]?.slice(name.length + 3) : undefined
  }
  const pairing = {
    coordinatorUrl: value("coordinator"),
    coordinatorPublicKey: value("coordinator-key"),
    token: value("token"),
    // Absent if the node offers no updates (SPEC §4.16).
    releaseKey: value("release-key") ?? null,
  }
  const decoded = Schema.decodeUnknownOption(Pairing)(pairing)
  // Nothing else may be set this way, and above all not the update mode.
  const expected = pairing.releaseKey === null ? 3 : 4
  return args.length === expected && decoded._tag === "Some" ? decoded.value : null
}
