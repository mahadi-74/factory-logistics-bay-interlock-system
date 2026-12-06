import { Response } from "express";
import { RealtimeEventBus } from "../../domain/ports";

interface SseClient {
  id: number;
  res: Response;
  junctionId?: string;
}

/**
 * Lightweight Server-Sent Events (SSE) broker for live dashboard updates
 * without polling or page reloads.
 */
export class SseBroker implements RealtimeEventBus {
  private nextClientId = 1;
  private readonly clients = new Map<number, SseClient>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients.values()) {
        if (client.res.writableEnded || client.res.destroyed) {
          this.clients.delete(client.id);
          continue;
        }
        try {
          client.res.write(": heartbeat\n\n");
        } catch {
          this.clients.delete(client.id);
        }
      }
    }, 15000);
    this.heartbeatTimer.unref?.();
  }

  subscribe(res: Response, junctionId?: string): () => void {
    const id = this.nextClientId++;
    res.setTimeout(0);
    res.socket?.setKeepAlive(true);
    res.socket?.setNoDelay(true);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    res.write(
      `event: connected\ndata: ${JSON.stringify({ clientId: id, junctionId: junctionId ?? null })}\n\n`
    );

    this.clients.set(id, { id, res, junctionId });

    return () => {
      this.clients.delete(id);
    };
  }

  publish(eventName: string, payload: unknown): void {
    const data = JSON.stringify(payload);
    const payloadJunctionId =
      typeof payload === "object" &&
      payload !== null &&
      "junctionId" in payload
        ? String((payload as { junctionId?: unknown }).junctionId ?? "")
        : undefined;

    for (const client of this.clients.values()) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.clients.delete(client.id);
        continue;
      }
      if (
        client.junctionId &&
        payloadJunctionId &&
        client.junctionId !== payloadJunctionId
      ) {
        continue;
      }
      try {
        client.res.write(`event: ${eventName}\ndata: ${data}\n\n`);
      } catch {
        this.clients.delete(client.id);
      }
    }
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.clients.values()) {
      try {
        client.res.end();
      } catch {
        // ignore closed sockets
      }
    }
    this.clients.clear();
  }
}

export class NoopEventBus implements RealtimeEventBus {
  publish(): void {
    // no-op for unit tests
  }
}
