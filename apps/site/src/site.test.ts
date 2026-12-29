import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import { afterAll, beforeAll, expect, it } from "vitest"

let dist: string
beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "schwartz-site-"))
  await build({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    logLevel: "error",
    build: { outDir: dist, emptyOutDir: true },
  })
}, 60_000)
afterAll(() => rm(dist, { recursive: true, force: true }))

it.each(["", "vision/", "contribute/"])("/%s is complete as plain HTML", async (path) => {
  const html = await readFile(join(dist, path, "index.html"), "utf8")
  expect(html.match(/<h1[\s>]/g)).toHaveLength(1)
  expect(html).toMatch(/<title>[^<]+<\/title>/)
  expect(html).toMatch(/<meta\s+name="description"\s+content="[^"]+"/)
  expect(html).toMatch(new RegExp(`<link rel="canonical" href="https://[^/"]+/${path}"`))
  expect(html).not.toMatch(/<script/)
  expect(html, "a variable nobody set").not.toMatch(/%VITE_/)

  const internal = [...html.matchAll(/(?:href|src)="(\/[^"#]*)/g)].map((m) => m[1] ?? "")
  expect(internal.length).toBeGreaterThan(3)
  for (const link of internal)
    expect(existsSync(join(dist, link.endsWith("/") ? `${link}index.html` : link)), link).toBe(true)
})
