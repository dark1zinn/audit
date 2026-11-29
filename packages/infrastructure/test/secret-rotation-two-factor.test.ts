import { rotateSecrets } from "@audit/application/admin/secret-rotation"
import { loadTrailKey, TRAIL_KEY_PURPOSE } from "@audit/application/trail"
import { makeAuthCipher } from "@audit/infrastructure/auth/cipher"
import { makeSecrets } from "@audit/infrastructure/crypto"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, exitAs, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { Effect, Exit, Redacted } from "effect"
import { afterAll, beforeAll, expect, test } from "bun:test"

const OLD = Redacted.make("old-secret-key-0123456789abcdef-0123456789")
const WRONG = Redacted.make("wrong-secret-key-0123456789abcdef-0123456")
const TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
const BACKUP_CODES = JSON.stringify(["aaaaa-11111", "bbbbb-22222"])

let database: TestDatabase
let owner: Person
let oldRow: { secret: string; backupCodes: string }

const storedTwoFactor = async () => {
  const [row] = await database.superuser<{ secret: string; backup_codes: string }[]>`
    select secret, backup_codes from two_factor where user_id = ${owner.userId}`
  return { secret: row?.secret ?? "", backupCodes: row?.backup_codes ?? "" }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  // setupWorkspace wrote trail entries, which created the trail key under the test secret; an
  // operator rotating from OLD has it sealed under OLD.
  const trailPlain = await runAs(database, system)(loadTrailKey)
  const trailOld = await Effect.runPromise(makeSecrets(OLD).seal(TRAIL_KEY_PURPOSE, trailPlain))
  await database.superuser`update trail_key set key_ciphertext = ${trailOld.ciphertext}, key_nonce = ${trailOld.nonce}`
  // Better Auth encrypted this enrolment under the previous AUDIT_SECRET_KEY.
  const old = makeAuthCipher(OLD)
  oldRow = {
    secret: await Effect.runPromise(old.encrypt(TOTP_SECRET)),
    backupCodes: await Effect.runPromise(old.encrypt(BACKUP_CODES)),
  }
  await database.superuser`
    insert into two_factor (id, secret, backup_codes, user_id)
    values (${crypto.randomUUID()}, ${oldRow.secret}, ${oldRow.backupCodes}, ${owner.userId})`
}, 60_000)

afterAll(() => database.drop())

test("a wrong previous secret leaves 2FA secrets unchanged", async () => {
  const exit = await exitAs(database, system)(rotateSecrets(WRONG).execute({}))
  expect(Exit.isFailure(exit)).toBe(true)
  expect(await storedTwoFactor()).toEqual(oldRow)
})

test("rotation re-encrypts TOTP secrets and backup codes under the current secret", async () => {
  const result = await runAs(database, system)(rotateSecrets(OLD).execute({}))
  expect(result.twoFactor).toBe(1)
  const stored = await storedTwoFactor()
  const current = makeAuthCipher(database.config.secretKey)
  expect(await Effect.runPromise(current.decrypt(stored.secret))).toBe(TOTP_SECRET)
  expect(await Effect.runPromise(current.decrypt(stored.backupCodes))).toBe(BACKUP_CODES)
})
