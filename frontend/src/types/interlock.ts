export type Direction = "NORTH" | "SOUTH" | "EAST" | "WEST";
export type Corridor = "NS" | "EW";
export type SignalColor = "RED" | "YELLOW" | "GREEN";
export type SignalPhase =
  | "ALL_RED"
  | "NS_GREEN"
  | "NS_YELLOW"
  | "EW_GREEN"
  | "EW_YELLOW";
export type JunctionMode = "AUTOMATIC" | "MANUAL" | "EMERGENCY" | "DEGRADED";
export type VehicleType =
  | "EMERGENCY"
  | "TRUCK"
  | "FORKLIFT"
  | "EMPLOYEE_VEHICLE";
export type ControllerStatus =
  | "ONLINE"
  | "PENDING_ACK"
  | "NACK"
  | "OFFLINE"
  | "TIMEOUT";
export type ControllerBehaviorMode =
  | "AUTO_ACK"
  | "MANUAL_ACK"
  | "DELAYED_ACK"
  | "ALWAYS_NACK"
  | "OFFLINE";

export type SignalMap = Record<Direction, SignalColor>;

export interface DirectionQueueState {
  direction: Direction;
  vehicleCount: number;
  emergencyCount: number;
  truckCount: number;
  forkliftCount: number;
  employeeCount: number;
  oldestArrivedAt: string | null;
}

export interface QueuedVehicleState {
  vehicleId: string;
  direction: Direction;
  vehicleType: VehicleType;
  arrivedAt: string;
}

export interface PendingCommandState {
  commandId: string;
  targetPhase: SignalPhase;
  targetSignals: SignalMap;
  issuedAt: string;
  deadlineAt: string;
}

export interface PhaseScoreBreakdown {
  corridor: Corridor;
  totalScore: number;
  priorityScore: number;
  queueScore: number;
  waitScore: number;
  starvationBonus: number;
  vehicleCount: number;
  emergencyCount: number;
  oldestWaitSec: number;
}

export interface JunctionView {
  id: string;
  name: string;
  mode: JunctionMode;
  desiredPhase: SignalPhase;
  actualPhase: SignalPhase;
  desiredSignals: SignalMap;
  actualSignals: SignalMap;
  targetPhase: SignalPhase | null;
  transitionId: string | null;
  transitionStartedAt: string | null;
  phaseEnteredAt: string;
  manualExpiresAt: string | null;
  controllerStatus: ControllerStatus;
  pendingCommand: PendingCommandState | null;
  degradedReason: string | null;
  timing: {
    yellowDurationMs: number;
    allRedDurationMs: number;
    minGreenDurationMs: number;
    ackTimeoutMs: number;
    starvationThresholdSec: number;
    defaultManualTtlSec: number;
  };
  queues: Record<Direction, DirectionQueueState>;
  queuedVehicles: QueuedVehicleState[];
  scores: Record<Corridor, PhaseScoreBreakdown>;
  controllerBehavior: {
    mode: ControllerBehaviorMode;
    delayMs: number;
  };
  diverged: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AuditEntry {
  id: string;
  junctionId: string;
  eventType: string;
  direction: Direction | null;
  mode: JunctionMode;
  actor: string;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface StressTestItemResult {
  label: string;
  httpStatus: number;
  outcome: string;
  durationMs: number;
  ok: boolean;
}
