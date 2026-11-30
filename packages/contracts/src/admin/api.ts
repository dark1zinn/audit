import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Conflict, Forbidden, NotFound, RateLimited, ValidationError } from "../errors.ts"
import { Authentication } from "../http.ts"
import { EntityId, UserId, Uuid } from "@audit/domain/ids"
import {
  AccessItemReview,
  AccessPersonReview,
  AdminOverview,
  BrandingInput,
  EditorSettingsInput,
  EmailStatus,
  EmailTestInput,
  MaintenanceQueued,
  MaintenanceStatus,
  OrphanCleanupResult,
  PendingSignup,
  RetentionInput,
  SecurityInput,
  SignedUp,
  SignupInput,
  ApprovedSignup,
  StorageSummary,
} from "@audit/domain/admin/schema"

const entityParams = { params: { entityId: EntityId } }
const userParams = { params: { userId: UserId } }
const signupParams = { params: { id: Uuid } }

/** Workspace administration; owners and admins only (each command checks its capability). */
export const AdminApi = HttpApiGroup.make("admin")
  .add(
    HttpApiEndpoint.get("overview", "/api/admin/overview", {
      success: AdminOverview,
      error: [Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.get("accessItem", "/api/admin/access/items/:entityId", {
      ...entityParams,
      success: AccessItemReview,
      error: [Forbidden, NotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("accessPerson", "/api/admin/access/people/:userId", {
      ...userParams,
      success: AccessPersonReview,
      error: [Forbidden, NotFound],
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateSecurity", "/api/admin/security", {
      payload: SecurityInput,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateBranding", "/api/admin/branding", {
      payload: BrandingInput,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateRetention", "/api/admin/retention", {
      payload: RetentionInput,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateEditor", "/api/admin/editor", {
      payload: EditorSettingsInput,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("runOrphanCleanup", "/api/admin/storage/orphan-cleanup", {
      success: OrphanCleanupResult,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.get("maintenance", "/api/admin/maintenance", {
      success: MaintenanceStatus,
      error: [Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.post("rebalanceBoards", "/api/admin/maintenance/rebalance-boards", {
      success: MaintenanceQueued,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("compactDocs", "/api/admin/maintenance/compact-docs", {
      success: MaintenanceQueued,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("reembed", "/api/admin/maintenance/reembed", {
      success: MaintenanceQueued,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.get("emailStatus", "/api/admin/email", {
      success: EmailStatus,
      error: [Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.post("emailTest", "/api/admin/email/test", {
      payload: EmailTestInput,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.get("storage", "/api/admin/storage", {
      success: StorageSummary,
      error: [Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.get("pendingSignups", "/api/admin/signups", {
      success: Schema.Array(PendingSignup),
      error: [Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.post("approveSignup", "/api/admin/signups/:id/approve", {
      ...signupParams,
      success: ApprovedSignup,
      error: [Forbidden, NotFound, Conflict, ValidationError],
    }),
  )
  .add(
    HttpApiEndpoint.post("rejectSignup", "/api/admin/signups/:id/reject", {
      ...signupParams,
      success: Schema.Void,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .middleware(Authentication)

/** Self sign-up, public; the workspace sign-up policy decides whether it is allowed. */
export const SignupApi = HttpApiGroup.make("signup").add(
  HttpApiEndpoint.post("signup", "/api/signup", {
    payload: SignupInput,
    success: SignedUp,
    error: [Forbidden, ValidationError, RateLimited, Conflict],
  }),
)
