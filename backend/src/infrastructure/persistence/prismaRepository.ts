import { Prisma, PrismaClient } from "@prisma/client";
import {
  AuditEntry,
  AuditEntryInput,
  AuditHistoryFilter,
  DIRECTIONS,
  Direction,
  DirectionQueueState,
  DomainConflictError,
  JunctionState,
  NotFoundError,
  OptimisticLockError,
  SignalMap,
  TelemetryEventInput,
} from "../../domain/types";
import {
  InterlockRepository,
  TelemetryRecordCheck,
} from "../../domain/ports";
import { createEmptyDirectionQueue } from "../../domain/stateMachine";

type JunctionWithRelations = Prisma.JunctionGetPayload<{
  include: {
    queues: true;
    queuedVehicles: true;
  };
}>;

function toDomainJunction(row: JunctionWithRelations): JunctionState {
  const queues: Record<Direction, DirectionQueueState> = {
    NORTH: createEmptyDirectionQueue("NORTH"),
    SOUTH: createEmptyDirectionQueue("SOUTH"),
    EAST: createEmptyDirectionQueue("EAST"),
    WEST: createEmptyDirectionQueue("WEST"),
  };

  for (const q of row.queues) {
    queues[q.direction as Direction] = {
      direction: q.direction as Direction,
      vehicleCount: q.vehicleCount,
      emergencyCount: q.emergencyCount,
      truckCount: q.truckCount,
      forkliftCount: q.forkliftCount,
      employeeCount: q.employeeCount,
      oldestArrivedAt: q.oldestArrivedAt
        ? q.oldestArrivedAt.toISOString()
        : null,
    };
  }

  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    desiredPhase: row.desiredPhase,
    actualPhase: row.actualPhase,
    desiredSignals: row.desiredSignals as unknown as SignalMap,
    actualSignals: row.actualSignals as unknown as SignalMap,
    targetPhase: row.targetPhase,
    transitionId: row.transitionId,
    transitionStartedAt: row.transitionStartedAt
      ? row.transitionStartedAt.toISOString()
      : null,
    phaseEnteredAt: row.phaseEnteredAt.toISOString(),
    manualExpiresAt: row.manualExpiresAt
      ? row.manualExpiresAt.toISOString()
      : null,
    controllerStatus: row.controllerStatus,
    pendingCommand:
      row.pendingCommandId &&
      row.pendingCommandPhase &&
      row.pendingCommandSignals &&
      row.pendingCommandIssuedAt &&
      row.pendingCommandDeadline
        ? {
            commandId: row.pendingCommandId,
            targetPhase: row.pendingCommandPhase,
            targetSignals: row.pendingCommandSignals as unknown as SignalMap,
            issuedAt: row.pendingCommandIssuedAt.toISOString(),
            deadlineAt: row.pendingCommandDeadline.toISOString(),
          }
        : null,
    degradedReason: row.degradedReason,
    timing: {
      yellowDurationMs: row.yellowDurationMs,
      allRedDurationMs: row.allRedDurationMs,
      minGreenDurationMs: row.minGreenDurationMs,
      ackTimeoutMs: row.ackTimeoutMs,
      starvationThresholdSec: row.starvationThresholdSec,
      defaultManualTtlSec: row.defaultManualTtlSec,
    },
    queues,
    queuedVehicles: row.queuedVehicles.map((v) => ({
      vehicleId: v.vehicleId,
      direction: v.direction as Direction,
      vehicleType: v.vehicleType,
      arrivedAt: v.arrivedAt.toISOString(),
    })),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class PrismaInterlockRepository implements InterlockRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async listJunctions(): Promise<JunctionState[]> {
    const rows = await this.prisma.junction.findMany({
      include: {
        queues: true,
        queuedVehicles: { orderBy: { arrivedAt: "asc" } },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(toDomainJunction);
  }

  async getJunction(junctionId: string): Promise<JunctionState | null> {
    const row = await this.prisma.junction.findUnique({
      where: { id: junctionId },
      include: {
        queues: true,
        queuedVehicles: { orderBy: { arrivedAt: "asc" } },
      },
    });
    return row ? toDomainJunction(row) : null;
  }

  async createJunction(
    state: JunctionState,
    initialAudit?: AuditEntryInput
  ): Promise<JunctionState> {
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const junction = await tx.junction.create({
          data: {
            id: state.id,
            name: state.name,
            mode: state.mode,
            desiredPhase: state.desiredPhase,
            actualPhase: state.actualPhase,
            desiredSignals: state.desiredSignals as unknown as Prisma.InputJsonValue,
            actualSignals: state.actualSignals as unknown as Prisma.InputJsonValue,
            targetPhase: state.targetPhase,
            transitionId: state.transitionId,
            transitionStartedAt: state.transitionStartedAt
              ? new Date(state.transitionStartedAt)
              : null,
            phaseEnteredAt: new Date(state.phaseEnteredAt),
            manualExpiresAt: state.manualExpiresAt
              ? new Date(state.manualExpiresAt)
              : null,
            controllerStatus: state.controllerStatus,
            degradedReason: state.degradedReason,
            yellowDurationMs: state.timing.yellowDurationMs,
            allRedDurationMs: state.timing.allRedDurationMs,
            minGreenDurationMs: state.timing.minGreenDurationMs,
            ackTimeoutMs: state.timing.ackTimeoutMs,
            starvationThresholdSec: state.timing.starvationThresholdSec,
            defaultManualTtlSec: state.timing.defaultManualTtlSec,
            version: 1,
            queues: {
              create: DIRECTIONS.map((dir) => ({
                direction: dir,
                vehicleCount: state.queues[dir].vehicleCount,
                emergencyCount: state.queues[dir].emergencyCount,
                truckCount: state.queues[dir].truckCount,
                forkliftCount: state.queues[dir].forkliftCount,
                employeeCount: state.queues[dir].employeeCount,
                oldestArrivedAt: state.queues[dir].oldestArrivedAt
                  ? new Date(state.queues[dir].oldestArrivedAt)
                  : null,
              })),
            },
          },
          include: {
            queues: true,
            queuedVehicles: true,
          },
        });

        if (initialAudit) {
          await tx.auditLog.create({
            data: {
              junctionId: initialAudit.junctionId,
              eventType: initialAudit.eventType,
              direction: initialAudit.direction,
              mode: initialAudit.mode,
              actor: initialAudit.actor,
              summary: initialAudit.summary,
              payload: initialAudit.payload as Prisma.InputJsonValue,
            },
          });
        }

        return junction;
      });

      return toDomainJunction(created);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        throw new DomainConflictError(
          `Junction with id "${state.id}" already exists`
        );
      }
      throw err;
    }
  }

  private async persistStateInTx(
    tx: Prisma.TransactionClient,
    expectedVersion: number,
    nextState: JunctionState,
    auditEntries: AuditEntryInput[]
  ): Promise<JunctionState> {
    const updateRes = await tx.junction.updateMany({
      where: {
        id: nextState.id,
        version: expectedVersion,
      },
      data: {
        name: nextState.name,
        mode: nextState.mode,
        desiredPhase: nextState.desiredPhase,
        actualPhase: nextState.actualPhase,
        desiredSignals:
          nextState.desiredSignals as unknown as Prisma.InputJsonValue,
        actualSignals:
          nextState.actualSignals as unknown as Prisma.InputJsonValue,
        targetPhase: nextState.targetPhase,
        transitionId: nextState.transitionId,
        transitionStartedAt: nextState.transitionStartedAt
          ? new Date(nextState.transitionStartedAt)
          : null,
        phaseEnteredAt: new Date(nextState.phaseEnteredAt),
        manualExpiresAt: nextState.manualExpiresAt
          ? new Date(nextState.manualExpiresAt)
          : null,
        controllerStatus: nextState.controllerStatus,
        pendingCommandId: nextState.pendingCommand?.commandId ?? null,
        pendingCommandPhase: nextState.pendingCommand?.targetPhase ?? null,
        pendingCommandSignals: nextState.pendingCommand
          ? (nextState.pendingCommand
              .targetSignals as unknown as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        pendingCommandIssuedAt: nextState.pendingCommand
          ? new Date(nextState.pendingCommand.issuedAt)
          : null,
        pendingCommandDeadline: nextState.pendingCommand
          ? new Date(nextState.pendingCommand.deadlineAt)
          : null,
        degradedReason: nextState.degradedReason,
        version: expectedVersion + 1,
        updatedAt: new Date(nextState.updatedAt),
      },
    });

    if (updateRes.count === 0) {
      throw new OptimisticLockError(nextState.id, expectedVersion);
    }

    for (const dir of DIRECTIONS) {
      const q = nextState.queues[dir];
      await tx.directionQueue.upsert({
        where: {
          junctionId_direction: {
            junctionId: nextState.id,
            direction: dir,
          },
        },
        update: {
          vehicleCount: q.vehicleCount,
          emergencyCount: q.emergencyCount,
          truckCount: q.truckCount,
          forkliftCount: q.forkliftCount,
          employeeCount: q.employeeCount,
          oldestArrivedAt: q.oldestArrivedAt
            ? new Date(q.oldestArrivedAt)
            : null,
        },
        create: {
          junctionId: nextState.id,
          direction: dir,
          vehicleCount: q.vehicleCount,
          emergencyCount: q.emergencyCount,
          truckCount: q.truckCount,
          forkliftCount: q.forkliftCount,
          employeeCount: q.employeeCount,
          oldestArrivedAt: q.oldestArrivedAt
            ? new Date(q.oldestArrivedAt)
            : null,
        },
      });
    }

    await tx.queuedVehicle.deleteMany({
      where: { junctionId: nextState.id },
    });
    if (nextState.queuedVehicles.length > 0) {
      await tx.queuedVehicle.createMany({
        data: nextState.queuedVehicles.map((v) => ({
          junctionId: nextState.id,
          direction: v.direction,
          vehicleId: v.vehicleId,
          vehicleType: v.vehicleType,
          arrivedAt: new Date(v.arrivedAt),
        })),
      });
    }

    if (auditEntries.length > 0) {
      await tx.auditLog.createMany({
        data: auditEntries.map((entry) => ({
          junctionId: entry.junctionId,
          eventType: entry.eventType,
          direction: entry.direction,
          mode: entry.mode,
          actor: entry.actor,
          summary: entry.summary,
          payload: entry.payload as Prisma.InputJsonValue,
        })),
      });
    }

    const updated = await tx.junction.findUnique({
      where: { id: nextState.id },
      include: {
        queues: true,
        queuedVehicles: { orderBy: { arrivedAt: "asc" } },
      },
    });
    if (!updated) {
      throw new NotFoundError(`Junction "${nextState.id}" not found`);
    }
    return toDomainJunction(updated);
  }

  async saveJunctionTransition(
    expectedVersion: number,
    nextState: JunctionState,
    auditEntries: AuditEntryInput[]
  ): Promise<JunctionState> {
    return this.prisma.$transaction((tx) =>
      this.persistStateInTx(tx, expectedVersion, nextState, auditEntries)
    );
  }

  async checkTelemetryEvent(
    junctionId: string,
    eventId: string,
    streamKey: string
  ): Promise<TelemetryRecordCheck> {
    const [existingEvent, tracker] = await Promise.all([
      this.prisma.processedTelemetryEvent.findUnique({
        where: { eventId },
      }),
      this.prisma.sequenceTracker.findUnique({
        where: {
          junctionId_streamKey: {
            junctionId,
            streamKey,
          },
        },
      }),
    ]);

    return {
      alreadyProcessed: existingEvent !== null,
      previousOutcome: existingEvent?.outcome,
      lastSequenceNo: tracker ? tracker.lastSequenceNo : null,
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
    return this.prisma.$transaction(async (tx) => {
      await tx.processedTelemetryEvent.create({
        data: {
          eventId: params.event.event_id,
          junctionId: params.event.junction_id,
          eventType: params.event.event_type,
          sequenceNo: params.event.sequence_no,
          outcome: params.outcome,
        },
      });

      if (params.outcome === "APPLIED") {
        await tx.sequenceTracker.upsert({
          where: {
            junctionId_streamKey: {
              junctionId: params.event.junction_id,
              streamKey: params.streamKey,
            },
          },
          update: {
            lastSequenceNo: params.event.sequence_no,
          },
          create: {
            junctionId: params.event.junction_id,
            streamKey: params.streamKey,
            lastSequenceNo: params.event.sequence_no,
          },
        });
      }

      if (params.nextState && params.expectedVersion !== undefined) {
        return this.persistStateInTx(
          tx,
          params.expectedVersion,
          params.nextState,
          params.auditEntries
        );
      }

      if (params.auditEntries.length > 0) {
        await tx.auditLog.createMany({
          data: params.auditEntries.map((entry) => ({
            junctionId: entry.junctionId,
            eventType: entry.eventType,
            direction: entry.direction,
            mode: entry.mode,
            actor: entry.actor,
            summary: entry.summary,
            payload: entry.payload as Prisma.InputJsonValue,
          })),
        });
      }

      const current = await tx.junction.findUnique({
        where: { id: params.event.junction_id },
        include: {
          queues: true,
          queuedVehicles: { orderBy: { arrivedAt: "asc" } },
        },
      });
      if (!current) {
        throw new NotFoundError(
          `Junction "${params.event.junction_id}" not found`
        );
      }
      return toDomainJunction(current);
    });
  }

  async getAuditHistory(
    junctionId: string,
    filter: AuditHistoryFilter
  ): Promise<{ items: AuditEntry[]; total: number }> {
    const where: Prisma.AuditLogWhereInput = {
      junctionId,
      ...(filter.eventType ? { eventType: filter.eventType } : {}),
      ...(filter.direction ? { direction: filter.direction } : {}),
      ...(filter.mode ? { mode: filter.mode } : {}),
    };

    const take = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const skip = Math.max(filter.offset ?? 0, 0);

    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip,
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return {
      items: rows.map((r) => ({
        id: r.id,
        junctionId: r.junctionId,
        eventType: r.eventType,
        direction: r.direction as Direction | null,
        mode: r.mode,
        actor: r.actor as AuditEntry["actor"],
        summary: r.summary,
        payload: r.payload as Record<string, unknown>,
        createdAt: r.createdAt.toISOString(),
      })),
      total,
    };
  }

  async ping(): Promise<boolean> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }
}
