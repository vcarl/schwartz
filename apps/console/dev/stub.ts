/**
 * An in-process stand-in for the coordinator's console API, built from the contracts' ConsoleApi
 * (the real server is built in parallel). It keeps state in memory, accepts any passkey, serves
 * dist/ under the strict CSP, and is what the pages were checked against.
 * Run: `pnpm --filter @schwartz/console build && node dev/stub.ts` (PORT, default 8788).
 */
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { extname, join, normalize } from "node:path"
import { LIMITS } from "@schwartz/contracts"
import {
  ConsoleApi,
  CurrentOperator,
  type PendingEnrollment,
  SameOrigin,
  SignedIn,
  type TicketSummary,
  Unauthorized,
  type WorkerSummary,
} from "@schwartz/contracts/console"
import { ByteSize, Context, Effect, Layer, PubSub, Redacted, Stream } from "effect"
import { HttpIncomingMessage, HttpRouter, HttpServer } from "effect/http"
import { HttpApiBuilder, HttpApiSecurity } from "effect/http-api"

type View = "enrollments" | "workers" | "tickets" | "jobs" | "usage"
const bus = Effect.runSync(PubSub.unbounded<{ view: View }>())
const tell = (view: View) => PubSub.publishUnsafe(bus, { view })

const iso = (ms = 0) => new Date(Date.now() + ms).toISOString()
const hex = (n: number) =>
  Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")
const digest = "a".repeat(64)
const model = { digest, name: "tiny-test-model" }
const hardwareProfile = {
  chip: "Apple M4",
  cpuCores: 10,
  memoryBytes: 32 * 1024 ** 3,
  gpus: [],
  os: "macOS 26",
}

const worker = (workerId: string, operatorHandle: string): WorkerSummary => ({
  workerId,
  operatorHandle,
  platform: "macos",
  hardwareProfile,
  hardwareClass: "apple-m4-32g",
  attestationTier: "none",
  enrolledAt: iso(-86_400_000),
  lastSeenAt: iso(-20_000),
  drainedAt: null,
  drainedBy: null,
  pauses: [],
  revokedAt: null,
  advertisement: {
    status: "online",
    region: "US",
    runtimeBuilds: [digest],
    models: [model],
    maxMemoryForJobs: 16 * 1024 ** 3,
    signedAt: iso(-20_000),
  },
  currentTicket: {
    ticketId: randomUUID(),
    model,
    progress: 3,
    executions: 8,
    issuedAt: iso(-60_000),
    leaseExpiresAt: iso(60_000),
  },
  update: { commit: "c".repeat(40), mode: "approve", state: "waiting", signedAt: iso(-20_000) },
  last30Days: { accepted: 12, rejected: 1, expired: 0 },
})
const workers: Array<WorkerSummary> = [
  worker("0a1b2c3d4e5f", "owner"),
  {
    ...worker("9f8e7d6c5b4a", "ada"),
    pauses: [
      { model: { digest: hex(64), name: "Example 8B" }, failures: 3, until: iso(600_000) },
      { model: { digest: hex(64), name: "Example 32B" }, failures: 4, until: iso(1_200_000) },
    ],
  },
]
let pending: Array<PendingEnrollment> = []
const words = ["acid", "bacon", "cloud", "delta", "ember", "frost"]

const ticket = (n: number, failed: boolean): TicketSummary => ({
  ticketId: randomUUID(),
  jobId: randomUUID(),
  attempt: 1,
  workerId: workers[0]?.workerId ?? "",
  operatorHandle: "owner",
  hardwareClass: "apple-m4-32g",
  model,
  executions: 8,
  state: failed ? "rejected" : "accepted",
  issuedAt: iso(-n * 600_000),
  endedAt: iso(-n * 600_000 + 120_000),
  receipt: {
    verdict: failed ? "rejected" : "accepted",
    failedCheck: failed ? "privacy" : null,
    reason: failed ? "the result names the machine's host" : null,
    resultDigest: digest,
    receivedAt: iso(-n * 600_000 + 120_000),
    logIndex: 40 - n,
  },
})
const tickets = [ticket(1, false), ticket(2, true), ticket(3, false)]
const jobs = [
  {
    jobId: randomUUID(),
    requesterReference: "nightly-eval",
    purpose: "requested" as const,
    model,
    release: { id: "2026.12", itemSetDigest: digest },
    executions: 8,
    state: "queued" as const,
    attempts: 0,
    attemptLimit: 5,
    queuedAt: iso(-5000),
    reason: "no worker holds this model",
  },
  {
    jobId: randomUUID(),
    requesterReference: "stuck-eval",
    purpose: "requested" as const,
    model,
    release: { id: "2026.12", itemSetDigest: digest },
    executions: 8,
    state: "abandoned" as const,
    attempts: 5,
    attemptLimit: 5,
    queuedAt: iso(-9e6),
    reason: null,
  },
]
const counts = {
  inputTokens: 1200,
  cachedInputTokens: 0,
  outputTokens: 800,
  reasoningTokens: null,
  computeSeconds: 41.5,
}

