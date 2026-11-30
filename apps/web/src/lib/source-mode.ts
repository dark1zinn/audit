import type { Me } from "@audit/domain/identity/schema"

/** Source mode is offered only when the workspace allows it and this person opted in. */
export const sourceModeAvailable = (me: Me): boolean =>
  me.workspace.editorSourceMode && me.editor.sourceMode

/** Vim keys apply only inside an available source mode. */
export const vimKeysEnabled = (me: Me): boolean => sourceModeAvailable(me) && me.editor.vimKeys
