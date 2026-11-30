import { HttpApi, OpenApi } from "effect/http-api"
import { documentIdempotencyKey } from "./idempotency.ts"
import {
  InvitesApi,
  JoinApi,
  MeApi,
  MembersApi,
  SetupApi,
  TeamsApi,
  WorkspaceApi,
} from "./identity/api.ts"
import { BoardsApi, ProjectsApi } from "./projects/api.ts"
import { DocsApi, EntitiesApi } from "./docs/api.ts"
import { NotificationsApi } from "./notifications/api.ts"
import { TasksApi } from "./tasks/api.ts"
import { TrailApi } from "./trail/api.ts"
import { ChatApi } from "./chat/api.ts"
import { CalendarApi } from "./calendar/api.ts"
import { AdminApi, SignupApi } from "./admin/api.ts"
import { PeopleApi } from "./people/api.ts"
import { SearchApi } from "./search/api.ts"
import { TagsApi } from "./tags/api.ts"
import { AiAdminApi, AiApi } from "./ai/api.ts"
import { GraphApi } from "./graph/api.ts"

/** The REST API served under `/api`, shared by the server and the typed web client. */
export const AuditApi = HttpApi.make("audit")
  .add(SetupApi)
  .add(JoinApi)
  .add(MeApi)
  .add(WorkspaceApi)
  .add(MembersApi)
  .add(InvitesApi)
  .add(TeamsApi)
  .add(TrailApi)
  .add(ProjectsApi)
  .add(BoardsApi)
  .add(TasksApi)
  .add(DocsApi)
  .add(EntitiesApi)
  .add(NotificationsApi)
  .add(ChatApi)
  .add(CalendarApi)
  .add(AdminApi)
  .add(SignupApi)
  .add(PeopleApi)
  .add(SearchApi)
  .add(TagsApi)
  .add(AiAdminApi)
  .add(AiApi)
  .add(GraphApi)
  .annotateMerge(OpenApi.annotations({ title: "audit API", version: "1.0.0" }))
  .annotate(OpenApi.Transform, documentIdempotencyKey)
