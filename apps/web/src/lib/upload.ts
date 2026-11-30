import { VaultImport } from "@audit/domain/docs/vault"
import { FileRef } from "@audit/domain/files/schema"
import type { EntityId } from "@audit/domain/ids"
import { Schema } from "effect"
import { ApiError } from "./api.ts"

const tagByStatus: Record<number, string> = {
  400: "ValidationError",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound",
  409: "Conflict",
  422: "ValidationError",
  429: "RateLimited",
}

/**
 * Uploads a file attached to `parentId` (a doc). Multipart, so it sits outside the typed client.
 * The parent goes in the query, so the server checks permission before it reads the file.
 */
export const uploadFile = async (file: File, parentId: EntityId): Promise<FileRef> => {
  const form = new FormData()
  form.append("file", file)
  return postFile(`/api/files?${new URLSearchParams({ parentId })}`, form, FileRef)
}

/** Uploads the workspace logo; the server stores it and points the workspace at the new file. */
export const uploadBrandingLogo = async (file: File): Promise<FileRef> => {
  const form = new FormData()
  form.append("file", file)
  return postFile("/api/admin/branding/logo", form, FileRef)
}

/**
 * Starts importing an Obsidian vault `.zip` under `parentId` (a project, the space or a doc). The
 * server answers at once with the queued import; its progress is polled through the typed client.
 */
export const uploadVault = async (file: File, parentId: EntityId): Promise<VaultImport> => {
  const form = new FormData()
  form.append("file", file)
  return postFile(`/api/vault/import?${new URLSearchParams({ parentId })}`, form, VaultImport)
}

const postFile = async <S extends Schema.ConstraintDecoder<unknown>>(
  url: string,
  form: FormData,
  schema: S,
): Promise<S["Type"]> => {
  const response = await fetch(url, {
    method: "POST",
    body: form,
    credentials: "same-origin",
  })
  if (!response.ok) throw await responseError(response)
  // The JSON codec turns encoded values (ISO dates) back into the schema's types.
  return Schema.decodeUnknownPromise(Schema.toCodecJson(schema))(await response.json())
}

/** The `ApiError` for a failed plain (untyped) request; the body is `{ _tag, message }` JSON. */
export const responseError = async (response: Response): Promise<ApiError> => {
  const detail: unknown = await response.json().catch(() => null)
  return new ApiError(tagByStatus[response.status] ?? "UnknownError", detail)
}
