/** P-256 keys and signatures over canonical bytes (SPEC §6). */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  verify,
} from "node:crypto"
import { canonicalBytes, digestBytes } from "./canonical.ts"

export interface KeyPair {
  /** SPKI, base64url. */
  readonly publicKey: string
  readonly keyId: string
  readonly privateKey: KeyObject
}

const isP256 = (key: KeyObject): boolean =>
  key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1"

/** Digest of the SPKI bytes. */
export const keyIdOf = (publicKey: string): string =>
  digestBytes(Buffer.from(publicKey, "base64url"))

/** Both sides derive the public worker id from the machine key. */
export const workerIdOf = (machineKeyId: string): string => machineKeyId.slice(0, 12)

const toKeyPair = (privateKey: KeyObject): KeyPair => {
  const publicKey = createPublicKey(privateKey)
    .export({ type: "spki", format: "der" })
    .toString("base64url")
  return { publicKey, keyId: keyIdOf(publicKey), privateKey }
}

export const generateKeyPair = (): KeyPair =>
  toKeyPair(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey)

/** PKCS#8 PEM. Write it to a file with mode 0600. */
export const exportPrivateKey = (pair: KeyPair): string =>
  pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()

/** Throws unless `pem` is a P-256 private key. */
export const importPrivateKey = (pem: string): KeyPair => {
  const key = createPrivateKey(pem)
  if (!isP256(key)) throw new Error("not a P-256 private key")
  return toKeyPair(key)
}

/** Adds `signature` over the canonical bytes of every other field. */
export const signObject = <const A extends object>(
  pair: KeyPair,
  body: A,
): A & { readonly signature: string } => ({
  ...body,
  signature: sign("sha256", canonicalBytes(body), {
    key: pair.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url"),
})

/** Whether `signature` is `publicKey`'s over every other field. Decode the object first. */
export const verifyObject = <A extends { readonly signature: string }>(
  publicKey: string,
  signed: A,
): boolean => {
  const { signature, ...body } = signed
  try {
    const spki = Buffer.from(publicKey, "base64url")
    const key = createPublicKey({ key: spki, format: "der", type: "spki" })
    return (
      isP256(key) &&
      verify(
        "sha256",
        canonicalBytes(body),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      )
    )
  } catch {
    return false
  }
}
