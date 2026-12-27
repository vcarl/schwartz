import { expect, it } from "vitest"
import { extractCode } from "./extract-code.ts"

it("takes the first fenced block, else code lines up to prose, else the whole output", () => {
  expect(extractCode("Sure.\n```python\nx = 1\n```\nDone.")).toBe("x = 1")
  expect(extractCode("def f():\n    return 1\nThat is it.")).toBe("def f():\n    return 1")
  expect(extractCode("  x = 1 \n")).toBe("x = 1")
})

it("is linear on a megabyte of fences (it took 54 s as a regex)", () => {
  const t = Date.now()
  extractCode("```\n".repeat(262_144))
  expect(Date.now() - t).toBeLessThan(2_000)
})

it("reads a fence the same way the regex did", () => {
  expect(extractCode("```js\nnope\n```py\nx = 1\n```")).toBe("x = 1")
  expect(extractCode("````\ny = 2\n```")).toBe("y = 2")
  expect(extractCode("```python\nunclosed")).toBe("```python\nunclosed")
})
