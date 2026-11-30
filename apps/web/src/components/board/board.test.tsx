import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { useQuery } from "@tanstack/react-query"
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import { Schema } from "effect"
import { useState } from "react"
import {
  BoardColumnPage,
  TaskCard,
  type BoardView as BoardViewModel,
} from "@audit/domain/tasks/schema"
import { apiRequests, serveApi } from "../../../test/api.ts"
import {
  boardId,
  boardView,
  card,
  doing,
  projectId,
  taskId,
  todo,
} from "../../../test/board-fixtures.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { boardViewQuery, keys } from "../../lib/queries.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { BoardView } = await import("./board-view.tsx")
const { TaskQuickEdit } = await import("./task-quick-edit.tsx")
const { useLoadMoreColumn, useMoveTask } = await import("./board-mutations.ts")
const { applyMessage } = await import("../../lib/realtime.ts")

const encodeCard = Schema.encodeSync(TaskCard)
const encodePage = Schema.encodeSync(BoardColumnPage)

/** A deferred server reply, so a test can look at the board while a request is in flight. */
const deferred = () => Promise.withResolvers<Response>()

/**
 * The board screen's data flow: the cached view, the move and load-more mutations, and the
 * keyboard "move" dialog for `moving`, rendered with the real board components.
 */
function Board({ moving }: { readonly moving?: string }) {
  const view = useQuery(boardViewQuery(boardId, {}))
  const move = useMoveTask(boardId)
  const loadMore = useLoadMoreColumn(boardId, {})
  const [movingId, setMovingId] = useState(moving === undefined ? null : taskId(moving))
  const board = view.data
  if (board === undefined) return null
  const movingCard = board.columns
    .flatMap((column) => column.tasks)
    .find((task) => task.id === movingId)
  return (
    <>
      <BoardView
        view={board}
        labels={new Map()}
        members={new Map()}
        selected={new Set()}
        reduced
        onToggle={() => {}}
        onOpen={() => {}}
        onFocus={() => {}}
        onMove={(request) => move.mutate(request)}
        onQuickAdd={() => {}}
        onLoadMore={(columnId) => {
          const column = board.columns.find((candidate) => candidate.id === columnId)
          if (column?.nextCursor)
            loadMore.mutate({ columnId: column.id, cursor: column.nextCursor })
        }}
        loadingColumnId={loadMore.isPending ? (loadMore.variables?.columnId ?? null) : null}
      />
      {movingCard === undefined ? null : (
        <TaskQuickEdit
          boardId={boardId}
          mode="move"
          card={movingCard}
          view={board}
          labels={[]}
          members={[]}
          onClose={() => setMovingId(null)}
        />
      )}
    </>
  )
}

const renderBoard = (
  props: { readonly moving?: string } = {},
  view: BoardViewModel = boardView(),
) =>
  renderWithProviders(<Board {...props} />, {
    seed: (queryClient) => {
      // The seeded view stays fresh: only mutations, realtime and load-more change it.
      queryClient.setQueryDefaults(["board"], { staleTime: Number.POSITIVE_INFINITY })
      queryClient.setQueryData(keys.boardView(boardId, {}), view)
    },
  })

const page = () => within(document.body)
/**
 * A column, by the name it is labelled with. Plain selectors here: role queries over the whole board
 * are slow enough in happy-dom to starve `waitFor`.
 */
const section = (name: string) => {
  const found = document.querySelector<HTMLElement>(`section[aria-label="${name}"]`)
  if (found === null) throw new Error(`No column named ${name}`)
  return found
}
const column = (name: string) => within(section(name))
/** The card titles a column shows, top to bottom. */
const titles = (name: string) =>
  [...section(name).querySelectorAll("[data-card-title]")].map((title) => title.textContent)
/** The count shown in a column header, e.g. `4/3` with a WIP limit of 3. */
const count = (name: string) => section(name).querySelector("header span")?.textContent
beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

describe("board columns", () => {
  test("each column counts every matching card, loaded or not, against its WIP limit", async () => {
    await renderBoard()
    expect(count("To do")).toBe("4/3")
    expect(count("Doing")).toBe("1")
    expect(count("Done")).toBe("0")
    expect(column("To do").getByText("Over WIP limit")).toBeTruthy()
    expect(column("Doing").queryByText("Over WIP limit")).toBeNull()
  })

  test("only a column with more cards than it shows offers to load more", async () => {
    await renderBoard()
    expect(column("To do").getByRole("button", { name: "Load more tasks" })).toBeTruthy()
    expect(column("Doing").queryByRole("button", { name: "Load more tasks" })).toBeNull()
  })
})

