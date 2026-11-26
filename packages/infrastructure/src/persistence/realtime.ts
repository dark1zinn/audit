/**
 * Scope lookups for realtime subscriptions and presence: project keys and display names.
 */
import { RealtimeReads } from "@audit/application/realtime/ports"
import { projects, userProfiles } from "@audit/db/schema"
import type { ProjectId } from "@audit/domain/ids"
import { eq, inArray } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

export const RealtimeReadsLive = Layer.effect(
  RealtimeReads,
  Effect.gen(function* () {
    const db = yield* Db
    return RealtimeReads.of({
      findProjectIdByKey: (key) =>
        db
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.key, key))
          .pipe(
            Effect.map((rows) => rows[0]?.id as ProjectId | undefined),
            Effect.orDie,
          ),
      listProjectIdsByKeys: (keys) =>
        db
          .select({ id: projects.id })
          .from(projects)
          .where(inArray(projects.key, [...keys]))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as ProjectId)),
            Effect.orDie,
          ),
      findDisplayName: (userId) =>
        db
          .select({ name: userProfiles.displayName })
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .pipe(
            Effect.map((rows) => rows[0]?.name),
            Effect.orDie,
          ),
    })
  }),
)
