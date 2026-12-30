/**
 * What the program that was installed by hand has to understand of the data of every later version
 * (SPEC §5.8). It is not updated with them, so a machine with an older one must not take a version that
 * writes another form: that is what the number in apps/worker/host is for.
 *
 * If this fails because you changed a form: raise that number, then write the new form and number here.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateKeyPair } from "@schwartz/contracts"
import { addWeights, askRestart, loadMachine, lockHome, saveNode } from "@schwartz/worker-core"
import { Effect } from "effect"
import { expect, it } from "vitest"

it("the forms that go with the number in apps/worker/host", async () => {
  const home = mkdtempSync(join(tmpdir(), "schwartz-forms-"))
  try {
    const coordinatorPublicKey = generateKeyPair().publicKey
    saveNode(home, { coordinatorUrl: "https://node.example.org", coordinatorPublicKey })
    loadMachine(home, coordinatorPublicKey, true, "cpu")
    askRestart(home, "mark")
    writeFileSync(join(home, "model"), "weights")
    const digest = await addWeights(home, join(home, "model"), true)
    await Effect.runPromise(lockHome(home).pipe(Effect.scoped))
    const text = (file: string) => readFileSync(join(home, file), "utf8")
    expect({
      number: readFileSync(new URL("../host", import.meta.url), "utf8"),
      files: readdirSync(home).sort(),
      node: text("node.json").replace(coordinatorPublicKey, "KEY"),
      key: text("machine-key.pem").split("\n")[0],
      lock: text("lock"),
      restart: text("restart"),
      weights: readdirSync(join(home, "weights")).map((name) => name.replace(digest, "DIGEST")),
    }).toEqual({
      number: "1\n",
      files: [
        ...["hardware-class", "hardware-id", "lock", "machine-key.pem", "model", "node.json"],
        ...["restart", "weights"],
      ],
      node: '{"coordinatorUrl":"https://node.example.org","coordinatorPublicKey":"KEY"}\n',
      key: "-----BEGIN PRIVATE KEY-----",
      lock: "",
      restart: "mark",
      weights: ["DIGEST"],
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
