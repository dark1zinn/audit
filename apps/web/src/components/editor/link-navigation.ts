import { useMemo } from "react"
import { useRouter } from "@tanstack/react-router"
import { Extension } from "@tiptap/core"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { followLink, linkTarget } from "../../lib/links.ts"

interface LinkNavigationOptions {
  /** Moves the SPA to an app path. */
  readonly navigate: (path: string) => void
}

/**
 * Following `link` marks inside an editor. While editing, a click places the caret (so a link can
 * be edited like any text) and Ctrl/⌘-click follows it; read-only, a click follows it. App routes
 * navigate in the SPA, other sites open in a new tab without access to this window.
 * Mention chips are React links of their own and are left alone; a click on a `#tag` opens the
 * tag view.
 */
export const LinkNavigation = Extension.create<LinkNavigationOptions>({
  name: "linkNavigation",

  addOptions() {
    return { navigate: (path: string) => window.location.assign(path) }
  },

  addProseMirrorPlugins() {
    const { navigate } = this.options
    return [
      new Plugin({
        key: new PluginKey("linkNavigation"),
        props: {
          handleDOMEvents: {
            click: (view, event) => {
              if (event.button !== 0 || event.defaultPrevented) return false
              // A tag is an atom, so a click on it opens the tag view, editing or not.
              const tag =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>("[data-tag][data-path]")
                  : null
              if (tag !== null && view.dom.contains(tag)) {
                event.preventDefault()
                navigate(`/tags?tag=${encodeURIComponent(tag.dataset.path ?? "")}`)
                return true
              }
              const anchor =
                event.target instanceof Element
                  ? event.target.closest<HTMLAnchorElement>("a.rich-link[href]")
                  : null
              if (anchor === null || !view.dom.contains(anchor)) return false
              const modified = event.metaKey || event.ctrlKey
              if (view.editable && !modified) return false
              event.preventDefault()
              const target = linkTarget(anchor.getAttribute("href") ?? "")
              if (target !== null) followLink(target, navigate, { newTab: modified })
              return true
            },
          },
        },
      }),
    ]
  },
})

/** `LinkNavigation` bound to the app router, for editors rendered inside it. */
export const useLinkNavigation = () => {
  const router = useRouter()
  return useMemo(
    () => LinkNavigation.configure({ navigate: (path) => void router.navigate({ href: path }) }),
    [router],
  )
}
