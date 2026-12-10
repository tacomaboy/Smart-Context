import { WebSocketServer } from "ws";
import { isLocalhostOrigin } from "./middleware/security.js";

let wss = null;

export function initWsHub(server) {
  wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient: ({ origin }) => isLocalhostOrigin(origin),
  });
  wss.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "hello", ts: Date.now() }));
  });
  return wss;
}

export function broadcast(type, payload) {
  if (!wss) return;
  const message = JSON.stringify({ type, payload, ts: Date.now() });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(message);
  }
}

// Lets pollers slow down when nobody has the dashboard open.
export function getConnectedClientCount() {
  if (!wss) return 0;
  let count = 0;
  for (const client of wss.clients) if (client.readyState === 1) count++;
  return count;
}
