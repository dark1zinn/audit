import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { updateSecurity } from "@audit/application/admin/commands"
import * as identity from "@audit/application/identity/commands"
import { previewInvite } from "@audit/application/identity/queries"
import { deleteMember } from "@audit/application/people/commands"
import { EventBus } from "@audit/application/shared/event-bus"
import { chainTrail } from "@audit/application/trail-chain"
import { verifyTrail } from "@audit/application/trail-queries"
import { defaultWorkspaceSettings } from "@audit/domain/identity/schema"
import type { TeamId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import {
  addPerson,
  exitAs,
  PASSWORD,
  type Person,
  runAs,
  setupWorkspace,
  system,
} from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Fiber, Option, Stream } from "effect"
import { disabledMailer } from "@audit/infrastructure/mail/disabled"
import { SqlClient } from "effect/sql"

let database: TestDatabase
let owner: Person
let admin: Person
let member: Person

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) =>
          typeof error === "object" && error !== null && "_tag" in error
            ? String(error._tag)
            : "unknown",
        ),
        Option.getOrElse(() => "defect"),
      )
    : "success"

const trailCount = async (action?: string) => {
  const [row] =
    action === undefined
      ? await database.superuser`select count(*)::int as n from trail_events`
      : await database.superuser`select count(*)::int as n from trail_events where action = ${action}`
  return row.n as number
}

const inviteToken = async (
  by: Person,
  input: Parameters<typeof identity.createInvite.execute>[0],
) => {
  const created = await runAs(database, by.actor)(identity.createInvite.execute(input))
  return created.url.split("/join/")[1]!
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Admin", "admin")
  member = await addPerson(database, owner, "Member", "member")
}, 30_000)

afterAll(() => database.drop())

describe("every command writes an audit entry", () => {
  test("in the same transaction as its change", async () => {
    const commands: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
      ["invite.create", () => inviteToken(admin, { email: "trail@example.test", role: "member" })],
      [
        "team.created",
        () =>
          runAs(database, admin.actor)(identity.createTeam.execute({ name: "Ops", slug: "ops" })),
      ],
      [
        "profile.updated",
        () => runAs(database, member.actor)(identity.updateProfile.execute({ title: "Engineer" })),
      ],
      [
        "workspace.updated",
        () => runAs(database, owner.actor)(identity.updateWorkspace.execute({ name: "Renamed" })),
      ],
      [
        "member.sessions_revoked",
        () => runAs(database, admin.actor)(identity.revokeSessions.execute(member.userId)),
      ],
    ]
    for (const [name, run] of commands) {
      const before = await trailCount()
      await run()
      expect({ name, added: (await trailCount()) - before > 0 }).toEqual({ name, added: true })
    }
  })

  test("a failed command leaves neither its change nor an entry", async () => {
    const before = await trailCount()
    await runAs(database, admin.actor)(identity.createTeam.execute({ name: "Dup", slug: "dup" }))
    const exit = await exitAs(
      database,
      admin.actor,
    )(identity.createTeam.execute({ name: "Dup again", slug: "dup" }))
    expect(failureTag(exit)).toBe("Conflict")
    expect(await trailCount()).toBe(before + 1)
    const [row] =
      await database.superuser`select count(*)::int as n from entities where title = 'Dup again'`
    expect(row.n).toBe(0)
  })
})

describe("audit trail", () => {
  test("the app role cannot update or delete entries", async () => {
    const attempt = (statement: string) =>
      database.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(statement)
        }).pipe(Effect.exit),
      )
    expect(Exit.isFailure(await attempt("update trail_events set action = 'forged'"))).toBe(true)
    expect(Exit.isFailure(await attempt("delete from trail_events"))).toBe(true)
  })

  test("verification detects a tampered entry", async () => {
    await runAs(database, system)(chainTrail)
    const intact = await runAs(database, system)(verifyTrail())
    expect(intact.ok).toBe(true)
    const [target] =
      await database.superuser`select chain_pos from trail_events order by chain_pos limit 1 offset 2`
    await database.superuser`alter table trail_events disable trigger trail_events_append_only`
    await database.superuser`update trail_events set action = 'forged' where chain_pos = ${target.chain_pos}`
    await database.superuser`alter table trail_events enable trigger trail_events_append_only`
    const broken = await runAs(database, system)(verifyTrail())
    expect(broken).toMatchObject({ ok: false, firstBrokenPos: Number(target.chain_pos) })
  })
})

