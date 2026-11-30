import { useLingui } from "@lingui/react/macro"
import { useEffect, useRef } from "react"
import { usePopupPlacement } from "../mentions/popup-position.ts"
import type { SlashState } from "./slash.ts"

/** The `/` command list, anchored under the caret. Keyboard handling lives in the suggestion plugin. */
export const SlashMenu = ({ state }: { readonly state: SlashState }) => {
  const { t } = useLingui()
  const rect = state.rect
  const { ref, placement } = usePopupPlacement(rect, state.items.length)
  const current = useRef<HTMLButtonElement | null>(null)
  const highlightedKey = state.items[state.index]?.key
  // The list scrolls: keep the highlighted command in view as the arrow keys move it.
  useEffect(() => {
    if (highlightedKey !== undefined) current.current?.scrollIntoView({ block: "nearest" })
  }, [highlightedKey])
  // The first list of a new menu is still being computed: show nothing rather than "No matches".
  if (rect === null || (state.loading && state.items.length === 0)) return null
  return (
    <div
      ref={ref}
      aria-label={t`Insert block`}
      className="bg-popover text-popover-foreground fixed z-50 max-h-72 w-64 overflow-auto rounded-md border p-1 shadow-md"
      style={
        placement === null
          ? { top: rect.bottom + 6, left: rect.left }
          : { top: placement.top, left: placement.left, maxHeight: placement.maxHeight }
      }
    >
      {state.items.length === 0 ? (
        <p className="text-muted-foreground p-2 text-sm">{t`No matches`}</p>
      ) : (
        <ul>
          {state.items.map((item, index) => (
            <li key={item.key}>
              <button
                ref={index === state.index ? current : undefined}
                type="button"
                aria-current={index === state.index ? "true" : undefined}
                className={`block w-full rounded-sm px-2 py-1.5 text-left text-sm ${
                  index === state.index ? "bg-accent text-accent-foreground" : ""
                }`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  state.select(item)
                }}
              >
                {item.title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
