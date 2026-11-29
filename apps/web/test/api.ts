/**
 * Stand-in server for component tests. Every `callApi` request goes through `globalThis.fetch`, and
 * Effect's fetch client keeps the first `fetch` it sees, so `dom.ts` installs this one right after
 * happy-dom (which replaces `fetch`), before any request. Tests answer with `serveApi`; anything
 * unanswered gets the API's own 404 (`NotFound`), which the client decodes like a real one.
 */
export interface ApiRequest {
  readonly method: string
  readonly url: URL
  /** The parsed JSON body, if any. */
  readonly body: unknown
}

export type ApiHandler = (request: ApiRequest) => Response | undefined | Promise<Response>

let handler: ApiHandler = () => undefined

/** Every request made since the last `serveApi`, oldest first. */
export const apiRequests: Array<ApiRequest> = []

/** Routes API requests to `next` until the next call; clears the request log. */
export const serveApi = (next: ApiHandler) => {
  handler = next
  apiRequests.length = 0
}

const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init)
  const text = await request.text()
  const recorded: ApiRequest = {
    method: request.method,
    url: new URL(request.url),
    body: text === "" ? undefined : JSON.parse(text),
  }
  apiRequests.push(recorded)
  return (
    (await handler(recorded)) ??
    Response.json({ _tag: "NotFound", entity: "route", id: recorded.url.pathname }, { status: 404 })
  )
}

/** Routes every `fetch` to the handler installed with `serveApi`. Idempotent. */
export const installFakeFetch = () => {
  if (globalThis.fetch === fakeFetch) return
  globalThis.fetch = Object.assign(fakeFetch, { preconnect: globalThis.fetch.preconnect })
}