const createTeamWithKey = (key: string, slug: string) =>
  exitAs(
    database,
    admin.actor,
  )(identity.createTeam.execute({ name: slug, slug }, { idempotencyKey: key }))

const teamCount = async (slug: string) =>
  (await database.superuser`select count(*)::int as n from teams where slug = ${slug}`)[0].n

describe("idempotency keys", () => {
  test("a retried command returns the stored result without running again", async () => {
    const run = () =>
      runAs(
        database,
        admin.actor,
      )(identity.createTeam.execute({ name: "Retry", slug: "retry" }, { idempotencyKey: "k-1" }))
    const first: TeamId = await run()
    const second: TeamId = await run()
    expect(second).toBe(first)
    const [row] =
      await database.superuser`select count(*)::int as n from teams where slug = 'retry'`
    expect(row.n).toBe(1)
  })

  test("a key reused with a different input is refused and runs nothing", async () => {
    expect(failureTag(await createTeamWithKey("k-input", "input-a"))).toBe("success")
    expect(failureTag(await createTeamWithKey("k-input", "input-b"))).toBe("ValidationError")
    expect(await teamCount("input-b")).toBe(0)
  })

  test("concurrent calls with the same key run the command once", async () => {
    const exits = await Promise.all(
      Array.from({ length: 4 }, () => createTeamWithKey("k-race", "race")),
    )
    expect(exits.map(failureTag)).toEqual(["success", "success", "success", "success"])
    const ids = new Set(exits.map((exit) => (Exit.isSuccess(exit) ? exit.value : null)))
    expect(ids.size).toBe(1)
    expect(await teamCount("race")).toBe(1)
  })

  test("an expired key is claimed again, then replays the new result", async () => {
    expect(failureTag(await createTeamWithKey("k-expire", "expire-a"))).toBe("success")
    await database.superuser`update idempotency_keys set expires_at = now() - interval '1 second'
      where key = 'k-expire'`
    const renewed = await createTeamWithKey("k-expire", "expire-b")
    const replayed = await createTeamWithKey("k-expire", "expire-b")
    expect(failureTag(renewed)).toBe("success")
    expect(failureTag(replayed)).toBe("success")
    expect(Exit.isSuccess(replayed) && Exit.isSuccess(renewed) && replayed.value).toBe(
      Exit.isSuccess(renewed) && renewed.value,
    )
    expect(await teamCount("expire-b")).toBe(1)
  })

  test("claiming a key purges expired keys", async () => {
    await database.superuser`insert into idempotency_keys
      (key, actor_id, command, fingerprint, result, expires_at)
      values ('stale', ${member.userId}, 'team.create', 'x', 'null', now() - interval '1 day')`
    expect(failureTag(await createTeamWithKey("k-purge", "purge"))).toBe("success")
    const [row] =
      await database.superuser`select count(*)::int as n from idempotency_keys where key = 'stale'`
    expect(row.n).toBe(0)
  })

  test("an invite link is never stored for replay", async () => {
    const created = await runAs(
      database,
      admin.actor,
    )(
      identity.createInvite.execute(
        { email: "replay@example.test", role: "member" },
        { idempotencyKey: "k-invite" },
      ),
    )
    const token = created.url.split("/join/")[1]!
    const rows = await database.superuser`select result::text as result from idempotency_keys
      where key = 'k-invite'`
    expect(rows.map((row: { result: string }) => row.result.includes(token))).not.toContain(true)
  })
})

