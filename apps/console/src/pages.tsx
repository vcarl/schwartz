import type {
  JobSummary,
  PendingEnrollment,
  Session,
  TicketSummary,
  WorkerSummary,
} from "@schwartz/contracts/console"
import { useEffect, useRef, useState } from "react"
import { call } from "./api.ts"
import {
  ago,
  canResume,
  commandUsable,
  ENDED,
  inviteLink,
  msUntilNextExpiry,
  pausesNow,
  remaining,
  ticketsByOutcome,
  updateNotice,
  workerState,
} from "./logic.ts"
import { getAssertion } from "./passkey.ts"
import { announce, Destructive, Page, Problem, useAction, useNow, useView } from "./ui.tsx"

const GiB = 1024 ** 3
const when = (t: string | null) => (t === null ? "never" : new Date(t).toLocaleString())
const Loading = ({ error, data }: { error: string | null; data: unknown }) =>
  error !== null ? <Problem text={error} /> : data === null ? <p>Loading…</p> : null

const Ended = ({
  p,
}: {
  p: PendingEnrollment & { endedReason: NonNullable<PendingEnrollment["endedReason"]> }
}) => {
  const hw = p.hardwareProfile
  const reused = p.endedReason === "token-reused"
  return (
    <section
      aria-label={`Ended machine ${p.endedReason}`}
      className={reused ? "card warning" : "card"}
    >
      <p role={reused ? "alert" : undefined}>
        <strong>{ENDED[p.endedReason]}</strong>
      </p>
      <p>
        {p.platform}, {hw.chip}, {hw.cpuCores} cores, {(hw.memoryBytes / GiB).toFixed(0)} GiB memory
        {hw.gpus.length > 0 ? `, GPU ${hw.gpus.map((g) => g.model).join(", ")}` : ", no GPU"};{" "}
        {hw.os}. Asked {when(p.requestedAt)} from {p.address}.
      </p>
    </section>
  )
}

const Pending = ({ p }: { p: PendingEnrollment }) => {
  const { error, busy, run } = useAction()
  const hw = p.hardwareProfile
  const name = p.fingerprintWords.join(" ")
  return (
    <section aria-label={`Pending machine ${name}`} className="card">
      <p>Compare these six words with the ones the machine printed.</p>
      <ol className="words" aria-label="Fingerprint words">
        {p.fingerprintWords.map((w, i) => (
          // The words are the security check: same order as the worker prints them.
          <li key={i}>{w}</li>
        ))}
      </ol>
      <p>
        <strong>Confirm only if all six words match, in this order.</strong> If any differ, do not
        confirm: discard it. Someone else may have used your command, so run{" "}
        <code>schwartz-worker join</code> again with a new one.
      </p>
      <p>
        {p.platform}, {hw.chip}, {hw.cpuCores} cores, {(hw.memoryBytes / GiB).toFixed(0)} GiB memory
        {hw.gpus.length > 0 ? `, GPU ${hw.gpus.map((g) => g.model).join(", ")}` : ", no GPU"};{" "}
        {hw.os}. Attestation: {p.attestationTier}. Asked {when(p.requestedAt)} from {p.address}.
      </p>
      <button
        type="button"
        disabled={busy}
        aria-label={`Confirm machine ${name}`}
        onClick={() =>
          void run("Machine confirmed", async () => {
            const { options } = await call((c) =>
              c.console.confirmOptions({ params: { enrollmentId: p.enrollmentId } }),
            )
            const response = await getAssertion(options)
            await call((c) =>
              c.console.confirm({
                params: { enrollmentId: p.enrollmentId },
                payload: { response },
              }),
            )
          })
        }
      >
        Confirm machine (passkey)
      </button>{" "}
      <Destructive
        label="Discard"
        name={`Discard machine ${name}`}
        consequence="This refuses the machine and voids its token. To add it again, press Add machine."
        confirm="Discard it"
        disabled={busy}
        onConfirm={() =>
          void run("Machine discarded", () =>
            call((c) => c.console.discard({ params: { enrollmentId: p.enrollmentId } })),
          )
        }
      />
      <Problem text={error} />
    </section>
  )
}

/**
 * The line that installs a worker is never shown here, nor anything of it. Whoever names the commit
 * chooses the code, and this page belongs to the node, which may have been taken over (SPEC §4.16).
 */
