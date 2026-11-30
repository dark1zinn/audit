import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Conflict, Forbidden, NotFound, RateLimited, ValidationError } from "../errors.ts"
import { Authentication } from "../http.ts"
import { InviteId, TeamId, UserId } from "@audit/domain/ids"
import {
  AcceptInviteInput,
  ChangeRoleInput,
  CreatedInvite,
  CreateInviteInput,
  CreateTeamInput,
  EditorPrefsInput,
  Invite,
  InvitePreview,
  Me,
  Member,
  PasswordResetIssued,
  RemoveTeamMemberInput,
  SetTeamMemberInput,
  SetupInput,
  SetupStatus,
  Team,
  TeamMember,
  UpdateProfileInput,
  UpdateTeamInput,
  UpdateWorkspaceInput,
  Workspace,
} from "@audit/domain/identity/schema"

/** First run: no session exists yet. */
export const SetupApi = HttpApiGroup.make("setup")
  .add(HttpApiEndpoint.get("status", "/api/setup", { success: SetupStatus }))
  .add(
    HttpApiEndpoint.post("complete", "/api/setup", {
      payload: SetupInput,
      error: [Forbidden, Conflict, ValidationError],
    }),
  )

/** Invite links, opened before the person has an account. */
export const JoinApi = HttpApiGroup.make("join")
  .add(
    HttpApiEndpoint.get("preview", "/api/join/:token", {
      params: { token: Schema.String },
      success: InvitePreview,
      error: [NotFound, RateLimited],
    }),
  )
  .add(
    HttpApiEndpoint.post("accept", "/api/join", {
      payload: AcceptInviteInput,
      error: [NotFound, Conflict, ValidationError, RateLimited],
    }),
  )

export const MeApi = HttpApiGroup.make("me")
  .add(HttpApiEndpoint.get("get", "/api/me", { success: Me }))
  .add(
    HttpApiEndpoint.patch("updateProfile", "/api/me/profile", {
      payload: UpdateProfileInput,
      success: Me,
      error: [ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateEditor", "/api/me/editor", {
      payload: EditorPrefsInput,
      success: Me,
      error: [ValidationError, Conflict],
    }),
  )
  .middleware(Authentication)

export const WorkspaceApi = HttpApiGroup.make("workspace")
  .add(HttpApiEndpoint.get("get", "/api/workspace", { success: Workspace, error: [Forbidden] }))
  .add(
    HttpApiEndpoint.patch("update", "/api/workspace", {
      payload: UpdateWorkspaceInput,
      success: Workspace,
      error: [Forbidden, ValidationError, Conflict],
    }),
  )
  .middleware(Authentication)

const userParams = { params: { userId: UserId } }

export const MembersApi = HttpApiGroup.make("members")
  .add(HttpApiEndpoint.get("list", "/api/members", { success: Schema.Array(Member) }))
  .add(
    HttpApiEndpoint.post("changeRole", "/api/members/role", {
      payload: ChangeRoleInput,
      error: [Forbidden, NotFound, Conflict, ValidationError],
    }),
  )
  .add(
    HttpApiEndpoint.post("deactivate", "/api/members/:userId/deactivate", {
      ...userParams,
      error: [Forbidden, NotFound, Conflict, ValidationError],
    }),
  )
  .add(
    HttpApiEndpoint.post("reactivate", "/api/members/:userId/reactivate", {
      ...userParams,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("revokeSessions", "/api/members/:userId/revoke-sessions", {
      ...userParams,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("resetTwoFactor", "/api/members/:userId/reset-2fa", {
      ...userParams,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("passwordResetLink", "/api/members/:userId/password-reset-link", {
      ...userParams,
      success: PasswordResetIssued,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .middleware(Authentication)

export const InvitesApi = HttpApiGroup.make("invites")
  .add(
    HttpApiEndpoint.get("list", "/api/invites", {
      success: Schema.Array(Invite),
      error: [Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/api/invites", {
      payload: CreateInviteInput,
      success: CreatedInvite,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("revoke", "/api/invites/:inviteId/revoke", {
      params: { inviteId: InviteId },
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .middleware(Authentication)

export const TeamsApi = HttpApiGroup.make("teams")
  .add(HttpApiEndpoint.get("list", "/api/teams", { success: Schema.Array(Team) }))
  .add(
    HttpApiEndpoint.post("create", "/api/teams", {
      payload: CreateTeamInput,
      success: Team,
      error: [Forbidden, Conflict, ValidationError],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/api/teams", {
      payload: UpdateTeamInput,
      success: Team,
      error: [Forbidden, NotFound, Conflict, ValidationError],
    }),
  )
  .add(
    HttpApiEndpoint.get("members", "/api/teams/:teamId/members", {
      params: { teamId: TeamId },
      success: Schema.Array(TeamMember),
      error: [NotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("setMember", "/api/teams/members", {
      payload: SetTeamMemberInput,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .add(
    HttpApiEndpoint.post("removeMember", "/api/teams/members/remove", {
      payload: RemoveTeamMemberInput,
      error: [Forbidden, NotFound, ValidationError, Conflict],
    }),
  )
  .middleware(Authentication)
