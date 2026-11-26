import type { SocketData } from "../socket-data.ts"

/** Hono bindings and per-request variables shared by every middleware and route. */
export interface AppEnv {
  Bindings: { server: Bun.Server<SocketData> }
  Variables: { requestId: string; clientIp: string | undefined }
}
