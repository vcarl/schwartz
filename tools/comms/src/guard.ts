/** What may never leave, whoever wrote it. The claims check is separate: it needs a model, this does not. */
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b(?:10|127)(?:\.\d{1,3}){3}\b|\b192\.168(?:\.\d{1,3}){2}\b|\b169\.254(?:\.\d{1,3}){2}\b/,
    "a private address",
  ],
  [/\b172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}\b/, "a private address"],
  [/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}\b/, "a private address"],
  [/\b[\w-]+\.(?:ts\.net|local|lan|internal)\b/i, "a private host name"],
  [/(?:\/Users|\/home)\/\w/, "a home directory"],
  [/[\w.+-]+@[\w-]+\.[a-z]{2,}/i, "an email address"],
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[a-z]-)\w{8}|-----BEGIN/, "a secret"],
  // Would notify whoever has that name. `@scope/package` in backticks is fine.
  [/(?:^|[^\w`/])@[a-z\d]/i, "an @name"],
]
const LINKS = ["https://github.com/vcarl/schwartz", "https://vcarl.com/evals"]

export const segments = (text: string) =>
  [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)].length

export const linksIn = (text: string) =>
  [...text.matchAll(/https?:\/\/[^\s<>()"'\]]+/g)].map((m) => ({
    url: m[0].replace(/[.,;:!?]+$/, ""),
    index: m.index,
  }))

/** Every reason not to publish `text`; empty when there is none. */
export const problems = (
  text: string,
  options: { privateTerms: ReadonlyArray<string>; maxSegments?: number },
): Array<string> => {
  const found = PATTERNS.filter(([pattern]) => pattern.test(text)).map(([, what]) => `has ${what}`)
  const lower = text.toLowerCase()
  // Not which one: this is printed, and may be pasted somewhere.
  if (options.privateTerms.some((term) => lower.includes(term.toLowerCase())))
    found.push("has a term from private-terms.txt, or this machine's name")
  for (const { url } of linksIn(text))
    if (!LINKS.some((ok) => url === ok || url.startsWith(`${ok}/`) || url.startsWith(`${ok}#`)))
      found.push(`links to ${url}, which is not one of our pages`)
  if (text.trim() === "") found.push("is empty")
  const length = segments(text)
  if (options.maxSegments !== undefined && length > options.maxSegments)
    found.push(`is ${length} characters long; the limit is ${options.maxSegments}`)
  return [...new Set(found)]
}
