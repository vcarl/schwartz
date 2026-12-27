import type { WebAuthnJson } from "@schwartz/contracts/console"

/** The two WebAuthn ceremonies. The coordinator's options and the browser's reply are WebAuthn JSON. */
export const createPasskey = async (options: WebAuthnJson): Promise<WebAuthnJson> => {
  const cred = await navigator.credentials.create({
    publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(
      options as unknown as PublicKeyCredentialCreationOptionsJSON,
    ),
  })
  if (!(cred instanceof PublicKeyCredential))
    throw new DOMException("no credential", "NotAllowedError")
  return cred.toJSON() as unknown as WebAuthnJson
}

export const getAssertion = async (options: WebAuthnJson): Promise<WebAuthnJson> => {
  const cred = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(
      options as unknown as PublicKeyCredentialRequestOptionsJSON,
    ),
  })
  if (!(cred instanceof PublicKeyCredential))
    throw new DOMException("no credential", "NotAllowedError")
  return cred.toJSON() as unknown as WebAuthnJson
}
