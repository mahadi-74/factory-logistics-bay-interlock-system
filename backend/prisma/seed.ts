import "dotenv/config";
import { Direction, PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({
  transactionOptions: {
    maxWait: 10000,
    timeout: 20000,
  },
});

const DIRECTIONS: Direction[] = ["NORTH", "SOUTH", "EAST", "WEST"];

const ALL_RED_SIGNALS = {
  NORTH: "RED",
  SOUTH: "RED",
  EAST: "RED",
  WEST: "RED",
};

async function main(): Promise<void> {
  const junctionId = "junction-a";

  await prisma.$transaction(async (tx) => {
    await tx.junction.upsert({
      where: { id: junctionId },
      update: {},
      create: {
        id: junctionId,
        name: "Junction A - Main Receiving Corridor",
        mode: "AUTOMATIC",
        desiredPhase: "ALL_RED",
        actualPhase: "ALL_RED",
        desiredSignals: ALL_RED_SIGNALS,
        actualSignals: ALL_RED_SIGNALS,
        controllerStatus: "ONLINE",
        yellowDurationMs: 5000,
        allRedDurationMs: 2000,
        minGreenDurationMs: 5000,
        ackTimeoutMs: 3000,
        starvationThresholdSec: 30,
        defaultManualTtlSec: 60,
        version: 1,
      },
    });

    for (const direction of DIRECTIONS) {
      await tx.directionQueue.upsert({
        where: {
          junctionId_direction: {
            junctionId,
            direction,
          },
        },
        update: {},
        create: {
          junctionId,
          direction,
          vehicleCount: 0,
          emergencyCount: 0,
          truckCount: 0,
          forkliftCount: 0,
          employeeCount: 0,
        },
      });
    }

    const existingAuditCount = await tx.auditLog.count({
      where: { junctionId },
    });

    if (existingAuditCount === 0) {
      await tx.auditLog.create({
        data: {
          junctionId,
          eventType: "JUNCTION_SEEDED",
          direction: null,
          mode: "AUTOMATIC",
          actor: "SYSTEM",
          summary: "Seeded Junction A with 4 DirectionQueue rows in safe ALL_RED state",
          payload: {
            directions: DIRECTIONS,
            initialPhase: "ALL_RED",
          },
        },
      });
    }
  });

  console.log("Seeded Junction A with 4 DirectionQueue rows successfully.");
}

main()
  .catch((err) => {
    console.error("Failed to seed database:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