let last = { handle: "owner", role: "owner" as "owner" | "operator" }
const scheme = HttpApiSecurity.apiKey({ key: "session", in: "cookie" })
const sign = (handle: string, role: "owner" | "operator") => {
  last = { handle, role }
  return HttpApiBuilder.securitySetCookie(scheme, `${handle}:${role}`, {
    httpOnly: true,
    secure: false,
    sameSite: "strict",
    path: "/",
  }).pipe(Effect.as({ handle, role }))
}
const options = {
  options: {
    challenge: "AAAAAAAAAAAAAAAAAAAAAA",
    rpId: "localhost",
    rp: { id: "localhost", name: "stub" },
    user: { id: "AAAA", name: last.handle, displayName: last.handle },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
    userVerification: "required",
  },
}
const find = <T extends { workerId: string }>(rows: Array<T>, id: string) =>
  rows.find((w) => w.workerId === id)

const Access = HttpApiBuilder.group(ConsoleApi, "access", (h) =>
  h
    .handle("signUpOptions", ({ payload }) =>
      Effect.sync(() => ({
        options: {
          ...options.options,
          user: { ...options.options.user, name: payload.handle, displayName: payload.handle },
        },
      })),
    )
    .handle("signUp", ({ payload }) =>
      sign(
        payload.invite.startsWith("owner") ? "owner" : "newbie",
        payload.invite.startsWith("owner") ? "owner" : "operator",
      ),
    )
    .handle("signInOptions", () => Effect.succeed(options))
    .handle("signIn", () => sign(last.handle, last.role))
    .handle("signOut", () =>
      HttpApiBuilder.securitySetCookie(scheme, "", { maxAge: 0, path: "/", secure: false }).pipe(
        Effect.asVoid,
      ),
    ),
)

