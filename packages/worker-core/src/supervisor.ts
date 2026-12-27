/** A runtime process with a lifetime: started and stopped through the watchdog (SPEC §5.6). */
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import { Effect, type Scope } from "effect"
import { RuntimeError } from "./runtime.ts"

const WATCHDOG = fileURLToPath(new URL("./watchdog.ts", import.meta.url))
const LOG_TAIL = 8_192
/** The predecessor's fixed port, which an operator may still be using. */
const RESERVED_PORT = 18_080

export interface Server {
  readonly port: number
  /** The runtime itself, not its watchdog. */
  readonly pid: number
  readonly alive: () => boolean
  /** Fails when the process ends. */
  readonly exited: Effect.Effect<never, RuntimeError>
  /** The end of what it printed. For the operator's own log, never for a result. */
  readonly logTail: () => string
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      probe.close(() => (port === RESERVED_PORT ? freePort().then(resolve, reject) : resolve(port)))
    })
  })

/**
 * The runtime's own settings and the dynamic loader's would change what a pinned build does
 * (llama-server reads every one of its flags from `LLAMA_ARG_*`).
 */
export const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(LLAMA|GGML|DYLD|LD)_/.test(name)),
  )

export const startServer = (
  command: string,
  args: (port: number) => ReadonlyArray<string>,
  cwd: string,
  graceMs: number,
): Effect.Effect<Server, RuntimeError, Scope.Scope> =>
  Effect.gen(function* () {
    const port = yield* Effect.tryPromise({
      try: freePort,
      catch: () => new RuntimeError({ message: "no free port for the runtime" }),
    })
    const started = yield* Effect.acquireRelease(
      Effect.sync(() => {
        // Its own process group: a Ctrl-C in the terminal reaches only the daemon, and the group
        // can be killed if the watchdog itself fails.
        const watchdog = spawn(
          process.execPath,
          [WATCHDOG, String(graceMs), command, ...args(port)],
          { detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"], env: cleanEnv(), cwd },
        )
        const state = { running: true, tail: "" }
        const killGroup = () => {
          try {
            if (watchdog.pid !== undefined) process.kill(-watchdog.pid, "SIGKILL")
          } catch {
            // Nothing is left of it.
          }
        }
        for (const stream of [watchdog.stdout, watchdog.stderr])
          stream?.on("data", (chunk: Buffer) => {
            state.tail = (state.tail + chunk.toString()).slice(-LOG_TAIL)
          })
        const gone = new Promise<void>((resolve) => {
          watchdog.on("error", () => {
            state.running = false
            resolve()
          })
          watchdog.on("exit", (_, signal) => {
            state.running = false
            // Only a watchdog that was killed can leave the runtime behind.
            if (signal !== null) killGroup()
            resolve()
          })
        })
        const pid = new Promise<number | undefined>((resolve) => {
          watchdog.once("message", (m) => resolve((m as { pid?: number }).pid))
          void gone.then(() => resolve(undefined))
        })
        return { watchdog, state, gone, pid, killGroup }
      }),
      ({ watchdog, state, gone, killGroup }) =>
        Effect.promise(async () => {
          if (!state.running) return
          if (watchdog.connected) watchdog.disconnect()
          const timer = setTimeout(killGroup, graceMs + 2_000)
          await gone
          clearTimeout(timer)
        }),
    )
    const pid = yield* Effect.promise(() => started.pid)
    if (pid === undefined)
      return yield* new RuntimeError({ message: "the runtime could not be started" })
    return {
      port,
      pid,
      alive: () => started.state.running,
      exited: Effect.promise(() => started.gone).pipe(
        Effect.andThen(Effect.fail(new RuntimeError({ message: "the runtime exited" }))),
      ),
      logTail: () => started.state.tail,
    }
  })