describe("invites", () => {
  const accept = (token: string) =>
    exitAs(
      database,
      system,
    )(identity.acceptInvite.execute({ token, name: "Joiner", password: PASSWORD }))
  const accountsWithEmail = async (email: string) =>
    (await database.superuser`select count(*)::int as n from "user" where email = ${email}`)[0]
      .n as number

  test("a single-use invite works once", async () => {
    const token = await inviteToken(admin, { email: "once@example.test", role: "member" })
    expect(failureTag(await accept(token))).toBe("success")
    expect(failureTag(await accept(token))).toBe("NotFound")
  })

  test("the account takes the invite's email, whatever address the joiner sends", async () => {
    const token = await inviteToken(admin, { role: "guest", email: "Bound@Example.test" })
    // An extra email field (an existing account's included) is ignored: the invitee can neither
    // claim another address nor learn whether one already has an account.
    const joined = await exitAs(
      database,
      system,
    )(
      identity.acceptInvite.execute({
        token,
        name: "Joiner",
        email: owner.email,
        password: PASSWORD,
      } as never),
    )
    expect(failureTag(joined)).toBe("success")
    expect(await accountsWithEmail("bound@example.test")).toBe(1)
    expect(await accountsWithEmail(owner.email)).toBe(1)
  })

  test("an invite without an email cannot be created", async () => {
    const refused = await exitAs(
      database,
      admin.actor,
    )(identity.createInvite.execute({ role: "member" } as never))
    expect(failureTag(refused)).not.toBe("success")
  })

  test("a pending open invite from before emails were required is refused like a revoked one", async () => {
    const token = "legacy-open-invite-token"
    await database.superuser`insert into invites (token_hash, email, role, expires_at, max_uses, created_by)
      values (encode(sha256(${token}::bytea), 'hex'), null, 'member', now() + interval '1 day', 5,
        ${admin.userId})`
    expect(failureTag(await exitAs(database, system)(previewInvite(token)))).toBe("NotFound")
    expect(failureTag(await accept(token))).toBe("NotFound")
    const [row] = await database.superuser`select use_count from invites
      where token_hash = encode(sha256(${token}::bytea), 'hex')`
    expect(row.use_count).toBe(0)
  })

  test("revoked and expired invites cannot be used", async () => {
    const revoked = await inviteToken(admin, { email: "revoked@example.test", role: "member" })
    const [row] = await database.superuser`select id from invites order by created_at desc limit 1`
    await runAs(database, admin.actor)(identity.revokeInvite.execute(row.id))
    expect(failureTag(await accept(revoked))).toBe("NotFound")

    const expired = await inviteToken(admin, { email: "expired@example.test", role: "member" })
    await database.superuser`update invites set expires_at = now() - interval '1 minute'
      where id = (select id from invites order by created_at desc limit 1)`
    expect(failureTag(await accept(expired))).toBe("NotFound")
  })

  test("members cannot invite unless the workspace allows it", async () => {
    const denied = await exitAs(
      database,
      member.actor,
    )(identity.createInvite.execute({ email: "m1@example.test", role: "member" }))
    expect(failureTag(denied)).toBe("Forbidden")
    await runAs(
      database,
      owner.actor,
    )(
      identity.updateWorkspace.execute({
        settings: { ...defaultWorkspaceSettings, membersCanInvite: true },
      }),
    )
    const allowed = await exitAs(
      database,
      member.actor,
    )(identity.createInvite.execute({ email: "m2@example.test", role: "guest" }))
    expect(failureTag(allowed)).toBe("success")
    const grantsStillDenied = await exitAs(
      database,
      member.actor,
    )(
      identity.createInvite.execute({
        email: "m3@example.test",
        role: "member",
        teamIds: [] as never,
        projectGrants: [],
      }),
    )
    expect(failureTag(grantsStillDenied)).toBe("success")
  })

  test("stored settings that no longer validate still answer the invite check", async () => {
    const [before] = await database.superuser`select settings from workspace`
    const store = (settings: Record<string, unknown>) =>
      database.superuser`update workspace set settings = ${database.superuser.json(settings as never)}`
    try {
      // A setting out of today's range must not turn every member invite into a defect.
      await store({ ...before.settings, membersCanInvite: true, sessionDays: 9999 })
      const allowed = await exitAs(
        database,
        member.actor,
      )(identity.createInvite.execute({ email: "m4@example.test", role: "guest" }))
      expect(failureTag(allowed)).toBe("success")
      // A value of the wrong type reads as the default: members may not invite.
      await store({ ...before.settings, membersCanInvite: "yes" })
      const denied = await exitAs(
        database,
        member.actor,
      )(identity.createInvite.execute({ email: "m5@example.test", role: "guest" }))
      expect(failureTag(denied)).toBe("Forbidden")
    } finally {
      await store(before.settings)
    }
  })

  test("accepting joins the invite's teams", async () => {
    const teamId = await runAs(
      database,
      admin.actor,
    )(identity.createTeam.execute({ name: "Joined", slug: "joined" }))
    const token = await inviteToken(admin, {
      email: "teamed@example.test",
      role: "member",
      teamIds: [teamId],
    })
    expect(failureTag(await accept(token))).toBe("success")
    const [row] = await database.superuser`select count(*)::int as n from team_members tm
      join "user" u on u.id = tm.user_id where u.email = 'teamed@example.test' and tm.team_id = ${teamId}`
    expect(row.n).toBe(1)
  })

  test("accepting applies the breached-password check the workspace turned on", async () => {
    const breached = "password123456"
    database.breachedPasswords.add(breached)
    const setCheck = (on: boolean) =>
      runAs(
        database,
        owner.actor,
      )(
        updateSecurity.execute({
          signupPolicy: { mode: "closed", domains: [] },
          breachedPasswordCheck: on,
        }),
      )
    const acceptWith = (token: string) =>
      exitAs(
        database,
        system,
      )(identity.acceptInvite.execute({ token, name: "Joiner", password: breached }))
    await setCheck(true)
    try {
      const token = await inviteToken(admin, { email: "breached@example.test", role: "member" })
      const refused = await acceptWith(token)
      expect(
        Exit.isFailure(refused) && Option.getOrUndefined(Cause.findErrorOption(refused.cause)),
      ).toMatchObject({ _tag: "ValidationError", field: "password" })
      expect(await accountsWithEmail("breached@example.test")).toBe(0)
      // The refusal did not use up the single-use invite.
      expect(failureTag(await accept(token))).toBe("success")
    } finally {
      await setCheck(false)
    }
    const token = await inviteToken(admin, { email: "unchecked@example.test", role: "member" })
    expect(failureTag(await acceptWith(token))).toBe("success")
  })

  test("accepting refuses an unknown time zone", async () => {
    const token = await inviteToken(admin, { email: "martian@example.test", role: "member" })
    const refused = await exitAs(
      database,
      system,
    )(
      identity.acceptInvite.execute({
        token,
        name: "Martian",
        password: PASSWORD,
        timezone: "Mars/Olympus",
      }),
    )
    expect(
      Exit.isFailure(refused) && Option.getOrUndefined(Cause.findErrorOption(refused.cause)),
    ).toMatchObject({ _tag: "ValidationError", field: "timezone" })
    expect(await accountsWithEmail("martian@example.test")).toBe(0)
  })
})

