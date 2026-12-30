/** A passkey authenticator in software, and a browser that holds one session. */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest()
const b64 = (data: Uint8Array | string) => Buffer.from(data).toString("base64url")
const uint32 = (n: number) => {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(n)
  return bytes
}
const hex = (s: string) => Buffer.from(s, "hex")
const cborText = (s: string) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)])

const USER_PRESENT = 0x01
const USER_VERIFIED = 0x04
const HAS_CREDENTIAL = 0x40

export type Options = { readonly challenge: string }

/** `origin` is what the browser tells the authenticator, so a test can lie about it. */
export const newPasskey = (origin: string, { verifiesUser = true } = {}) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const { x = "", y = "" } = publicKey.export({ format: "jwk" })
  const id = randomBytes(16)
  let counter = 0
  const data = (flags: number, rest: Uint8Array = new Uint8Array()) =>
    Buffer.concat([
      sha256(new URL(origin).hostname),
      Buffer.from([flags | USER_PRESENT | (verifiesUser ? USER_VERIFIED : 0)]),
      uint32(counter++),
      rest,
    ])
  const clientData = (type: string, { challenge }: Options) =>
    JSON.stringify({ type, challenge, origin, crossOrigin: false })
  // What a browser's `toJSON()` adds.
  const around = {
    id: b64(id),
    rawId: b64(id),
    type: "public-key",
    authenticatorAttachment: "platform",
    clientExtensionResults: {},
  }
  return {
    create: (options: Options) => {
      const coseKey = Buffer.concat([
        hex("a5010203262001215820"),
        Buffer.from(x, "base64url"),
        hex("225820"),
        Buffer.from(y, "base64url"),
      ])
      const credential = Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, coseKey])
      const authData = data(HAS_CREDENTIAL, credential)
      const attestationObject = Buffer.concat([
        hex("a3"),
        cborText("fmt"),
        cborText("none"),
        cborText("attStmt"),
        hex("a0"),
        cborText("authData"),
        Buffer.from([0x58, authData.length]),
        authData,
      ])
      return {
        ...around,
        response: {
          clientDataJSON: b64(clientData("webauthn.create", options)),
          attestationObject: b64(attestationObject),
          transports: ["internal"],
        },
      }
    },
    get: (options: Options) => {
      const client = clientData("webauthn.get", options)
      const authenticatorData = data(0)
      const signed = Buffer.concat([authenticatorData, sha256(client)])
      return {
        ...around,
        response: {
          clientDataJSON: b64(client),
          authenticatorData: b64(authenticatorData),
          signature: b64(sign("sha256", signed, privateKey)),
          userHandle: b64("user"),
        },
      }
    },
  }
}

let browsers = 0
/** Each has an address of its own, which the server believes because it trusts this proxy. */
export const newBrowser = (base: () => string, origin: () => string) => {
  // Counted, not drawn: two with one address would share the limit on requests.
  const address = `203.0.113.${1 + (browsers++ % 250)}`
  let cookie = ""
  /** Every body this browser was sent. */
  const seen: Array<string> = []
  const request = (method: string, path: string, body?: unknown, headers = {}) =>
    fetch(`${base()}/v1/console/${path}`, {
      method,
      headers: {
        origin: origin(),
        "x-forwarded-for": `10.9.9.9, ${address}`,
        ...(cookie === "" ? {} : { cookie }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const call = async (method: string, path: string, body?: unknown, headers = {}) => {
    const response = await request(method, path, body, headers)
    const setCookie = response.headers.get("set-cookie")
    if (setCookie !== null) cookie = setCookie.split(";")[0] ?? ""
    const text = await response.text()
    seen.push(text)
    return { status: response.status, body: text === "" ? null : JSON.parse(text), setCookie }
  }
  return {
    seen,
    request,
    get: (path: string) => call("GET", path),
    post: (path: string, body?: unknown, headers = {}) => call("POST", path, body, headers),
    cookie: () => cookie,
    setCookie: (value: string) => {
      cookie = value
    },
  }
}
export type Browser = ReturnType<typeof newBrowser>
