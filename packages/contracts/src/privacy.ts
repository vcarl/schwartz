/**
 * Refuses host paths, hostnames, user names and emails in a result (SPEC §5.3 check 7, §5.6).
 * The worker runs it before sealing, with its own hostname and user name; intake runs it again.
 *
 * Two kinds of text, two strictness levels. The worker writes the header and error strings, so
 * any path or local hostname there is a leak. The model writes the outputs without ever seeing
 * the host, and honest answers mention `/usr/bin` or `threading.local`, so outputs are refused
 * only for a named home directory or an email address.
 */
import type { ResultBody } from "./result.ts"

/** `/Users/name`, `/home/name`, `C:\Users\name`. Not a URL path such as `example.org/home/x`. */
const HOME_PATH = /(?<![\w.-])(?:[A-Za-z]:)?[\\/]{1,2}(?:Users|home)[\\/]{1,2}[^\s\\/"'<>]/i
/** One character of the local part is enough, and keeps the search linear on hostile text. */
const EMAIL = /[\w.%+-]@((?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24})\b/gi
/** Reserved for documentation (RFC 2606); they reach nobody. */
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test|localhost)$/i

/** Absolute or home-relative, at the start of a word or after a flag's `=`. */
const ANY_PATH = /(?:^|[\s=,:;"'`([])(?:\/[^\s/]|~\/|\\\\\w|[A-Za-z]:[\\/])/
const LOCAL_HOST = /\b[a-z0-9-]{1,63}\.(?:local|localdomain|lan|internal|home|corp|home\.arpa)\b/i

const inModelText = (text: string): string | undefined => {
  if (HOME_PATH.test(text)) return "host path"
  for (const [, domain] of text.matchAll(EMAIL))
    if (domain !== undefined && !RESERVED_DOMAIN.test(domain)) return "email"
  return undefined
}

const inWorkerText = (text: string, identifiers: ReadonlyArray<string>): string | undefined => {
  if (ANY_PATH.test(text)) return "host path"
  if (LOCAL_HOST.test(text)) return "hostname"
  const words = new Set(text.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u))
  if (identifiers.some((id) => id !== "" && words.has(id.toLowerCase())))
    return "hostname or user name"
  return inModelText(text)
}

/**
 * Where a result holds private data, e.g. `execution 3 error: host path`. Never repeats the
 * data itself. `identifiers` are names only the caller knows: its hostname and user name.
 */
export const privacyProblems = (
  result: ResultBody,
  identifiers: ReadonlyArray<string> = [],
): Array<string> => {
  const problems: Array<string> = []
  const report = (at: string, found: string | undefined) => {
    if (found !== undefined) problems.push(`${at}: ${found}`)
  }
  const walk = (value: unknown, at: string): void => {
    if (typeof value === "string") report(at, inWorkerText(value, identifiers))
    else if (typeof value === "object" && value !== null)
      for (const [k, v] of Object.entries(value)) walk(v, `${at}.${k}`)
  }
  walk(result.header, "header")
  result.executions.forEach((e, i) => {
    report(`execution ${i} output`, inModelText(e.output))
    report(`execution ${i} reasoning`, inModelText(e.reasoning ?? ""))
    report(`execution ${i} rawOutput`, inModelText(e.rawOutput))
    report(`execution ${i} error`, inWorkerText(e.error ?? "", identifiers))
  })
  return problems
}