const AddMachine = ({ machines }: { machines: ReadonlyArray<PendingEnrollment> }) => {
  const [token, setToken] = useState<{ command: string; expiresAt: string } | null>(null)
  const { error, busy, run } = useAction()
  const now = useNow(1000)
  return (
    <section aria-labelledby="add-h">
      <h2 id="add-h">Add a machine</h2>
      <ol>
        <li>
          <strong>Install the worker first.</strong> The owner of this node sent you a line for
          that, by phone or message. It never comes from this page: if a page shows you one, do not
          use it. No line yet? Ask the owner. The guide is in the folder that the line makes:{" "}
          <code>docs/JOIN.md</code>.
        </li>
        <li>
          Then run <code>schwartz-worker join</code> on the machine. When it asks for a command,
          press Add machine here.
        </li>
      </ol>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run("Command ready", async () => {
            setToken(await call((c) => c.console.createEnrollmentToken()))
            queueMicrotask(() => document.getElementById("enroll-command")?.focus())
          })
        }
      >
        Add machine
      </button>
      <Problem text={error} />
      {token !== null && commandUsable(token, machines, now) && (
        <div>
          <p>
            Paste this where <code>schwartz-worker join</code> asks for it. Keep it private. It
            works once, and expires {remaining(token.expiresAt, now)} ({when(token.expiresAt)}).
          </p>
          <label>
            Enrollment command
            <textarea
              id="enroll-command"
              readOnly
              rows={3}
              value={token.command}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          <button
            type="button"
            onClick={() =>
              void navigator.clipboard.writeText(token.command).then(
                () => announce("Command copied"),
                () => announce("Could not copy; select the command and copy it yourself"),
              )
            }
          >
            Copy command
          </button>
        </div>
      )}
    </section>
  )
}

const WorkerRow = ({ w, session, now }: { w: WorkerSummary; session: Session; now: number }) => {
  const { error, busy, run } = useAction()
  const owner = session.role === "owner"
  const state = workerState(w, now)
  const t = w.currentTicket
  const id = w.workerId
  const notice = updateNotice(w)
  const pauses = pausesNow(w, now)
  const post = (done: string, f: Parameters<typeof call<unknown, unknown>>[0]) =>
    run(done, () => call(f))
  return (
    <tr>
      <th scope="row">
        {id}
        <br />
        <small>{w.hardwareClass}</small>
        {notice !== null && (
          <p>
            <small>
              {notice.text} {notice.command !== null && <code>{notice.command}</code>}
            </small>
          </p>
        )}
        {pauses.length > 0 && (
          <p>
            <small>
              {pauses.map((p) => (
                <span key={p.model.digest}>
                  Gets no job for {p.model.name} until {when(p.until)}: its last {p.failures}{" "}
                  failed.
                  <br />
                </span>
              ))}
              {w.drainedAt === null && "It goes on with its other models. "}
              Resume lets it try again now.
            </small>
          </p>
        )}
      </th>
      {owner && <td>{w.operatorHandle}</td>}
      <td>{state}</td>
      <td>{ago(w.lastSeenAt, now)}</td>
      <td>
        {t === null ? (
          "none"
        ) : (
          <>
            {t.model.name ?? "unknown model"}{" "}
            <progress max={t.executions} value={t.progress} aria-label={`Progress of ${id}`} />{" "}
            {t.progress}/{t.executions}
          </>
        )}
      </td>
      <td>
        {w.last30Days.accepted} accepted, {w.last30Days.rejected} rejected, {w.last30Days.expired}{" "}
        expired
      </td>
      <td>
        {state !== "revoked" && (
          <>
            {w.drainedAt === null && (
              <button
                type="button"
                disabled={busy}
                aria-label={`Drain worker ${id}`}
                title="It finishes its current job and takes no new ones until resumed."
                onClick={() =>
                  void post("Draining", (c) => c.console.drain({ params: { workerId: id } }))
                }
              >
                Drain
              </button>
            )}{" "}
            {canResume(w, session, now) ? (
              <button
                type="button"
                disabled={busy}
                aria-label={`Resume worker ${id}`}
                onClick={() =>
                  void post("Resumed", (c) => c.console.resume({ params: { workerId: id } }))
                }
              >
                Resume
              </button>
            ) : (
              w.drainedAt !== null && (
                <span>The owner paused this machine; only the owner can resume it.</span>
              )
            )}{" "}
            <Destructive
              label="Revoke"
              name={`Revoke worker ${id}`}
              consequence={`This permanently removes ${w.hardwareClass} (${id}) from the network; it cannot be undone. Your passkey is needed.`}
              confirm="Revoke it"
              disabled={busy}
              onConfirm={() =>
                void run("Worker revoked", async () => {
                  const { options } = await call((c) =>
                    c.console.revokeOptions({ params: { workerId: id } }),
                  )
                  const response = await getAssertion(options)
                  await call((c) =>
                    c.console.revoke({ params: { workerId: id }, payload: { response } }),
                  )
                })
              }
            />
            <Problem text={error} />
          </>
        )}
      </td>
    </tr>
  )
}

