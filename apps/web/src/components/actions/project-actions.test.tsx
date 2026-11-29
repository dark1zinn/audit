import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import type { ProjectSummary } from "@audit/domain/projects/schema"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { UntilGone, dropRow, seedRow } from "../../../test/until-gone.tsx"
import type { EntityTarget } from "./types.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { useProjectActions } = await import("./project-actions.ts")

type ProjectTarget = Extract<EntityTarget, { kind: "project" }>

/** The fields the project menu reads. */
const project = {
  id: "00000000-0000-4000-8000-0000000000a1",
  key: "OPS",
  name: "Operations",
  status: "active",
} as ProjectSummary

/** The project's Delete action as a button. */
const DeleteButton = ({ target }: { readonly target: ProjectTarget }) => {
  const del = useProjectActions(target)
    .flat()
    .find((action) => action.id === "delete")
  return (
    <button type="button" onClick={() => del?.run?.()}>
      Delete
    </button>
  )
}

beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

describe("deleting a project", () => {
  test("runs onDeleted even when the menu unmounts before the delete answers", async () => {
    const deletePath = `/api/projects/${project.id}/delete`
    const reply = Promise.withResolvers<Response>()
    serveApi(({ url }) => (url.pathname === deletePath ? reply.promise : undefined))
    const onDeleted = mock(() => {})
    const { queryClient } = await renderWithProviders(
      <UntilGone>
        <DeleteButton target={{ kind: "project", project, onDeleted }} />
      </UntilGone>,
      { seed: seedRow },
    )

    fireEvent.click(within(document.body).getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(apiRequests.some((request) => request.url.pathname === deletePath)).toBe(true),
    )
    // The refetched project list drops the row holding the menu while the delete is in flight.
    await dropRow(queryClient)
    await within(document.body).findByText("Gone")
    reply.resolve(new Response(null, { status: 204 }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
  })
})