const acceptLate = (token: string) =>
  exitAs(
    database,
    system,
  )(identity.acceptInvite.execute({ token, name: "Late joiner", password: PASSWORD }))
const inviteRevokedAt = async (token: string) => {
  const [row] = await database.superuser`
    select revoked_at from invites where token_hash = encode(sha256(${token}::bytea), 'hex')`
  return row?.revoked_at ?? null
}

describe("invites after their creator changes", () => {
  test("deactivating the creator revokes their pending invites", async () => {
    const inviter = await addPerson(database, owner, "Ivy", "admin")
    const token = await inviteToken(inviter, {
      email: "after-deactivation@example.test",
      role: "member",
    })
    await runAs(database, owner.actor)(identity.deactivateMember.execute(inviter.userId))
    expect(await inviteRevokedAt(token)).not.toBeNull()
    expect(failureTag(await acceptLate(token))).toBe("NotFound")
  })

  test("deleting the creator revokes their pending invites", async () => {
    const inviter = await addPerson(database, owner, "Del", "admin")
    const token = await inviteToken(inviter, {
      email: "after-deletion@example.test",
      role: "member",
    })
    await runAs(database, owner.actor)(deleteMember.execute(inviter.userId))
    expect(await inviteRevokedAt(token)).not.toBeNull()
    expect(failureTag(await acceptLate(token))).toBe("NotFound")
  })

  test("an invite with grants stops working once its creator can no longer grant", async () => {
    const inviter = await addPerson(database, owner, "Dem", "admin")
    const teamId = await runAs(
      database,
      admin.actor,
    )(identity.createTeam.execute({ name: "Demoted grants", slug: "demoted-grants" }))
    const token = await inviteToken(inviter, {
      email: "after-demotion@example.test",
      role: "member",
      teamIds: [teamId],
    })
    await runAs(
      database,
      owner.actor,
    )(identity.changeRole.execute({ userId: inviter.userId, role: "member" }))
    expect(failureTag(await exitAs(database, system)(previewInvite(token)))).toBe("NotFound")
    expect(failureTag(await acceptLate(token))).toBe("NotFound")
  })

  test("an invite by a creator still allowed to invite keeps working", async () => {
    const inviter = await addPerson(database, owner, "Kept", "admin")
    const token = await inviteToken(inviter, { email: "still-valid@example.test", role: "member" })
    expect(failureTag(await acceptLate(token))).toBe("success")
  })
})

