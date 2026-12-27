/** The typed client, derived from the contracts' ConsoleApi, and the one live stream (SPEC §9.2). */
import { ConsoleApi } from "@schwartz/contracts/console"
import { Cause, Effect, Exit, Fiber, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"

const made = Effect.runPromise(
  HttpApiClient.make(ConsoleApi, { baseUrl: location.origin }).pipe(
    Effect.provide(FetchHttpClient.layer),
  ),
)
type Client = Awaited<typeof made>

/** Runs one request. A failure is thrown as the contract's own error object. */
export const call = async <A, E>(use: (c: Client) => Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(use(await made))
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  return exit.value
}

type View = "enrollments" | "workers" | "tickets" | "jobs" | "usage"
const listeners = new Set<(view: View | "all") => void>()
const statusListeners = new Set<(connected: boolean) => void>()

export const onView = (f: (view: View | "all") => void) => {
  listeners.add(f)
  return () => void listeners.delete(f)
}
export const onConnection = (f: (connected: boolean) => void) => {
  statusListeners.add(f)
  return () => void statusListeners.delete(f)
}
const emit = (view: View | "all") => each(listeners, view)
const each = <T>(set: Set<(t: T) => void>, t: T) => {
  for (const f of set) f(t)
}

/** Connects, tells every view to read again, and reconnects after any break. Returns a stop. */
export const startEvents = (): (() => void) => {
  const loop = Effect.gen(function* () {
    const c = yield* Effect.promise(() => made)
    const stream = yield* c.console.events()
    each(statusListeners, true)
    emit("all")
    yield* Stream.runForEach(stream, (e) => Effect.sync(() => emit(e.view)))
  }).pipe(
    Effect.catchCause(() => Effect.void),
    Effect.andThen(Effect.sync(() => each(statusListeners, false))),
    // ponytail: fixed 3 s retry, add backoff if reconnect storms ever show up
    Effect.andThen(Effect.sleep("3 seconds")),
    Effect.forever,
  )
  const fiber = Effect.runFork(loop)
  return () => void Effect.runFork(Fiber.interrupt(fiber))
}
