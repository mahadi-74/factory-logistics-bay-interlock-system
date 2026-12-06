import {
  AuditEntry,
  ControllerBehaviorMode,
  Corridor,
  Direction,
  JunctionMode,
  JunctionView,
  VehicleType,
} from "../types/interlock";

const API_BASE =
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") ??
  "";

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status: number, code = "API_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(
  path: string,
  options?: RequestInit
): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      headers: {
        "Content-Type": "application/json",
        ...(options?.headers ?? {}),
      },
      ...options,
    });
  } catch {
    throw new ApiError(
      "Cannot reach backend API. Verify the interlock server is running on port 4000.",
      0,
      "BACKEND_OFFLINE"
    );
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      body.message ?? `Request failed with HTTP ${res.status}`,
      res.status,
      body.error ?? "HTTP_ERROR"
    );
  }

  return { status: res.status, data: body as T };
}

export const apiClient = {
  async listJunctions(): Promise<JunctionView[]> {
    const { data } = await requestJson<{ junctions: JunctionView[] }>(
      "/api/junctions"
    );
    return data.junctions;
  },

  async getJunction(id: string): Promise<JunctionView> {
    const { data } = await requestJson<{ junction: JunctionView }>(
      `/api/junctions/${encodeURIComponent(id)}`
    );
    return data.junction;
  },

  async createJunction(payload: {
    id: string;
    name: string;
    timing?: {
      yellowDurationMs?: number;
      allRedDurationMs?: number;
      minGreenDurationMs?: number;
      ackTimeoutMs?: number;
    };
  }): Promise<JunctionView> {
    const { data } = await requestJson<{ junction: JunctionView }>(
      "/api/junctions",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
    return data.junction;
  },

  async sendTelemetry(payload: {
    event_id: string;
    junction_id: string;
    event_type: "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";
    direction: Direction;
    vehicle_id: string;
    vehicle_type: VehicleType;
    sequence_no: number;
    timestamp: string;
  }): Promise<{
    httpStatus: number;
    status: "APPLIED" | "DUPLICATE_IGNORED" | "OUT_OF_ORDER_IGNORED";
    event_id: string;
    junction: JunctionView;
  }> {
    const { status, data } = await requestJson<{
      status: "APPLIED" | "DUPLICATE_IGNORED" | "OUT_OF_ORDER_IGNORED";
      event_id: string;
      junction: JunctionView;
    }>("/api/telemetry/events", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return { httpStatus: status, ...data };
  },

  async sendCommand(
    junctionId: string,
    payload: {
      command:
        | "MANUAL_GREEN_REQUEST"
        | "RETURN_TO_AUTOMATIC"
        | "RECOVER_DEGRADED";
      corridor?: Corridor;
      direction?: Direction;
      ttl_seconds?: number;
      operator_id?: string;
      reason?: string;
    }
  ): Promise<{ httpStatus: number; junction: JunctionView }> {
    const { status, data } = await requestJson<{ junction: JunctionView }>(
      `/api/junctions/${encodeURIComponent(junctionId)}/commands`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
    return { httpStatus: status, junction: data.junction };
  },

  async sendControllerAck(payload: {
    junction_id: string;
    command_id?: string;
    status: "ACK" | "NACK" | "OFFLINE" | "DELAYED_ACK";
    delay_ms?: number;
    reason?: string;
    set_behavior_mode?: ControllerBehaviorMode;
  }): Promise<{ junction: JunctionView }> {
    const { data } = await requestJson<{ junction: JunctionView }>(
      "/api/controller/ack",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
    return data;
  },

  async getHistory(
    junctionId: string,
    filters: {
      eventType?: string;
      direction?: Direction | "";
      mode?: JunctionMode | "";
      limit?: number;
    }
  ): Promise<{ items: AuditEntry[]; total: number }> {
    const params = new URLSearchParams();
    if (filters.eventType) params.set("event_type", filters.eventType);
    if (filters.direction) params.set("direction", filters.direction);
    if (filters.mode) params.set("mode", filters.mode);
    params.set("limit", String(filters.limit ?? 80));

    const { data } = await requestJson<{ items: AuditEntry[]; total: number }>(
      `/api/junctions/${encodeURIComponent(junctionId)}/history?${params.toString()}`
    );
    return data;
  },

  streamUrl(): string {
    return `${API_BASE}/api/events/stream`;
  },
};