describe("loading more cards", () => {
  test("the next page is appended in position order and the button goes once the column is complete", async () => {
    const reply = deferred()
    serveApi(({ url }) =>
      url.pathname === `/api/boards/${boardId}/columns/${todo}/tasks` ? reply.promise : undefined,
    )
    await renderBoard()

    fireEvent.click(column("To do").getByRole("button", { name: "Load more tasks" }))
    const loading = await column("To do").findByRole("button", { name: "Loading…" })
    expect(loading.hasAttribute("disabled")).toBe(true)
    expect(
      apiRequests
        .find((request) => request.url.pathname.includes("/columns/"))
        ?.url.searchParams.get("cursor"),
    ).toBe("todo-page-2")

    reply.resolve(
      Response.json(
        encodePage({ tasks: [card("x", todo, "aa"), card("y", todo, "c")], nextCursor: null }),
      ),
    )
    await waitFor(() => expect(titles("To do")).toEqual(["Task a", "Task x", "Task b", "Task y"]))
    expect(column("To do").queryByRole("button", { name: /Load more|Loading/ })).toBeNull()
    expect(count("To do")).toBe("4/3")
  })

  test("a card already shown elsewhere is not repeated when its old page arrives", async () => {
    serveApi(({ url }) =>
      url.pathname.endsWith(`/columns/${todo}/tasks`)
        ? Response.json(encodePage({ tasks: [card("c", todo, "aa")], nextCursor: null }))
        : undefined,
    )
    await renderBoard()
    fireEvent.click(column("To do").getByRole("button", { name: "Load more tasks" }))
    await waitFor(() => expect(section("To do").textContent).not.toMatch(/Load more|Loading/))
    expect(titles("To do")).toEqual(["Task a", "Task b"])
    expect(titles("Doing")).toEqual(["Task c"])
  })
})

/** Opens the target-column list of the move dialog and picks `name`. */
const pickColumn = async (name: string) => {
  const dialog = await page().findByRole("dialog", { name: "Move OPS-a" })
  const trigger = within(dialog).getByRole("combobox", { name: "Target column" })
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" })
  fireEvent.click(await page().findByRole("option", { name }))
}

/** Requests that would reload the board's view or one of its columns. */
const boardViewRequests = () =>
  apiRequests.filter((request) => request.url.pathname.startsWith(`/api/boards/${boardId}`))

describe("moving a card between columns", () => {
  test("the card moves at once, then the server's copy replaces it", async () => {
    const reply = deferred()
    serveApi(({ method, url }) =>
      method === "POST" && url.pathname === `/api/tasks/${taskId("a")}/move`
        ? reply.promise
        : undefined,
    )
    await renderBoard({ moving: "a" })
    await pickColumn("Doing")

    // Optimistic: moved to the end of Doing before the server answers; counts follow the card.
    await waitFor(() => expect(titles("Doing")).toEqual(["Task c", "Task a"]))
    expect(titles("To do")).toEqual(["Task b"])
    expect(count("To do")).toBe("3/3")
    expect(count("Doing")).toBe("2")
    expect(column("To do").queryByText("Over WIP limit")).toBeNull()
    expect(apiRequests.find((request) => request.method === "POST")?.body).toEqual({
      columnId: doing,
      afterTaskId: taskId("c"),
      version: 1,
    })

    reply.resolve(
      Response.json(encodeCard(card("a", doing, "d", { title: "Task a (saved)", version: 2 }))),
    )
    await waitFor(() => expect(titles("Doing")).toEqual(["Task c", "Task a (saved)"]))
    expect(count("Doing")).toBe("2")
    expect(count("To do")).toBe("3/3")
  })

  test("a rejected move puts the card back and refetches the board", async () => {
    serveApi(({ method, url }) => {
      if (method === "POST" && url.pathname.endsWith("/move")) {
        return Response.json({ _tag: "Conflict", message: "stale" }, { status: 409 })
      }
      if (url.pathname === `/api/boards/${boardId}/view`) {
        return deferred().promise
      }
      return undefined
    })
    await renderBoard({ moving: "a" })
    await pickColumn("Doing")

    await waitFor(() =>
      expect(
        apiRequests.some((request) => request.url.pathname === `/api/boards/${boardId}/view`),
      ).toBe(true),
    )
    expect(titles("To do")).toEqual(["Task a", "Task b"])
    expect(titles("Doing")).toEqual(["Task c"])
    expect(count("To do")).toBe("4/3")
    expect(count("Doing")).toBe("1")
  })
})

describe("realtime updates on the board", () => {
  test("someone else's move shows up without a refetch", async () => {
    const { queryClient } = await renderBoard()
    act(() =>
      applyMessage(queryClient, {
        _tag: "Event",
        seq: 1,
        event: {
          _tag: "TaskChanged",
          kind: "moved",
          entityId: taskId("b"),
          projectId,
          actorId: null,
          version: 2,
          boardId,
          columnId: doing,
          columnCategory: "in_progress",
          position: "a",
          key: "OPS-b",
        },
      }),
    )
    await waitFor(() => expect(titles("Doing")).toEqual(["Task b", "Task c"]))
    expect(titles("To do")).toEqual(["Task a"])
    expect(count("To do")).toBe("3/3")
    expect(count("Doing")).toBe("2")
    expect(boardViewRequests()).toEqual([])
  })

  test("a card deleted elsewhere disappears and its column count drops", async () => {
    const { queryClient } = await renderBoard()
    act(() =>
      applyMessage(queryClient, {
        _tag: "Event",
        seq: 1,
        event: {
          _tag: "TaskChanged",
          kind: "deleted",
          entityId: taskId("c"),
          projectId,
          actorId: null,
          version: 2,
          boardId,
          key: "OPS-c",
        },
      }),
    )
    await waitFor(() => expect(titles("Doing")).toEqual([]))
    expect(count("Doing")).toBe("0")
    expect(boardViewRequests()).toEqual([])
  })
})
