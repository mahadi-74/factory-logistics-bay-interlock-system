export const DIRECTIONS = ["NORTH", "SOUTH", "EAST", "WEST"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const CORRIDORS = ["NS", "EW"] as const;
export type Corridor = (typeof CORRIDORS)[number];

export type SignalColor = "RED" | "YELLOW" | "GREEN";

export type SignalPhase =
  | "ALL_RED"
  | "NS_GREEN"
  | "NS_YELLOW"
  | "EW_GREEN"
  | "EW_YELLOW";

export type SignalMap = Record<Direction, SignalColor>;

export type JunctionMode = "AUTOMATIC" | "MANUAL" | "EMERGENCY" | "DEGRADED";

export const VEHICLE_TYPES = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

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

export type TelemetryEventType = "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";

export interface TelemetryEventInput {
  event_id: string;
  junction_id: string;
  event_type: TelemetryEventType;
  direction: Direction;
  vehicle_id: string;
  vehicle_type: VehicleType;
  sequence_no: number;
  timestamp: string;
}

export type OperatorCommandType =
  | "MANUAL_GREEN_REQUEST"
  | "RETURN_TO_AUTOMATIC"
  | "RECOVER_DEGRADED";

export interface OperatorCommandInput {
  command: OperatorCommandType;
  corridor?: Corridor;
  direction?: Direction;
  ttl_seconds?: number;
  operator_id?: string;
  reason?: string;
}

export type ControllerAckStatus = "ACK" | "NACK" | "OFFLINE" | "DELAYED_ACK";

export interface ControllerAckInput {
  junction_id: string;
  command_id?: string;
  status: ControllerAckStatus;
  delay_ms?: number;
  reported_signals?: SignalMap;
  reason?: string;
  set_behavior_mode?: ControllerBehaviorMode;
}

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

export interface JunctionTimingConfig {
  yellowDurationMs: number;
  allRedDurationMs: number;
  minGreenDurationMs: number;
  ackTimeoutMs: number;
  starvationThresholdSec: number;
  defaultManualTtlSec: number;
}

export const DEFAULT_TIMING_CONFIG: JunctionTimingConfig = {
  yellowDurationMs: 5000,
  allRedDurationMs: 2000,
  minGreenDurationMs: 5000,
  ackTimeoutMs: 3000,
  starvationThresholdSec: 30,
  defaultManualTtlSec: 60,
};

export interface JunctionState {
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
  timing: JunctionTimingConfig;
  queues: Record<Direction, DirectionQueueState>;
  queuedVehicles: QueuedVehicleState[];
  version: number;
  createdAt: string;
  updatedAt: string;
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

export type AuditActor =
  | "SYSTEM"
  | "TELEMETRY"
  | "OPERATOR"
  | "PLC_CONTROLLER"
  | "RECOVERY";

export interface AuditEntryInput {
  junctionId: string;
  eventType: string;
  direction: Direction | null;
  mode: JunctionMode;
  actor: AuditActor;
  summary: string;
  payload: Record<string, unknown>;
}

export interface AuditEntry extends AuditEntryInput {
  id: string;
  createdAt: string;
}

export interface AuditHistoryFilter {
  eventType?: string;
  direction?: Direction;
  mode?: JunctionMode;
  limit?: number;
  offset?: number;
}

export interface CreateJunctionInput {
  id: string;
  name: string;
  timing?: Partial<JunctionTimingConfig>;
}

export type ScheduledTimerKind =
  | "YELLOW_COMPLETE"
  | "ALL_RED_COMPLETE"
  | "MANUAL_EXPIRY"
  | "ACK_TIMEOUT"
  | "SCHEDULE_EVAL";

export interface ScheduledTimerIntent {
  kind: ScheduledTimerKind;
  delayMs: number;
  transitionId?: string;
  commandId?: string;
}

export interface ControllerDispatchIntent {
  commandId: string;
  junctionId: string;
  targetPhase: SignalPhase;
  targetSignals: SignalMap;
  deadlineAt: string;
}

export interface StateTransitionResult {
  nextState: JunctionState;
  dispatchCommand?: ControllerDispatchIntent;
  timersToSchedule: ScheduledTimerIntent[];
  timersToCancel: ScheduledTimerKind[];
  auditEntries: AuditEntryInput[];
}

export class DomainError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: unknown
  ) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class SafetyInvariantViolationError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 500, "SAFETY_INVARIANT_VIOLATION", details);
  }
}

export class DomainConflictError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 409, "CONFLICT", details);
  }
}

export class NotFoundError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 404, "NOT_FOUND", details);
  }
}

export class ValidationError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 400, "VALIDATION_ERROR", details);
  }
}

export class OptimisticLockError extends DomainError {
  constructor(junctionId: string, expectedVersion: number) {
    super(
      `Optimistic lock conflict for junction "${junctionId}" at version ${expectedVersion}`,
      409,
      "OPTIMISTIC_LOCK_CONFLICT",
      { junctionId, expectedVersion }
    );
  }
}
