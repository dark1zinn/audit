import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, PASSWORD, type Person, setupWorkspace } from "@audit/testkit/fixtures"
import {
  type AuthHandle,
  makeAuth,
  type TrailWriterEntry,
} from "@audit/infrastructure/auth/better-auth"

let database: TestDatabase
let owner: Person
let auth: AuthHandle
const trail: TrailWriterEntry[] = []
const resetLinks: string[] = []

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  auth = makeAuth({
    config: database.config,
    clientIpHeader: "x-audit-client-ip",
    canSignIn: async () => true,
    trail: async (entry) => {
      trail.push(entry)
    },
    sendResetPassword: async ({ url }) => {
      resetLinks.push(url)
    },
    checkPassword: async () => null,
  })
}, 60_000)

afterAll(async () => {
  await auth.close()
  await database.drop()
})

/** A browser's cookies for one person. */
const jar = () => {
  const cookies = new Map<string, string>()
  const post = async (path: string, body: unknown) => {
    const response = await auth.handler(
      new Request(new URL(`/api/auth${path}`, database.config.url).toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: database.config.url.origin,
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        },
        body: JSON.stringify(body),
      }),
    )
    for (const header of response.headers.getSetCookie()) {
      const [pair = ""] = header.split(";")
      const [name = "", value = ""] = pair.split("=", 2)
      if (/max-age=0/i.test(header) || value === "") cookies.delete(name)
      else cookies.set(name, value)
    }
    return response
  }
  return { post }
}

const actions = (userId: string, action: string) =>
  trail.filter((entry) => entry.action === action && entry.actor?.userId === userId)

const base32 = (text: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
  let bits = ""
  for (const char of text.replaceAll("=", "").toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0")
  }
  const bytes = bits.match(/.{8}/g) ?? []
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)))
}

const totp = (secret: string) => {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const digest = createHmac("sha1", base32(secret)).update(counter).digest()
  const offset = digest[digest.length - 1]! & 0xf
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, "0")
}

describe("Better Auth security events in the trail", () => {
  test("a password reset is recorded for the account", async () => {
    const person = await addPerson(database, owner, "Reset Person", "member")
    const browser = jar()
    expect((await browser.post("/request-password-reset", { email: person.email })).status).toBe(
      200,
    )
    const token = new URL(resetLinks.at(-1)!).searchParams.get("token")
    const reset = await browser.post("/reset-password", {
      newPassword: "a-brand-new-passphrase",
      token,
    })
    expect(reset.status).toBe(200)
    expect(actions(person.userId, "auth.password_reset")).toHaveLength(1)
  })

  test("a sign-out is recorded for the account that signed out", async () => {
    const person = await addPerson(database, owner, "Sign Out Person", "member")
    const browser = jar()
    const signIn = await browser.post("/sign-in/email", { email: person.email, password: PASSWORD })
    expect(signIn.status).toBe(200)
    expect(actions(person.userId, "auth.signed_in")).toHaveLength(1)
    expect((await browser.post("/sign-out", {})).status).toBe(200)
    expect(actions(person.userId, "auth.signed_out")).toHaveLength(1)
  })

  test("a sign-in a second factor takes over is recorded once, when the factor passes", async () => {
    const person = await addPerson(database, owner, "Two Factor Person", "member")
    const browser = jar()
    await browser.post("/sign-in/email", { email: person.email, password: PASSWORD })
    const enabled = await browser.post("/two-factor/enable", { password: PASSWORD })
    expect(enabled.status).toBe(200)
    const { totpURI, backupCodes } = (await enabled.json()) as {
      totpURI: string
      backupCodes: string[]
    }
    const secret = new URL(totpURI).searchParams.get("secret") ?? ""
    expect((await browser.post("/two-factor/verify-totp", { code: totp(secret) })).status).toBe(200)
    await browser.post("/sign-out", {})
    const before = actions(person.userId, "auth.signed_in").length

    const laptop = jar()
    const challenged = await laptop.post("/sign-in/email", {
      email: person.email,
      password: PASSWORD,
    })
    expect(challenged.status).toBe(200)
    expect(await challenged.json()).toMatchObject({ twoFactorRedirect: true })
    expect(actions(person.userId, "auth.signed_in")).toHaveLength(before)

    const verified = await laptop.post("/two-factor/verify-backup-code", { code: backupCodes[0] })
    expect(verified.status).toBe(200)
    expect(actions(person.userId, "auth.signed_in")).toHaveLength(before + 1)
  })
})
