import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8")
/** As GitHub makes them. */
const anchorsIn = (markdown: string) =>
  [...markdown.matchAll(/^#+ (.+)$/gm)].map(([, title = ""]) =>
    title
      .toLowerCase()
      .replace(/[^\w\- ]/g, "")
      .replaceAll(" ", "-"),
  )

it.each([
  "apps/site/index.html",
  "apps/site/contribute/index.html",
  "apps/site/vision/index.html",
  "apps/console/src/pages.tsx",
  "README.md",
  "docs/JOIN.md",
  "docs/JOIN-REFERENCE.md",
])("%s links to headings that are in docs/", (page) => {
  for (const [, file, anchor] of read(page).matchAll(
    /(?:docs\/|\]\()([A-Z-]+\.md)(?:#([\w-]+))?/g,
  )) {
    const markdown = read(`docs/${file}`)
    if (anchor !== undefined) expect(anchorsIn(markdown), `${file}#${anchor}`).toContain(anchor)
  }
})