const Console = HttpApiBuilder.group(ConsoleApi, "console", (h) =>
  h
    .handle("session", () =>
      Effect.gen(function* () {
        const o = yield* CurrentOperator
        return { handle: o.handle, role: o.role }
      }),
    )
    .handle("createEnrollmentToken", () =>
      Effect.sync(() => {
        setTimeout(() => {
          pending.push({
            enrollmentId: randomUUID(),
            fingerprintWords: words,
            platform: "linux",
            address: "192.0.2.7",
            hardwareProfile: {
              ...hardwareProfile,
              chip: "AMD Ryzen 9",
              os: "Ubuntu 26.04",
              gpus: [{ model: "RTX 5090", memoryBytes: 32 * 1024 ** 3 }],
            },
            hardwareClass: "nvidia-rtx-5090",
            attestationTier: "none",
            requestedAt: iso(),
            expiresAt: iso(600_000),
            endedAt: null,
            endedReason: null,
          })
          tell("enrollments")
        }, 2000)
        return {
          command: `schwartz-worker enroll --coordinator http://localhost:8788 --key ${hex(8)} --token ${hex(22)}`,
          expiresAt: iso(600_000),
        }
      }),
    )
    .handle("enrollments", () => Effect.sync(() => pending))
    .handle("confirmOptions", () => Effect.succeed(options))
    .handle("confirm", ({ params }) =>
      Effect.sync(() => {
        pending = pending.filter((p) => p.enrollmentId !== params.enrollmentId)
        workers.push(worker(hex(12), "ada"))
        tell("enrollments")
        tell("workers")
      }),
    )
    .handle("discard", ({ params }) =>
      Effect.sync(() => {
        pending = pending.map((p) =>
          p.enrollmentId === params.enrollmentId
            ? { ...p, endedAt: iso(), endedReason: "discarded" as const }
            : p,
        )
        tell("enrollments")
      }),
    )
    .handle("workers", () => Effect.sync(() => workers))
    .handle("drain", ({ params }) =>
      Effect.sync(() => {
        const w = find(workers, params.workerId)
        if (w) workers[workers.indexOf(w)] = { ...w, drainedAt: iso(), drainedBy: "owner" }
        tell("workers")
      }),
    )
    .handle("resume", ({ params }) =>
      Effect.sync(() => {
        const w = find(workers, params.workerId)
        if (w) workers[workers.indexOf(w)] = { ...w, drainedAt: null, drainedBy: null, pauses: [] }
        tell("workers")
      }),
    )
    .handle("revokeOptions", () => Effect.succeed(options))
    .handle("revoke", ({ params }) =>
      Effect.sync(() => {
        const w = find(workers, params.workerId)
        if (w) workers[workers.indexOf(w)] = { ...w, revokedAt: iso(), currentTicket: null }
        tell("workers")
      }),
    )
    .handle("tickets", () => Effect.sync(() => tickets))
    .handle("jobs", () => Effect.sync(() => jobs))
    .handle("requeueJob", ({ params }) =>
      Effect.sync(() => {
        const j = jobs.find((x) => x.jobId === params.jobId)
        if (j) Object.assign(j, { state: "queued", attempts: 0 })
        tell("jobs")
      }),
    )
    .handle("usage", () =>
      Effect.succeed([
        {
          operatorHandle: "owner",
          workerId: "0a1b2c3d4e5f",
          outcome: "accepted" as const,
          tickets: 12,
          executionsRequested: 96,
          executionsCompleted: 96,
          workerCounts: counts,
          nodeCounts: counts,
        },
      ]),
    )
    .handle("createInvite", () =>
      Effect.sync(() => ({
        invite: `owner${hex(16)}A`,
        expiresAt: iso(86_400_000),
      })),
    )
    .handle("events", () => Effect.succeed(Stream.fromPubSub(bus))),
)

const Middleware = Layer.mergeAll(
  Layer.succeed(SameOrigin, (effect) => effect),
  Layer.succeed(SignedIn, {
    session: (effect, { credential }) => {
      const [handle, role] = Redacted.value(credential).split(":")
      return handle && (role === "owner" || role === "operator")
        ? Effect.provideService(effect, CurrentOperator, { handle, role, operatorId: handle })
        : Effect.fail(new Unauthorized({}))
    },
  }),
)

const { handler } = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(ConsoleApi).pipe(
    Layer.provide([Access, Console]),
    Layer.provide(Middleware),
    Layer.provide(HttpServer.layerServices),
    Layer.provideMerge(
      Layer.succeed(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(LIMITS.bodyBytes)),
    ),
  ),
)

const dist = join(import.meta.dirname, "..", "dist")
const types: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
}
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  if (!url.pathname.startsWith("/v1/")) {
    const file = normalize(url.pathname === "/" ? "/index.html" : url.pathname)
    try {
      const body = await readFile(join(dist, file))
      res.writeHead(200, {
        "content-type": types[extname(file)] ?? "application/octet-stream",
        "content-security-policy": CSP,
      })
      res.end(body)
    } catch {
      res.writeHead(404).end()
    }
    return
  }
  const chunks: Array<Buffer> = []
  for await (const c of req) chunks.push(c as Buffer)
  const response = await handler(
    new Request(url, {
      method: req.method ?? "GET",
      headers: req.headers as Record<string, string>,
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
    }),
    Context.empty() as never,
  )
  res.writeHead(response.status, Object.fromEntries(response.headers))
  res.flushHeaders()
  const reader = response.body?.getReader()
  if (reader === undefined) return void res.end()
  res.on("close", () => void reader.cancel())
  for (let r = await reader.read(); !r.done; r = await reader.read()) res.write(r.value)
  res.end()
})
server.listen(Number(process.env["PORT"] ?? 8788), "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ listening: server.address() })}\n`)
})
