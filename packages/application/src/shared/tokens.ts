import { createHash, randomBytes } from "node:crypto"

/** 32 random bytes, base64url; shown once, stored only as its SHA-256. */
export const generateToken = (bytes = 32): string => randomBytes(bytes).toString("base64url")

export const sha256Hex = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex")
