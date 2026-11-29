import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import type { EventOccurrence } from "@audit/domain/calendar/schema"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { UntilGone, dropRow, seedRow } from "../../../test/until-gone.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { useEventMutations } = await import("./event-actions.ts")

/** The fields the event delete reads. */
const event = {
  eventId: "00000000-0000-4000-8000-0000000000e1",
  occurrenceStart: new Date(0),
  version: 1,
} as EventOccurrence

const DeleteButton = ({ onDeleted }: { readonly onDeleted: () => void }) => {
  const events = useEventMutations()
  return (
    <button type="button" onClick={() => events.remove(event, "all", onDeleted)}>
      Delete
    </button>
  )
}

beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

describe("deleting an event", () => {
  test("runs onDeleted even when the dialog unmounts before the delete answers", async () => {
    const deletePath = `/api/events/${event.eventId}/delete`
    const reply = Promise.withResolvers<Response>()
    serveApi(({ url }) => (url.pathname === deletePath ? reply.promise : undefined))
    const onDeleted = mock(() => {})
    const { queryClient } = await renderWithProviders(
      <UntilGone>
        <DeleteButton onDeleted={onDeleted} />
      </UntilGone>,
      { seed: seedRow },
    )

    fireEvent.click(within(document.body).getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(apiRequests.some((request) => request.url.pathname === deletePath)).toBe(true),
    )
    // The realtime event refetches the occurrences and drops this one while the delete is in flight.
    await dropRow(queryClient)
    await within(document.body).findByText("Gone")
    reply.resolve(new Response(null, { status: 200 }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
  })
})