export const Machines = ({ session }: { session: Session }) => {
  const owner = session.role === "owner"
  const pending = useView("enrollments", (c) => c.console.enrollments())
  const workers = useView("workers", (c) => c.console.workers())
  const now = useNow(30_000)
  // No event marks an expiry: ask again when the nearest one comes.
  useEffect(() => {
    const ms = pending.data === null ? null : msUntilNextExpiry(pending.data, Date.now())
    if (ms === null) return
    const id = setTimeout(pending.refresh, ms + 500)
    return () => clearTimeout(id)
  }, [pending.data, pending.refresh])
  // Say once, in the live region, that a machine ended without being added.
  const told = useRef(new Set<string>())
  useEffect(() => {
    for (const p of pending.data ?? []) {
      if (
        p.endedReason === null ||
        p.endedReason === "discarded" ||
        told.current.has(p.enrollmentId)
      )
        continue
      told.current.add(p.enrollmentId)
      announce(ENDED[p.endedReason] ?? "")
    }
  }, [pending.data])
  return (
    <Page title="Machines">
      <AddMachine machines={pending.data ?? []} />
      <section aria-labelledby="pending-h">
        <h2 id="pending-h">Waiting for confirmation</h2>
        <Loading {...pending} />
        {pending.data?.length === 0 && <p>No machine is waiting.</p>}
        {pending.data?.map((p) =>
          p.endedReason === null ? (
            <Pending key={p.enrollmentId} p={p} />
          ) : (
            <Ended key={p.enrollmentId} p={{ ...p, endedReason: p.endedReason }} />
          ),
        )}
      </section>
      <section aria-labelledby="workers-h">
        <h2 id="workers-h">{owner ? "All workers" : "Your workers"}</h2>
        <Loading {...workers} />
        {workers.data?.length === 0 && <p>No machine has joined yet.</p>}
        {workers.data !== null && workers.data.length > 0 && (
          <table>
            <thead>
              <tr>
                <th scope="col">Worker</th>
                {owner && <th scope="col">Operator</th>}
                <th scope="col">Status</th>
                <th scope="col">Last seen</th>
                <th scope="col">Current job</th>
                <th scope="col">Last 30 days</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {workers.data.map((w) => (
                <WorkerRow key={w.workerId} w={w} session={session} now={now} />
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Page>
  )
}

const TicketTable = ({
  rows,
  receipts,
}: {
  rows: ReadonlyArray<TicketSummary>
  receipts: boolean
}) => (
  <table>
    <thead>
      <tr>
        <th scope="col">Ticket</th>
        <th scope="col">Worker</th>
        <th scope="col">Model</th>
        <th scope="col">State</th>
        <th scope="col">{receipts ? "Received" : "Issued"}</th>
        {receipts && <th scope="col">Verdict</th>}
        {receipts && <th scope="col">Failed check</th>}
        {receipts && <th scope="col">Reason</th>}
      </tr>
    </thead>
    <tbody>
      {rows.map((t) => (
        <tr key={t.ticketId}>
          <th scope="row">{t.ticketId.slice(0, 8)}</th>
          <td>
            {t.workerId} <small>{t.hardwareClass}</small> ({t.operatorHandle})
          </td>
          <td>{t.model.name ?? "unknown model"}</td>
          <td>{t.state}</td>
          <td>{when(receipts ? (t.receipt?.receivedAt ?? null) : t.issuedAt)}</td>
          {receipts && <td>{t.receipt?.verdict}</td>}
          {receipts && <td>{t.receipt?.failedCheck ?? "none"}</td>}
          {receipts && <td>{t.receipt?.reason ?? ""}</td>}
        </tr>
      ))}
    </tbody>
  </table>
)

const JobRow = ({ j }: { j: JobSummary }) => {
  const { error, busy, run } = useAction()
  return (
    <tr>
      <th scope="row">{j.jobId.slice(0, 8)}</th>
      <td>{j.requesterReference}</td>
      <td>{j.purpose}</td>
      <td>{j.model.name ?? "unknown model"}</td>
      <td>{j.release.id}</td>
      <td>
        {j.state}
        {j.reason !== null && (
          <>
            <br />
            <small>{j.reason}</small>
          </>
        )}
      </td>
      <td>
        {j.attempts}/{j.attemptLimit}
      </td>
      <td>
        {j.state === "abandoned" && j.reason === null && (
          <>
            <Destructive
              label="Requeue"
              name={`Requeue job ${j.jobId}`}
              consequence="This gives the job five more attempts."
              confirm="Requeue it"
              disabled={busy}
              onConfirm={() =>
                void run("Job queued again", () =>
                  call((c) => c.console.requeueJob({ params: { jobId: j.jobId } })),
                )
              }
            />
            <Problem text={error} />
          </>
        )}
      </td>
    </tr>
  )
}

export const Jobs = ({ session }: { session: Session }) => {
  const tickets = useView("tickets", (c) => c.console.tickets())
  const jobs = useView("jobs", (c) => c.console.jobs())
  // Why a job waits changes with the machines and with time, and no event of this view says so.
  const waiting = jobs.data?.some((j) => j.state === "queued") === true
  useEffect(() => {
    if (!waiting) return
    const id = setInterval(jobs.refresh, 30_000)
    return () => clearInterval(id)
  }, [waiting, jobs.refresh])
  return (
    <Page title="Jobs">
      {session.role === "owner" && (
        <section aria-labelledby="queue-h">
          <h2 id="queue-h">Queue</h2>
          <Loading {...jobs} />
          {jobs.data?.length === 0 && <p>The queue is empty.</p>}
          {jobs.data !== null && jobs.data.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">Requester</th>
                  <th scope="col">Purpose</th>
                  <th scope="col">Model</th>
                  <th scope="col">Release</th>
                  <th scope="col">State</th>
                  <th scope="col">Attempts</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {jobs.data.map((j) => (
                  <JobRow key={j.jobId} j={j} />
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
      <section aria-labelledby="tickets-h">
        <h2 id="tickets-h">Tickets on {session.role === "owner" ? "every" : "your"} worker</h2>
        <Loading {...tickets} />
        {tickets.data?.length === 0 && <p>No tickets yet.</p>}
        {tickets.data !== null && tickets.data.length > 0 && (
          <TicketTable rows={tickets.data} receipts={false} />
        )}
      </section>
    </Page>
  )
}

export const Receipts = () => {
  const tickets = useView("tickets", (c) => c.console.tickets())
  const rows = tickets.data?.filter((t) => t.receipt !== null) ?? []
  return (
    <Page title="Receipts">
      <Loading {...tickets} />
      {tickets.data !== null && rows.length === 0 && <p>No receipts yet.</p>}
      {rows.length > 0 && <TicketTable rows={rows} receipts />}
    </Page>
  )
}

export const Owner = () => {
  const usage = useView("usage", (c) => c.console.usage())
  const [invite, setInvite] = useState<{ invite: string; expiresAt: string } | null>(null)
  const { error, busy, run } = useAction()
  return (
    <Page title="Owner">
      <section aria-labelledby="invites-h">
        <h2 id="invites-h">Invites</h2>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run("Invite created", async () => {
              setInvite(await call((c) => c.console.createInvite()))
              queueMicrotask(() => document.getElementById("invite-link")?.focus())
            })
          }
        >
          Create invite
        </button>
        <Problem text={error} />
        {invite !== null && (
          <div>
            <label>
              Invite link
              <input
                id="invite-link"
                readOnly
                value={inviteLink(location.origin, invite.invite)}
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
            <p>Valid once, until {when(invite.expiresAt)}.</p>
          </div>
        )}
      </section>
      <section aria-labelledby="usage-h">
        <h2 id="usage-h">Usage, last 30 days</h2>
        <Loading {...usage} />
        {usage.data?.length === 0 && <p>No usage yet.</p>}
        {usage.data !== null && usage.data.length > 0 && (
          <>
            <p>
              {ticketsByOutcome(usage.data)
                .map(([o, n]) => `${n} ${o}`)
                .join(", ")}
              .
            </p>
            <table>
              <thead>
                <tr>
                  <th scope="col">Worker</th>
                  <th scope="col">Operator</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Tickets</th>
                  <th scope="col">Executions done / asked</th>
                  <th scope="col">Output tokens (worker / node)</th>
                  <th scope="col">Compute seconds (worker / node)</th>
                </tr>
              </thead>
              <tbody>
                {usage.data.map((u) => (
                  <tr key={`${u.workerId}-${u.outcome}`}>
                    <th scope="row">{u.workerId}</th>
                    <td>{u.operatorHandle}</td>
                    <td>{u.outcome}</td>
                    <td>{u.tickets}</td>
                    <td>
                      {u.executionsCompleted ?? "unknown"} / {u.executionsRequested}
                    </td>
                    <td>
                      {u.workerCounts.outputTokens ?? "unknown"} /{" "}
                      {u.nodeCounts.outputTokens ?? "unknown"}
                    </td>
                    <td>
                      {u.workerCounts.computeSeconds ?? "unknown"} /{" "}
                      {u.nodeCounts.computeSeconds ?? "unknown"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
    </Page>
  )
}
