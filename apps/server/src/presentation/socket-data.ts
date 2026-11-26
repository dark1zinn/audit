import type { CollabSocketData } from "./collab/collab.ts"
import type { RpcSocketData } from "./realtime/websocket.ts"

/** What every WebSocket the server accepts carries: an RPC connection or a co-editing one. */
export type SocketData = RpcSocketData | CollabSocketData
