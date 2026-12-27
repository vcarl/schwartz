import { expect, it } from "vitest"
import { extractCode } from "./extract-code.ts"

it("takes the first fenced block, else code lines up to prose, else the whole output", () => {
  expect(extractCode("Sure.\n```python\nx = 1\n```\nDone.")).toBe("x = 1")
  expect(extractCode("def f():\n    return 1\nThat is it.")).toBe("def f():\n    return 1")
  expect(extractCode("  x = 1 \n")).toBe("x = 1")
})
