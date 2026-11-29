import { describe, expect, test } from "bun:test"
import { getSchema } from "@tiptap/core"
import { Node } from "@tiptap/pm/model"
import { extensions } from "../src/extensions.ts"
import type { JsonNode } from "../src/json.ts"
import { applyTemplateVars, clockVars, fillTemplateText } from "../src/template-vars.ts"
import { DAILY_NOTE, TEMPLATES } from "../src/templates.ts"

const schema = getSchema(extensions)

describe("template variables", () => {
  test("fills known variables, tolerating spaces inside the braces", () => {
    expect(
      fillTemplateText("{{title}} on {{ date }} at {{time}} by {{user}} for {{project}}", {
        title: "Standup",
        date: "2026-11-29",
        time: "09:05",
        user: "Ana",
        project: "Ops",
      }),
    ).toBe("Standup on 2026-11-29 at 09:05 by Ana for Ops")
  })

  test("leaves unknown variables and variables without a value as typed", () => {
    expect(fillTemplateText("{{weather}} {{project}} {{title}}", { title: "Plan" })).toBe(
      "{{weather}} {{project}} Plan",
    )
  })

  test("fills text nodes at any depth and drops text that becomes empty", () => {
    const doc: JsonNode = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "{{title}}" }] },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Due " },
                    { type: "text", text: "{{date}}", marks: [{ type: "bold" }] },
                  ],
                },
              ],
            },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "{{project}}" }] },
      ],
    }
    const filled = applyTemplateVars(doc, { title: "Retro", date: "2026-11-29", project: "" })
    expect(filled.content?.[0]?.content).toEqual([{ type: "text", text: "Retro" }])
    expect(filled.content?.[1]?.content?.[0]?.content?.[0]?.content?.[1]).toEqual({
      type: "text",
      text: "2026-11-29",
      marks: [{ type: "bold" }],
    })
    expect(filled.content?.[2]).toEqual({ type: "paragraph", content: [] })
    expect(() => Node.fromJSON(schema, filled).check()).not.toThrow()
  })

  test("every template stays a valid doc once its variables are filled", () => {
    const vars = { date: "2026-11-29", time: "10:00", title: "T", user: "U", project: "P" }
    for (const template of [...TEMPLATES, { content: DAILY_NOTE }]) {
      const filled = applyTemplateVars(template.content, vars)
      expect(() => Node.fromJSON(schema, filled).check()).not.toThrow()
      expect(JSON.stringify(filled)).not.toMatch(/\{\{\s*(date|time|title|user|project)\s*\}\}/)
    }
  })

  test("the clock reads the date and time in the person's time zone", () => {
    const now = new Date("2026-11-29T23:30:00Z")
    expect(clockVars(now, "UTC")).toEqual({ date: "2026-11-29", time: "23:30" })
    expect(clockVars(now, "Asia/Tokyo")).toEqual({ date: "2026-11-30", time: "08:30" })
    expect(clockVars(now, "America/Sao_Paulo")).toEqual({ date: "2026-11-29", time: "20:30" })
    expect(clockVars(now, "Not/AZone")).toEqual({ date: "2026-11-29", time: "23:30" })
  })
})
