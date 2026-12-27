import type { Session } from "@schwartz/contracts/console"
import { useState } from "react"
import { call } from "./api.ts"
import { createPasskey, getAssertion } from "./passkey.ts"
import { Page, Problem, useAction } from "./ui.tsx"

export const SignUp = ({ invite, done }: { invite: string; done: (s: Session) => void }) => {
  const [handle, setHandle] = useState("")
  const { error, busy, run } = useAction()
  return (
    <Page title="Create your account">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run("Account created", async () => {
            const { options } = await call((c) =>
              c.access.signUpOptions({ payload: { invite, handle } }),
            )
            const response = await createPasskey(options)
            done(await call((c) => c.access.signUp({ payload: { invite, response } })))
          })
        }}
      >
        <p>You were invited. Choose a handle, then save a passkey on this device.</p>
        <label>
          Handle
          <input
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            required
            minLength={2}
            maxLength={32}
            pattern="[a-z0-9][a-z0-9\-]{1,31}"
            autoComplete="username"
            aria-describedby="handle-hint"
          />
        </label>
        <p id="handle-hint" className="hint">
          Lower-case letters, digits and hyphens, 2 to 32 characters. Others see it next to your
          machines.
        </p>
        <button type="submit" disabled={busy}>
          Create account with passkey
        </button>
        <Problem text={error} />
      </form>
    </Page>
  )
}

export const SignIn = ({ done }: { done: (s: Session) => void }) => {
  const { error, busy, run } = useAction()
  return (
    <Page title="Sign in">
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run("Signed in", async () => {
            const { options } = await call((c) => c.access.signInOptions())
            const response = await getAssertion(options)
            done(await call((c) => c.access.signIn({ payload: { response } })))
          })
        }
      >
        Sign in with passkey
      </button>
      <Problem text={error} />
      <p className="hint">No account? Open the invite link you were sent.</p>
    </Page>
  )
}
