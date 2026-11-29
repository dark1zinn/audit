import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { dueOn } = await import("./daily-note.tsx")

describe("tasks due on a daily note's day", () => {
  const tasks = [
    { id: "a", dueAt: new Date("2026-11-29T23:30:00Z") },
    { id: "b", dueAt: new Date("2026-11-30T02:00:00Z") },
    { id: "c", dueAt: null },
  ]

  test("are the ones due that day in the person's time zone", () => {
    expect(dueOn(tasks, "2026-11-29", "UTC").map((task) => task.id)).toEqual(["a"])
    expect(dueOn(tasks, "2026-11-30", "Asia/Tokyo").map((task) => task.id)).toEqual(["a", "b"])
    expect(dueOn(tasks, "2026-11-29", "America/Sao_Paulo").map((task) => task.id)).toEqual([
      "a",
      "b",
    ])
  })
})
