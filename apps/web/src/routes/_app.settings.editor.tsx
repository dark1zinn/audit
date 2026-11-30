import { t as tMacro } from "@lingui/core/macro"
import { Trans, useLingui } from "@lingui/react/macro"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import type { EditorPrefsInput } from "@audit/domain/identity/schema"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@audit/ui/components/ui/card.tsx"
import { Label } from "@audit/ui/components/ui/label.tsx"
import { Switch } from "@audit/ui/components/ui/switch.tsx"
import { ErrorMessage, PageHeader } from "../components/feedback.tsx"
import { useMe } from "../components/use-me.ts"
import { callApi } from "../lib/api.ts"
import { keys } from "../lib/queries.ts"

export const Route = createFileRoute("/_app/settings/editor")({
  staticData: { crumb: () => ({ label: tMacro`Editor` }) },
  component: EditorSettingsPage,
})

function EditorSettingsPage() {
  const { t } = useLingui()
  const me = useMe()
  const queryClient = useQueryClient()

  const save = useMutation({
    mutationFn: (payload: EditorPrefsInput) => callApi((api) => api.me.updateEditor({ payload })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.session }),
  })

  const prefs = save.isPending ? save.variables : me.editor

  return (
    <>
      <PageHeader title={t`Editor`} description={t`How you edit docs.`} />
      <Card>
        <CardHeader>
          <CardTitle>
            <Trans>Source mode</Trans>
          </CardTitle>
          <CardDescription>
            <Trans>
              Edit a doc as Markdown text from its tab. Available when your workspace allows source
              mode.
            </Trans>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!me.workspace.editorSourceMode && (
            <p className="text-sm text-muted-foreground" id="source-mode-off">
              <Trans>Source mode is off for this workspace. An admin must turn it on first.</Trans>
            </p>
          )}
          <div className="flex items-center justify-between gap-4 rounded-md border p-3">
            <Label htmlFor="editorSourceMode">
              <Trans>Source mode</Trans>
            </Label>
            <Switch
              id="editorSourceMode"
              aria-describedby={me.workspace.editorSourceMode ? undefined : "source-mode-off"}
              checked={prefs.sourceMode}
              disabled={save.isPending}
              onCheckedChange={(checked) => save.mutate({ ...prefs, sourceMode: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-4 rounded-md border p-3">
            <Label htmlFor="editorVimKeys">
              <Trans>Vim keys in source mode</Trans>
            </Label>
            <Switch
              id="editorVimKeys"
              checked={prefs.vimKeys}
              disabled={save.isPending || !prefs.sourceMode}
              onCheckedChange={(checked) => save.mutate({ ...prefs, vimKeys: checked })}
            />
          </div>
          {save.error !== null && <ErrorMessage error={save.error} />}
        </CardContent>
      </Card>
    </>
  )
}
