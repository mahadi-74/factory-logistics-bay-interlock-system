import crypto from "crypto";
import {
  AuditEntry,
  AuditEntryInput,
  AuditHistoryFilter,
  DomainConflictError,
  JunctionState,
  NotFoundError,
  OptimisticLockError,
  TelemetryEventInput,
} from "../../domain/types";
import {
  InterlockRepository,
  TelemetryRecordCheck,
} from "../../domain/ports";

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

/**
 * In-memory implementation of InterlockRepository with full optimistic locking,
 * telemetry deduplication, sequence tracking, and immutable audit log semantics.
 * Enables fast, deterministic domain/concurrency/crash-recovery tests without a live DB.
 */
export class InMemoryInterlockRepository implements InterlockRepository {
  private readonly junctions = new Map<string, JunctionState>();
  private readonly processedEvents = new Map<
    string,
    { junctionId: string; outcome: string }
  >();
  private readonly sequences = new Map<string, number>();
  private readonly auditLogs: AuditEntry[] = [];

  async listJunctions(): Promise<JunctionState[]> {
    return Array.from(this.junctions.values()).map(deepClone);
  }

  async getJunction(junctionId: string): Promise<JunctionState | null> {
    const found = this.junctions.get(junctionId);
    return found ? deepClone(found) : null;
  }

  async createJunction(
    state: JunctionState,
    initialAudit?: AuditEntryInput
  ): Promise<JunctionState> {
    if (this.junctions.has(state.id)) {
      throw new DomainConflictError(
        `Junction with id "${state.id}" already exists`
      );
    }
    const stored = deepClone(state);
    this.junctions.set(state.id, stored);

    if (initialAudit) {
      this.appendAudit([initialAudit], state.createdAt);
    }
    return deepClone(stored);
  }

  async saveJunctionTransition(
    expectedVersion: number,
    nextState: JunctionState,
    auditEntries: AuditEntryInput[]
  ): Promise<JunctionState> {
    const existing = this.junctions.get(nextState.id);
    if (!existing) {
      throw new NotFoundError(`Junction "${nextState.id}" not found`);
    }
    if (existing.version !== expectedVersion) {
      throw new OptimisticLockError(nextState.id, expectedVersion);
    }

    const saved = deepClone(nextState);
    saved.version = expectedVersion + 1;
    this.junctions.set(saved.id, saved);
    this.appendAudit(auditEntries, saved.updatedAt);

    return deepClone(saved);
  }

  async checkTelemetryEvent(
    junctionId: string,
    eventId: string,
    streamKey: string
  ): Promise<TelemetryRecordCheck> {
    const processed = this.processedEvents.get(eventId);
    const seq = this.sequences.get(`${junctionId}::${streamKey}`);
    return {
      alreadyProcessed: processed !== undefined,
      previousOutcome: processed?.outcome,
      lastSequenceNo: seq !== undefined ? seq : null,
    };
  }

  async saveTelemetryOutcome(params: {
    event: TelemetryEventInput;
    streamKey: string;
    outcome: "APPLIED" | "OUT_OF_ORDER_IGNORED";
    expectedVersion?: number;
    nextState?: JunctionState;
    auditEntries: AuditEntryInput[];
  }): Promise<JunctionState> {
    if (this.processedEvents.has(params.event.event_id)) {
      const cur = await this.getJunction(params.event.junction_id);
      if (!cur) {
        throw new NotFoundError(
          `Junction "${params.event.junction_id}" not found`
        );
      }
      return cur;
    }

    this.processedEvents.set(params.event.event_id, {
      junctionId: params.event.junction_id,
      outcome: params.outcome,
    });

    if (params.outcome === "APPLIED") {
      this.sequences.set(
        `${params.event.junction_id}::${params.streamKey}`,
        params.event.sequence_no
      );
    }

    if (params.nextState && params.expectedVersion !== undefined) {
      return this.saveJunctionTransition(
        params.expectedVersion,
        params.nextState,
        params.auditEntries
      );
    }

    const current = this.junctions.get(params.event.junction_id);
    if (!current) {
      throw new NotFoundError(
        `Junction "${params.event.junction_id}" not found`
      );
    }
    this.appendAudit(params.auditEntries, new Date().toISOString());
    return deepClone(current);
  }

  async getAuditHistory(
    junctionId: string,
    filter: AuditHistoryFilter
  ): Promise<{ items: AuditEntry[]; total: number }> {
    let matches = this.auditLogs.filter((a) => a.junctionId === junctionId);
    if (filter.eventType) {
      matches = matches.filter((a) => a.eventType === filter.eventType);
    }
    if (filter.direction) {
      matches = matches.filter((a) => a.direction === filter.direction);
    }
    if (filter.mode) {
      matches = matches.filter((a) => a.mode === filter.mode);
    }

    const ordered = [...matches].reverse();
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const offset = Math.max(filter.offset ?? 0, 0);

    return {
      items: ordered.slice(offset, offset + limit).map(deepClone),
      total: ordered.length,
    };
  }

  async ping(): Promise<boolean> {
    return true;
  }

  private appendAudit(entries: AuditEntryInput[], timestamp: string): void {
    for (const entry of entries) {
      this.auditLogs.push({
        ...deepClone(entry),
        id: `aud-${crypto.randomUUID().slice(0, 8)}`,
        createdAt: timestamp,
      });
    }
  }
}
