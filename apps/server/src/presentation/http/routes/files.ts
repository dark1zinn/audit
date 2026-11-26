/**
 * File routes. Uploads are multipart, which HttpApi does not carry, so they are plain routes. Every
 * route resolves the session, then calls a command or query, as the contract routes do.
 */
import * as adminCommands from "@audit/application/admin/commands"
import { uploadFile } from "@audit/application/files/commands"
import { isInlineMime } from "@audit/application/files/media"
import { fileLimits, type OpenedFile, openFile } from "@audit/application/files/queries"
import { RequestMeta } from "@audit/application/request"
import { errorStatus } from "@audit/contracts/errors"
import { CurrentActor } from "@audit/domain/actor"
import {
  type Conflict,
  type Forbidden,
  NotFound,
  type RateLimited,
  Unauthorized,
  ValidationError,
} from "@audit/domain/errors"
import { EntityId, FileId } from "@audit/domain/ids"
import { Effect, type ManagedRuntime, Schema, Stream } from "effect"
import type { Context, Hono } from "hono"
import { Sessions } from "@audit/application/identity/sessions"
import { requestMeta } from "../contract/authenticate.ts"
import type { AppEnv } from "../env.ts"
import { readLimited } from "../body.ts"
import { runResponse } from "../run.ts"
import type { ServerServices } from "../services.ts"

/** Allowance for multipart framing on top of the file itself. */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024

type RouteError = Conflict | Forbidden | NotFound | RateLimited | Unauthorized | ValidationError

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const errorResponse = (error: RouteError): Response =>
  json({ _tag: error._tag, message: error.message }, errorStatus[error._tag])

/**
 * Runs one route: resolves the session, provides the actor and client metadata, and answers domain
 * errors as JSON with their status.
 */
const route = <E extends RouteError>(
  runtime: ManagedRuntime.ManagedRuntime<ServerServices, unknown>,
  c: Context<AppEnv>,
  span: string,
  effect: Effect.Effect<Response, E, ServerServices | CurrentActor>,
): Promise<Response> =>
  runResponse(
    runtime,
    c,
    span,
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const resolved = yield* sessions.resolve(c.req.raw.headers)
      if (resolved.twoFactorRequired) {
        return yield* new Unauthorized({ message: "two_factor_required" })
      }
      return yield* effect.pipe(
        Effect.provideService(CurrentActor, resolved.actor),
        Effect.provideService(RequestMeta, requestMeta(c)),
      )
    }).pipe(Effect.catch((error: RouteError) => Effect.succeed(errorResponse(error)))),
  )

/**
 * Parses a multipart body of at most `maxBytes`. The limit counts the bytes received, so a chunked
 * upload, which carries no `Content-Length`, cannot slip past it.
 */
const readForm = (c: Context<AppEnv>, maxBytes: number, tooLarge: string) =>
  Effect.gen(function* () {
    const bytes = yield* Effect.promise(() => readLimited(c, maxBytes))
    if (bytes === "too-large") {
      return yield* new ValidationError({ message: tooLarge, field: "file" })
    }
    const contentType = c.req.header("content-type") ?? ""
    return yield* Effect.tryPromise({
      try: () => new Response(bytes, { headers: { "content-type": contentType } }).formData(),
      catch: () => new ValidationError({ message: "Expected a multipart form", field: "body" }),
    })
  })

const formFile = (form: Awaited<ReturnType<Request["formData"]>>) => {
  const file = form.get("file")
  return file instanceof File
    ? Effect.succeed(file)
    : Effect.fail(new ValidationError({ message: "Missing file", field: "file" }))
}

const fileBytes = (file: File) =>
  Effect.map(
    Effect.promise(() => file.arrayBuffer()),
    (buffer) => new Uint8Array(buffer),
  )

const fileResponse = (opened: OpenedFile, variant: "original" | "thumbnail") => {
  const inline = variant === "thumbnail" || isInlineMime(opened.mime)
  const fallback = opened.name.replace(/[^\x20-\x7e]|["\\]/g, "_")
  const disposition = [
    inline ? "inline" : "attachment",
    `filename="${fallback}"`,
    `filename*=UTF-8''${encodeURIComponent(opened.name)}`,
  ].join("; ")
  return new Response(opened.body, {
    headers: {
      "content-type": opened.mime,
      "content-disposition": disposition,
      "content-security-policy": "sandbox; default-src 'none'",
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600",
    },
  })
}

const upload = (c: Context<AppEnv>) =>
  Effect.gen(function* () {
    const limits = yield* fileLimits
    const form = yield* readForm(
      c,
      limits.uploadLimitBytes + MULTIPART_OVERHEAD_BYTES,
      "The file is larger than the upload limit",
    )
    const file = yield* formFile(form)
    const parentRaw = form.get("parentId")
    const parentId = Schema.is(EntityId)(parentRaw) ? parentRaw : null
    if (parentId === null) {
      return yield* new ValidationError({
        message: "Missing or invalid parentId",
        field: "parentId",
      })
    }
    const ref = yield* uploadFile.execute({
      parentId,
      name: file.name,
      bytes: yield* fileBytes(file),
    })
    return json(ref, 201)
  })

const uploadLogo = (c: Context<AppEnv>) =>
  Effect.gen(function* () {
    const form = yield* readForm(
      c,
      adminCommands.LOGO_MAX_BYTES + MULTIPART_OVERHEAD_BYTES,
      "The logo is larger than 2 MB",
    )
    const file = yield* formFile(form)
    const ref = yield* adminCommands.uploadLogo.execute({
      name: file.name,
      bytes: yield* fileBytes(file),
    })
    return json(ref, 200)
  })

const download = (c: Context<AppEnv>, variant: "original" | "thumbnail") =>
  Effect.gen(function* () {
    const id = c.req.param("id") ?? ""
    const parsed = Schema.decodeUnknownOption(FileId)(id)
    if (parsed._tag === "None") return yield* new NotFound({ entity: "file", id })
    return fileResponse(yield* openFile(parsed.value, variant), variant)
  })

/** Streams the workspace export; `Content-Length` is unknown, so the body is chunked. */
const workspaceExport = Effect.gen(function* () {
  yield* adminCommands.exportWorkspace.execute({})
  const body = yield* Stream.toReadableStreamEffect(yield* adminCommands.workspaceExport)
  return new Response(body, {
    headers: {
      "content-type": "application/x-ndjson",
      "content-disposition": 'attachment; filename="workspace-export.jsonl"',
      "cache-control": "no-store",
    },
  })
})

export const fileRoutes = (
  app: Hono<AppEnv>,
  runtime: ManagedRuntime.ManagedRuntime<ServerServices, unknown>,
): void => {
  app.post("/api/files", (c) => route(runtime, c, "http POST /api/files", upload(c)))
  app.post("/api/admin/branding/logo", (c) =>
    route(runtime, c, "http POST /api/admin/branding/logo", uploadLogo(c)),
  )
  app.post("/api/admin/export", (c) =>
    route(runtime, c, "http POST /api/admin/export", workspaceExport),
  )
  app.get("/files/:id", (c) => route(runtime, c, "http GET /files/:id", download(c, "original")))
  app.get("/files/:id/thumb", (c) =>
    route(runtime, c, "http GET /files/:id/thumb", download(c, "thumbnail")),
  )
}
