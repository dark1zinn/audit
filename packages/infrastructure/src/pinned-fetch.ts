/**
 * Outbound requests to an address that was already checked. Resolving the host name again at
 * connect time would let DNS answer differently (rebinding) and reach a private address after the
 * check passed, so the connection goes to the checked address while the `Host` header and the TLS
 * server name (SNI and certificate check) stay the URL's host.
 */
import { isIP } from "node:net"
import { normalizeHost } from "./address.ts"

export type FetchFn = (url: string | URL, init?: BunFetchRequestInit) => Promise<Response>

/** `fetch` that connects to `address` for every request, whatever the URL's host resolves to. */
export const pinnedFetch =
  (address: string, base: FetchFn = fetch): FetchFn =>
  (input, init) => {
    const url = new URL(input)
    const hostname = normalizeHost(url.hostname)
    // An IP literal is its own address: nothing to pin.
    if (isIP(hostname) !== 0) return base(url, init)
    const host = url.host
    url.hostname = isIP(address) === 6 ? `[${address}]` : address
    const headers = new Headers(init?.headers)
    headers.set("host", host)
    return base(url, { ...init, headers, tls: { ...init?.tls, serverName: hostname } })
  }
