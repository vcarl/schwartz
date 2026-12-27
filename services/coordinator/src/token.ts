/** Bearer secrets: invites, enrollment tokens and sessions. Only their SHA-256 is ever stored. */
import { createHash, randomBytes } from "node:crypto"

/** 128 random bits (SPEC §4.2, §4.3). */
export const newToken = (): string => randomBytes(16).toString("base64url")

export const shaOf = (token: string): string => createHash("sha256").update(token).digest("hex")
