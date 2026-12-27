import type { Session } from "@schwartz/contracts/console"
import { useEffect, useState } from "react"
import { call, onConnection, startEvents } from "./api.ts"
import { SignIn, SignUp } from "./auth.tsx"
import { inviteFromHash, isUnauthorized } from "./logic.ts"
import { Jobs, Machines, Owner, Receipts } from "./pages.tsx"
import { Announcer, announce, useAction } from "./ui.tsx"

const useHash = () => {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const f = () => setHash(location.hash)
    addEventListener("hashchange", f)
    return () => removeEventListener("hashchange", f)
  }, [])
  return hash
}

const Signed = ({ session, out }: { session: Session; out: () => void }) => {
  const hash = useHash()
  const [connected, setConnected] = useState(false)
  const { run } = useAction()
  useEffect(() => {
    const off = onConnection((c) => {
      setConnected(c)
      announce(c ? "Live updates connected" : "Live updates disconnected, reconnecting")
    })
    const stop = startEvents()
    // A view that finds the session gone has no way to tell us; any 401 comes here.
    const f = (e: PromiseRejectionEvent) => isUnauthorized(e.reason) && out()
    addEventListener("unhandledrejection", f)
    return () => {
      off()
      stop()
      removeEventListener("unhandledrejection", f)
    }
  }, [out])
  const owner = session.role === "owner"
  const pages = [
    ["#/machines", "Machines"],
    ["#/jobs", "Jobs"],
    ["#/receipts", "Receipts"],
    ...(owner ? [["#/owner", "Owner"]] : []),
  ] as const
  const current = pages.find(([h]) => h === hash)?.[0] ?? "#/machines"
  return (
    <>
      <header>
        <nav aria-label="Main">
          {pages.map(([h, label]) => (
            <a key={h} href={h} aria-current={h === current ? "page" : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <span>
          {session.handle} ({session.role}){" "}
          <button
            type="button"
            onClick={() =>
              void run("Signed out", async () => {
                await call((c) => c.access.signOut())
                out()
              })
            }
          >
            Sign out
          </button>
        </span>
      </header>
      {!connected && (
        <p className="banner">
          Live updates are disconnected. Reconnecting; what you see may be out of date.
        </p>
      )}
      {current === "#/machines" && <Machines session={session} />}
      {current === "#/jobs" && <Jobs session={session} />}
      {current === "#/receipts" && <Receipts />}
      {current === "#/owner" && <Owner />}
    </>
  )
}

export const App = () => {
  const hash = useHash()
  const [session, setSession] = useState<Session | null | undefined>(undefined)
  useEffect(() => {
    call((c) => c.console.session()).then(setSession, () => setSession(null))
  }, [])
  const invite = inviteFromHash(hash)
  const enter = (s: Session) => {
    setSession(s)
    location.hash = "#/machines"
  }
  return (
    <>
      <Announcer />
      {session === undefined ? (
        <p>Loading…</p>
      ) : session === null ? (
        invite === null ? (
          <SignIn done={enter} />
        ) : (
          <SignUp invite={invite} done={enter} />
        )
      ) : (
        <Signed session={session} out={() => setSession(null)} />
      )}
    </>
  )
}
