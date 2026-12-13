import type { FastifyInstance } from "fastify";
import { participantFromToken } from "../lib/auth.js";
import { addClient, handleClientMessage, removeClient } from "../lib/rooms.js";
import { handleCaptionAudio } from "../lib/captions.js";

export function registerWsRoutes(app: FastifyInstance): void {
  app.get("/ws", { websocket: true }, (socket, req) => {
    const url = new URL(req.url ?? "/ws", "http://localhost");
    const token = url.searchParams.get("token");
    const participant = token ? participantFromToken(token) : null;
    if (!participant) {
      socket.close(4401, "invalid token");
      return;
    }

    const client = addClient(participant, socket);
    socket.on("message", (data: Buffer | string, isBinary?: boolean) => {
      // Binary frames are live-caption audio (16 kHz mono s16le); text frames
      // are the usual JSON control messages. NOTE: ws@8 delivers TEXT frames as
      // Buffer too, so the branch must key off isBinary — Buffer.isBuffer(data)
      // is true for text as well and would swallow every control message.
      if (isBinary === true) {
        const raw = data as unknown;
        const buf = Buffer.isBuffer(raw)
          ? raw
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw)
            : Buffer.alloc(0);
        if (buf.length > 0) handleCaptionAudio(client, buf);
      } else {
        handleClientMessage(client, typeof data === "string" ? data : String(data));
      }
    });
    socket.on("close", () => removeClient(client));
    socket.on("error", () => removeClient(client));
  });
}
