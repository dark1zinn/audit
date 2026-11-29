import { useQuery, type QueryClient } from "@tanstack/react-query"
import { act } from "@testing-library/react"
import type { ReactNode } from "react"

const ROW_KEY = ["test", "row"] as const

/** Seeds the row `UntilGone` watches; call it from `renderWithProviders`' `seed`. */
export const seedRow = (queryClient: QueryClient) => {
  queryClient.setQueryData(ROW_KEY, true)
}

/**
 * Renders `children` until `dropRow` refetches its row and the refetch fails: a stand-in for the
 * list refetch or realtime event that removes the row (and the control in it) a write started from.
 */
export const UntilGone = ({ children }: { readonly children: ReactNode }) => {
  const row = useQuery({
    queryKey: ROW_KEY,
    queryFn: () => Promise.reject(new Error("gone")),
    staleTime: Infinity,
  })
  return row.isError ? <p>Gone</p> : children
}

/** Drops the row, unmounting what `UntilGone` wraps. Await `findByText("Gone")` after it. */
export const dropRow = (queryClient: QueryClient) =>
  act(() => queryClient.invalidateQueries({ queryKey: ROW_KEY }))