describe("setup", () => {
  test("first-run setup refuses an unknown time zone", async () => {
    const fresh = await makeTestDatabase()
    try {
      const refused = await exitAs(
        fresh,
        system,
      )(
        identity.completeSetup.execute({
          token: "unused",
          workspaceName: "Mars",
          name: "Owner",
          email: "owner@example.test",
          password: PASSWORD,
          timezone: "Mars/Olympus",
        }),
      )
      expect(
        Exit.isFailure(refused) && Option.getOrUndefined(Cause.findErrorOption(refused.cause)),
      ).toMatchObject({ _tag: "ValidationError", field: "timezone" })
    } finally {
      await fresh.drop()
    }
  }, 30_000)
})

describe("member administration", () => {
  test("nobody deactivates themselves or the owner", async () => {
    expect(
      failureTag(
        await exitAs(database, admin.actor)(identity.deactivateMember.execute(admin.userId)),
      ),
    ).toBe("Forbidden")
    expect(
      failureTag(
        await exitAs(database, admin.actor)(identity.deactivateMember.execute(owner.userId)),
      ),
    ).toBe("Forbidden")
  })

  test("members cannot manage other members", async () => {
    expect(
      failureTag(
        await exitAs(
          database,
          member.actor,
        )(identity.changeRole.execute({ userId: admin.userId, role: "member" })),
      ),
    ).toBe("Forbidden")
  })

  test("only the owner manages an admin", async () => {
    const peer = await addPerson(database, owner, "Peer Admin", "admin")
    const asAdmin = exitAs(database, admin.actor)
    const refused = [
      await asAdmin(identity.resetTwoFactor.execute(peer.userId)),
      await asAdmin(identity.createPasswordResetLink.execute(peer.userId)),
      await asAdmin(identity.deactivateMember.execute(peer.userId)),
      await asAdmin(identity.reactivateMember.execute(peer.userId)),
      await asAdmin(identity.revokeSessions.execute(peer.userId)),
      await asAdmin(identity.changeRole.execute({ userId: peer.userId, role: "member" })),
    ]
    expect(refused.map(failureTag)).toEqual(Array(refused.length).fill("Forbidden"))
    expect(
      failureTag(await exitAs(database, owner.actor)(identity.resetTwoFactor.execute(peer.userId))),
    ).toBe("success")
  })

  test("with email, a member's reset link is emailed to them and never returned", async () => {
    const target = await addPerson(database, owner, "Mailed Member", "member")
    const sent = database.mail.length
    const issued = await runAs(
      database,
      admin.actor,
    )(identity.createPasswordResetLink.execute(target.userId))
    expect(issued._tag).toBe("Emailed")
    expect("url" in issued).toBe(false)
    const mails = database.mail.slice(sent)
    expect(mails.map((mail) => mail.to)).toEqual([target.email])
    expect(mails[0]?.text).toContain("/reset-password?token=")
  })

  test("without email, only the owner gets a member's reset link", async () => {
    const target = await addPerson(database, owner, "Linked Member", "member")
    const resetWithoutEmail = identity.createPasswordResetLink
      .execute(target.userId)
      .pipe(Effect.provide(disabledMailer))
    const byAdmin = await exitAs(database, admin.actor)(resetWithoutEmail)
    expect(failureTag(byAdmin)).toBe("Forbidden")
    const byOwner = await runAs(database, owner.actor)(resetWithoutEmail)
    expect(byOwner._tag === "Link" && byOwner.url.includes("/reset-password?token=")).toBe(true)
  })
})

