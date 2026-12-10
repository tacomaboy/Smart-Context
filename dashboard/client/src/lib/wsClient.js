const listeners = new Map(); // type -> Set<callback>
const reconnectListeners = new Set();
let socket = null;
let connectedBefore = false;

function connect() {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
  // Records broadcast while the socket was down are lost, so after a reconnect
  // (dashboard restart, sleep, network blip) panels reload their history.
  socket.addEventListener("open", () => {
    if (connectedBefore) for (const cb of reconnectListeners) cb();
    connectedBefore = true;
  });
  socket.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    const set = listeners.get(msg.type);
    if (set) for (const cb of set) cb(msg.payload, msg.ts);
  });
  socket.addEventListener("close", () => {
    setTimeout(connect, 2000);
  });
}

export function subscribe(type, callback) {
  if (!socket) connect();
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(callback);
  return () => listeners.get(type)?.delete(callback);
}

export function onReconnect(callback) {
  if (!socket) connect();
  reconnectListeners.add(callback);
  return () => reconnectListeners.delete(callback);
}
