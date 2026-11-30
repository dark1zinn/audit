/** Handlers for the `docs` API group. */
import * as docCommands from "@audit/application/docs/commands"
import * as docComments from "@audit/application/docs/comments"
import * as docDaily from "@audit/application/docs/daily"
import { resolveDocLink } from "@audit/application/docs/link-resolve"
import * as docQueries from "@audit/application/docs/queries"
import { getVaultImport } from "@audit/application/vault/import"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const docsHandlers: GroupHandlers<"docs", ServerServices> = {
  projectTree: ({ params }) => docQueries.projectTree(params.projectId),
  spaceTree: () => docQueries.spaceTree(),
  get: ({ params }) => docQueries.getDoc(params.docId),
  create: ({ payload }) => docCommands.createDoc.execute(payload),
  import: ({ payload }) => docCommands.importDoc.execute(payload),
  vaultImport: ({ params }) => getVaultImport(params.importId),
  rename: ({ params, payload }) =>
    docCommands.renameDoc.execute({ docId: params.docId, ...payload }),
  setIcon: ({ params, payload }) =>
    docCommands.setDocIcon.execute({ docId: params.docId, ...payload }),
  move: ({ params, payload }) => docCommands.moveDoc.execute({ docId: params.docId, ...payload }),
  delete: ({ params, payload }) =>
    docCommands.deleteDoc.execute({ docId: params.docId, ...payload }),
  setRestricted: ({ params, payload }) =>
    docCommands.setDocRestricted.execute({ docId: params.docId, ...payload }),
  setReview: ({ params, payload }) =>
    docCommands.setDocReview.execute({ docId: params.docId, ...payload }),
  verify: ({ params }) => docCommands.verifyDoc.execute({ docId: params.docId }),
  grant: ({ params, payload }) =>
    docCommands.grantDocAccess.execute({ docId: params.docId, ...payload }).pipe(Effect.asVoid),
  revoke: ({ params, payload }) =>
    docCommands.revokeDocAccess.execute({ docId: params.docId, ...payload }).pipe(Effect.asVoid),
  versions: ({ params }) => docQueries.listVersions(params.docId),
  createVersion: ({ params, payload }) =>
    docCommands.createDocVersion.execute({ docId: params.docId, ...payload }),
  version: ({ params }) => docQueries.getVersion(params.docId, params.versionId),
  restoreVersion: ({ params }) =>
    docCommands.restoreDocVersion.execute({ docId: params.docId, versionId: params.versionId }),
  comments: ({ params }) => docComments.listDocComments(params.docId),
  createComment: ({ params, payload }) =>
    docComments.createDocComment.execute({ docId: params.docId, ...payload }),
  updateComment: ({ params, payload }) =>
    docComments.updateDocComment.execute({ commentId: params.commentId, ...payload }),
  deleteComment: ({ params }) =>
    docComments.deleteDocComment.execute({ commentId: params.commentId }),
  setAliases: ({ params, payload }) =>
    docCommands.setDocAliases.execute({ docId: params.docId, ...payload }),
  setProperties: ({ params, payload }) =>
    docCommands.setDocProperties.execute({ docId: params.docId, ...payload }),
  openDaily: ({ payload }) => docDaily.openDailyNote(payload),
  adminRead: ({ params }) => docQueries.adminReadDoc(params.docId),
  adminMemberDocs: ({ params }) => docQueries.adminMemberDocs(params.userId),
  dailySetting: ({ params }) => docDaily.projectDailyNoteSetting(params.projectId),
  setDailySetting: ({ params, payload }) =>
    docDaily.setProjectDailyNotes.execute({ projectId: params.projectId, ...payload }),
  exportMarkdown: ({ params, query }) =>
    docQueries
      .exportDoc(params.docId, "md", query.mode)
      .pipe(Effect.map((exported) => exported.body)),
  exportHtml: ({ params }) =>
    docQueries.exportDoc(params.docId, "html").pipe(Effect.map((exported) => exported.body)),
  anchors: ({ params }) => docQueries.listAnchors(params.docId),
  preview: ({ params, query }) => docQueries.previewDoc(params.docId, query.anchor ?? null),
  resolveLink: ({ params, payload }) => resolveDocLink({ docId: params.docId, ...payload }),
}
