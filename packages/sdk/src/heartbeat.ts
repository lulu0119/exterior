import type { WebSocket } from "ws";

export function heartbeat(socket: WebSocket, everyMs: number, onSilent?: () => void): () => void {
  let answered = true;
  const onPong = () => {
    answered = true;
  };
  socket.on("pong", onPong);
  const stop = () => {
    clearInterval(timer);
    socket.off("pong", onPong);
  };
  const timer = setInterval(() => {
    if (socket.readyState !== 1) {
      if (socket.readyState >= 2) stop();
      return;
    }
    if (!answered) {
      onSilent?.();
      stop();
      socket.terminate();
      return;
    }
    answered = false;
    socket.ping();
  }, everyMs);
  socket.once("close", stop);
  return stop;
}
