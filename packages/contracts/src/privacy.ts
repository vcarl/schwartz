/**
 * Refuses host paths, hostnames, user names and emails in a result (SPEC §5.3 check 7, §5.6).
 * The worker runs it before sealing, with its own hostname and user name; intake runs it again.
 *
 * Two kinds of text, two strictness levels. The worker writes the header and error strings, so
 * any path, local hostname or email there is a leak. The model writes the outputs without ever
 * seeing the host, and honest answers mention `/home/user` or `git@github.com`, so outputs are
 * refused only for the caller's own identifiers. Intake has none, so it lets outputs through.
 */
import type { Execution, ResultBody, ResultHeader } from "./result.ts"

/** `/Users/name`, `/home/name`, `C:\Users\name`. Not a URL path such as `example.org/home/x`. */
const HOME_PATH = /(?<![\w.-])(?:[A-Za-z]:)?[\\/]{1,2}(?:Users|home)[\\/]{1,2}[^\s\\/"'<>]/i
/** One character of the local part is enough, and keeps the search linear on hostile text. */
const EMAIL = /[\w.%+-]@((?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24})\b/gi
/** Reserved for documentation (RFC 2606); they reach nobody. */
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test|localhost)$/i

/** Absolute or home-relative, at the start of a word or after a flag's `=`. */
const ANY_PATH = /(?:^|[\s=,:;"'`([])(?:\/[^\s/]|~\/|\\\\\w|[A-Za-z]:[\\/])/
const WORD = /[\p{L}\p{N}_]/u
const LOCAL_HOST = /\b[a-z0-9-]{1,63}\.(?:local|localdomain|lan|internal|home|corp|home\.arpa)\b/i

/** Exact case, whole words: a user called `ada` must not make every answer naming Ada fail. */
const inModelText = (text: string, identifiers: ReadonlyArray<string>): string | undefined =>
  identifiers.some((id) => {
    if (id === "") return false
    for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1))
      if (!WORD.test(text[at - 1] ?? "") && !WORD.test(text[at + id.length] ?? "")) return true
    return false
  })
    ? "this machine's hostname, user name or home directory"
    : undefined

const inWorkerText = (text: string, identifiers: ReadonlyArray<string>): string | undefined => {
  if (ANY_PATH.test(text) || HOME_PATH.test(text)) return "host path"
  if (LOCAL_HOST.test(text)) return "hostname"
  const words = new Set(text.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u))
  if (identifiers.some((id) => id !== "" && words.has(id.toLowerCase())))
    return "hostname or user name"
  for (const [, domain] of text.matchAll(EMAIL))
    if (domain !== undefined && !RESERVED_DOMAIN.test(domain)) return "email"
  return undefined
}

/** Private data in a header, e.g. `header.hardwareProfile.chip: email`. */
export const headerPrivacyProblems = (
  header: ResultHeader,
  identifiers: ReadonlyArray<string> = [],
): Array<string> => {
  const walk = (value: unknown, at: string): Array<string> => {
    if (typeof value === "string") {
      const found = inWorkerText(value, identifiers)
      return found === undefined ? [] : [`${at}: ${found}`]
    }
    return typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([k, v]) => walk(v, `${at}.${k}`))
      : []
  }
  return walk(header, "header")
}

/** Private data in one execution, e.g. `execution 3 error: host path`. */
export const executionPrivacyProblems = (
  e: Execution,
  index: number,
  identifiers: ReadonlyArray<string> = [],
): Array<string> =>
  Object.entries({
    output: inModelText(e.output, identifiers),
    reasoning: inModelText(e.reasoning ?? "", identifiers),
    rawOutput: inModelText(e.rawOutput, identifiers),
    error: inWorkerText(e.error ?? "", identifiers),
  }).flatMap(([field, found]) =>
    found === undefined ? [] : [`execution ${index} ${field}: ${found}`],
  )

/**
 * Where a result holds private data. Never repeats the data itself. `identifiers` are what only
 * the caller knows: its hostname, user name and home.
 */
export const privacyProblems = (
  { header, executions }: ResultBody,
  identifiers: ReadonlyArray<string> = [],
): Array<string> => [
  ...headerPrivacyProblems(header, identifiers),
  ...executions.flatMap((e, i) => executionPrivacyProblems(e, i, identifiers)),
]
