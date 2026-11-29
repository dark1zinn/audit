import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import type { CalendarSummary } from "@audit/domain/calendar/schema"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { UntilGone, dropRow, seedRow } from "../../../test/until-gone.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { useCalendarMutations } = await import("./calendar-actions.ts")

/** The fields the calendar writes read. */
const calendar = { id: "00000000-0000-4000-8000-0000000000d1" } as CalendarSummary

const Controls = ({ onDone }: { readonly onDone: () => void }) => {
  const calendars = useCalendarMutations()
  return (
    <>
      <button type="button" onClick={() => calendars.remove(calendar, onDone)}>
        Delete
      </button>
      <button type="button" onClick={() => calendars.disableFeed(onDone)}>
        Turn off
      </button>
    </>
  )
}

/**
 * Starts the write named `button`, drops the row holding it while `path` is in flight, then
 * answers; resolves with the follow-up callback.
 */
const runThenUnmount = async (button: string, path: string) => {
  const reply = Promise.withResolvers<Response>()
  serveApi(({ url }) => (url.pathname === path ? reply.promise : undefined))
  const onDone = mock(() => {})
  const { queryClient } = await renderWithProviders(
    <UntilGone>
      <Controls onDone={onDone} />
    </UntilGone>,
    { seed: seedRow },
  )

  fireEvent.click(within(document.body).getByRole("button", { name: button }))
  await waitFor(() =>
    expect(apiRequests.some((request) => request.url.pathname === path)).toBe(true),
  )
  await dropRow(queryClient)
  await within(document.body).findByText("Gone")
  reply.resolve(new Response(null, { status: 200 }))
  return onDone
}

beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

describe("calendar writes whose caller unmounts", () => {
  test("deleting still runs onDeleted", async () => {
    const onDeleted = await runThenUnmount("Delete", `/api/calendars/${calendar.id}/delete`)
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
  })

  test("turning the feed off still runs onDisabled", async () => {
    const onDisabled = await runThenUnmount("Turn off", "/api/me/ical-feed/disable")
    await waitFor(() => expect(onDisabled).toHaveBeenCalledTimes(1))
  })
})