describe("team leads on teams that hold grants", () => {
  test("cannot add guests or promote members to lead; admins still can", async () => {
    const teamId = await runAs(
      database,
      admin.actor,
    )(identity.createTeam.execute({ name: "Granted", slug: "granted" }))
    await runAs(
      database,
      admin.actor,
    )(identity.setTeamMember.execute({ teamId, userId: member.userId, role: "lead" }))
    await database.superuser`
      insert into access_entries (resource_id, principal_type, principal_id, role)
      values (${teamId}, 'team', ${teamId}, 'viewer')`
    const guest = await addPerson(database, owner, "Guest", "guest")
    const other = await addPerson(database, owner, "Other", "member")

    expect(
      failureTag(
        await exitAs(
          database,
          member.actor,
        )(identity.setTeamMember.execute({ teamId, userId: guest.userId, role: "member" })),
      ),
    ).toBe("Forbidden")
    expect(
      failureTag(
        await exitAs(
          database,
          member.actor,
        )(identity.setTeamMember.execute({ teamId, userId: other.userId, role: "lead" })),
      ),
    ).toBe("Forbidden")
    expect(
      failureTag(
        await exitAs(
          database,
          admin.actor,
        )(identity.setTeamMember.execute({ teamId, userId: guest.userId, role: "member" })),
      ),
    ).toBe("success")
  })
})

describe("deactivation", () => {
  test("a deactivated person loses their push subscriptions and calendar token", async () => {
    const leaver = await addPerson(database, owner, "Leo", "member")
    await database.superuser`
      update user_profiles set ical_token_hash = 'hash' where user_id = ${leaver.userId}`
    await database.superuser`
      insert into push_subscriptions (user_id, endpoint, p256dh, auth)
      values (${leaver.userId}, 'https://push.example.test/leo', 'p', 'a')`

    await runAs(database, owner.actor)(identity.deactivateMember.execute(leaver.userId))

    const [profile] = await database.superuser`
      select ical_token_hash from user_profiles where user_id = ${leaver.userId}`
    const [subs] = await database.superuser`
      select count(*)::int as n from push_subscriptions where user_id = ${leaver.userId}`
    expect(profile?.ical_token_hash).toBeNull()
    expect(subs?.n).toBe(0)
  })

  test("revoking sessions publishes MembersChanged so the person's live sockets close", async () => {
    const target = await addPerson(database, owner, "Rae", "member")
    const published = await runAs(
      database,
      owner.actor,
    )(
      Effect.scoped(
        Effect.gen(function* () {
          const bus = yield* EventBus
          const events = yield* bus.subscribe
          const first = yield* Effect.forkScoped(
            events.pipe(
              Stream.filter((event) => event._tag === "MembersChanged"),
              Stream.runHead,
            ),
          )
          yield* identity.revokeSessions.execute(target.userId)
          return yield* Fiber.join(first)
        }),
      ),
    )
    expect(Option.getOrUndefined(published)).toMatchObject({
      _tag: "MembersChanged",
      userId: target.userId,
    })
  })
})
