import {
  AuditEntry,
  AuditEntryInput,
  AuditHistoryFilter,
  ControllerAckInput,
  ControllerBehaviorMode,
  ControllerDispatchIntent,
  JunctionState,
  TelemetryEventInput,
} from "./types";

export interface TelemetryRecordCheck {
  alreadyProcessed: boolean;
  previousOutcome?: string;
  lastSequenceNo: number | null;
}

export interface InterlockRepository {
  listJunctions(): Promise<JunctionState[]>;
  getJunction(junctionId: string): Promise<JunctionState | null>;
  createJunction(
    state: JunctionState,
    initialAudit?: AuditEntryInput
  ): Promise<JunctionState>;

  /**
   * Atomically persists updated junction state (checking optimistic lock version)
   * and appends immutable audit entries.
   */
  saveJunctionTransition(
    expectedVersion: number,
    nextState: JunctionState,
    auditEntries: AuditEntryInput[]
  ): Promise<JunctionState>;

  /**
   * Checks idempotency (event_id) and ordering (sequence_no) for a telemetry event.
   */
  checkTelemetryEvent(
    junctionId: string,
    eventId: string,
    streamKey: string
  ): Promise<TelemetryRecordCheck>;

  /**
   * Atomically records a processed telemetry event, updates sequence tracker,
   * saves junction state (if state changed), and appends audit entries.
   */
  saveTelemetryOutcome(params: {
    event: TelemetryEventInput;
    streamKey: string;
    outcome: "APPLIED" | "OUT_OF_ORDER_IGNORED";
    expectedVersion?: number;
    nextState?: JunctionState;
    auditEntries: AuditEntryInput[];
  }): Promise<JunctionState>;

  getAuditHistory(
    junctionId: string,
    filter: AuditHistoryFilter
  ): Promise<{ items: AuditEntry[]; total: number }>;

  ping(): Promise<boolean>;
}

export interface ControllerBehaviorConfig {
  mode: ControllerBehaviorMode;
  delayMs: number;
}

export type ControllerFeedbackCallback = (
  feedback: ControllerAckInput
) => Promise<void>;

export interface SignalControllerAdapter {
  onFeedback(callback: ControllerFeedbackCallback): void;
  dispatch(intent: ControllerDispatchIntent): Promise<void>;
  setBehavior(junctionId: string, config: ControllerBehaviorConfig): void;
  getBehavior(junctionId: string): ControllerBehaviorConfig;
  simulateFeedback(feedback: ControllerAckInput): Promise<void>;
  dispose(): void;
}

export interface RealtimeEventBus {
  publish(eventName: string, payload: unknown): void;
}
