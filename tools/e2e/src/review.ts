/**
 * Review artifacts: what a person judging a pull request looks at instead of logs. Everything here
 * is off unless `REVIEW_DIR` is set, which also says where the files go. Everything written is
 * public (the repository is), so text passes through `sanitize` first.
 */

import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { homedir, hostname, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import type { Page } from "playwright-core"

const dir = process.env["REVIEW_DIR"]
/** Where review files go; undefined when nobody asked for them. */
export const reviewDir: string | undefined = dir ? resolve(dir) : undefined

const regexSafe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Takes out what identifies the machine that ran the tests: home and temp directories, user and
 * host names, addresses other than loopback, and the tokens of invites and enrollment commands.
 */
export const sanitize = (text: string): string => {
  const names = [userInfo().username, hostname(), hostname().split(".")[0] ?? ""].filter(
    (n) => n.length >= 3 && n !== "root",
  )
  let out = text
  for (const [path, label] of [
    [homedir(), "~"],
    [tmpdir(), "<tmp>"],
  ] as const)
    if (path.length > 1) out = out.replaceAll(path, label)
  out = out
    .replace(/(?:\/private)?\/var\/folders\/[^\s'"]+/g, "<tmp>")
    .replace(/(--token=|token=|\/#\/sign-up\/)[^\s'"&]+/g, "$1<masked>")
    .replace(/\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b)\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
  for (const name of names)
    out = out.replace(new RegExp(`\\b${regexSafe(name)}\\b`, "gi"), "<host>")
  return out
}

/** Keeps the start and end of long output, and says how much went. */
export const shorten = (text: string, head = 25, tail = 15): string => {
  const lines = text.split("\n")
  if (lines.length <= head + tail + 5) return text
  const cut = lines.length - head - tail
  return [...lines.slice(0, head), `[... ${cut} lines cut ...]`, ...lines.slice(-tail)].join("\n")
}

const folder = async (name: string) => {
  const path = join(reviewDir ?? "", name)
  await mkdir(path, { recursive: true })
  return path
}

/** A screenshot of the page, numbered by `name`; `dark` takes it in dark mode. */
export const shot = async (page: Page, name: string, { dark = false } = {}) => {
  if (reviewDir === undefined) return
  const show = (display: string) =>
    page.evaluate(
      `(() => { const c = document.getElementById("review-caption"); if (c) c.style.display = "${display}" })()`,
    )
  await show("none")
  if (dark) await page.emulateMedia({ colorScheme: "dark" })
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(await folder("screenshots"), `${name}.png`), fullPage: true })
  if (dark) await page.emulateMedia({ colorScheme: "light" })
  await show("")
}

/** A line across the top of the page that says what the viewer is watching. Only when recording. */
export const caption = async (page: Page, text: string) => {
  if (reviewDir === undefined) return
  await page.evaluate(`(() => {
    let el = document.getElementById("review-caption")
    if (el === null) {
      el = document.createElement("div")
      el.id = "review-caption"
      el.setAttribute("aria-hidden", "true")
      el.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:99999;padding:10px 16px;background:#111;color:#fff;font:600 16px/1.3 system-ui,sans-serif;text-align:center"
      document.body.append(el)
    }
    el.textContent = ${JSON.stringify(text)}
  })()`)
}

/** Time to read what is on the screen. Only when recording; a few seconds in all. */
export const linger = async (page: Page, ms = 1500) => {
  if (reviewDir !== undefined) await page.waitForTimeout(ms)
}

/** The commands a person would run, with what they printed, as Markdown. */
export class Transcript {
  private readonly parts: Array<string> = []
  add(
    title: string,
    command: string,
    out: { stdout: string; stderr: string; code: number | string },
  ) {
    const body = [out.stdout, out.stderr].filter((t) => t.trim() !== "").join("\n")
    this.parts.push(
      [
        `### ${title}`,
        "",
        "```console",
        `$ ${sanitize(command)}`,
        sanitize(shorten(body.trimEnd())),
        "```",
        out.code === 0 ? "" : `\nExit code: ${out.code}`,
        "",
      ].join("\n"),
    )
  }
  note(text: string) {
    this.parts.push(`${text}\n`)
  }
  async write(name: string, heading: string, intro: string) {
    if (reviewDir === undefined) return
    await writeFile(
      join(await folder("transcript"), name),
      `# ${heading}\n\n${intro}\n\n${this.parts.join("\n")}`,
    )
  }
}

/**
 * `videos.html` and `screenshots.html`, each holding its files. GitHub opens an unzipped HTML
 * artifact in the browser, but downloads a video.
 */
export const writePages = async () => {
  if (reviewDir === undefined) return
  const page = async (
    folderName: string,
    extension: string,
    show: (data: string, title: string) => string,
  ) => {
    const from = join(reviewDir, folderName)
    const files = (await readdir(from).catch(() => []))
      .filter((f) => f.endsWith(`.${extension}`))
      .sort()
    if (files.length === 0) return
    const figures = await Promise.all(
      files.map(async (f) => {
        const data = (await readFile(join(from, f))).toString("base64")
        const title = f.slice(0, -extension.length - 1).replaceAll("-", " ")
        return `<figure><figcaption>${title}</figcaption>${show(data, title)}</figure>`
      }),
    )
    await writeFile(
      join(reviewDir, `${folderName}.html`),
      `<!doctype html><meta charset="utf-8"><title>Console ${folderName}</title>
<style>body{font:16px system-ui;margin:24px;max-width:1300px}figure{margin:0 0 32px}figcaption{font-weight:600;margin-bottom:8px}img,video{max-width:100%;border:1px solid #888}</style>
<h1>Console ${folderName}</h1>${figures.join("\n")}`,
    )
  }
  await page(
    "screenshots",
    "png",
    (data, title) => `<img alt="${title}" src="data:image/png;base64,${data}">`,
  )
  await page(
    "videos",
    "webm",
    (data) => `<video controls src="data:video/webm;base64,${data}"></video>`,
  )
}

/** Service logs, for a failed test only. */
export const writeLogs = async (test: string, logs: ReadonlyArray<readonly [string, string]>) => {
  if (reviewDir === undefined) return
  const where = await folder(join("logs", test.replace(/[^\w-]+/g, "-").slice(0, 80)))
  for (const [name, text] of logs) await writeFile(join(where, `${name}.log`), sanitize(text))
}

export const appendNote = async (name: string, text: string) => {
  if (reviewDir !== undefined) await appendFile(join(await folder("."), name), text)
}
