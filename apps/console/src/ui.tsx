import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { call, onView } from "./api.ts"
import { describeError } from "./logic.ts"

type View = Parameters<Parameters<typeof onView>[0]>[0]

/** The one polite live region: status changes are announced here as well as shown. */
let say: (message: string) => void = () => {}
export const announce = (message: string) => say(message)
export const Announcer = () => {
  const [message, setMessage] = useState("")
  useEffect(() => {
    say = (m) => setMessage((prev) => (prev === m ? `${m} ` : m))
    return () => {
      say = () => {}
    }
  }, [])
  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">
      {message}
    </div>
  )
}

/** Loads a view, and again whenever the stream names it (or after every reconnect). */
export const useView = <A,>(
  view: Exclude<View, "all">,
  load: Parameters<typeof call<A, unknown>>[0],
) => {
  const [data, setData] = useState<A | null>(null)
  const [error, setError] = useState<string | null>(null)
  const loadRef = useRef(load)
  loadRef.current = load
  const refresh = useCallback(() => {
    call(loadRef.current).then(
      (a) => {
        setData(a)
        setError(null)
      },
      (e) => setError(describeError(e)),
    )
  }, [])
  useEffect(() => {
    refresh()
    return onView((v) => (v === view || v === "all" ? refresh() : undefined))
  }, [view, refresh])
  return { data, error, refresh }
}

/** Runs an action: shows its error, announces its success, refuses a second click meanwhile. */
export const useAction = () => {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (done: string, f: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await f()
      announce(done)
    } catch (e) {
      const text = describeError(e)
      setError(text)
      announce(text)
    } finally {
      setBusy(false)
    }
  }
  return { error, busy, run }
}

export const useNow = (ms: number) => {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}

export const Problem = ({ text }: { text: string | null }) =>
  text === null ? null : (
    <p role="alert" className="problem">
      {text}
    </p>
  )

export const Page = ({ title, children }: { title: string; children: ReactNode }) => {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])
  return (
    <main>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {children}
    </main>
  )
}

/** A destructive button that first says what will happen; Cancel has the focus. */
export const Destructive = (props: {
  label: string
  name: string
  consequence: string
  confirm: string
  disabled?: boolean
  onConfirm: () => void
}) => {
  const [asking, setAsking] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const wasAsking = useRef(false)
  // Focus moves to Cancel when the question opens, and back to the opener when it closes.
  useEffect(() => {
    if (asking) cancel.current?.focus()
    else if (wasAsking.current) opener.current?.focus()
    wasAsking.current = asking
  }, [asking])
  if (!asking)
    return (
      <button
        type="button"
        ref={opener}
        aria-label={props.name}
        disabled={props.disabled}
        onClick={() => setAsking(true)}
      >
        {props.label}
      </button>
    )
  return (
    <span className="ask">
      <span>{props.consequence}</span>
      <button
        type="button"
        className="danger"
        disabled={props.disabled}
        onClick={() => {
          setAsking(false)
          props.onConfirm()
        }}
      >
        {props.confirm}
      </button>
      <button type="button" ref={cancel} onClick={() => setAsking(false)}>
        Cancel
      </button>
    </span>
  )
}
