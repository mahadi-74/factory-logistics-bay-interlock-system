import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { InterlockService } from "../application/interlockService";
import { SystemClock } from "../domain/clock";
import { InterlockRepository } from "../domain/ports";
import { createInitialJunctionState } from "../domain/stateMachine";
import { SimulatedPlcAdapter } from "../infrastructure/controller/simulatedPlcAdapter";
import { SseBroker } from "../infrastructure/events/sseBroker";
import { InMemoryInterlockRepository } from "../infrastructure/persistence/inMemoryRepository";
import {
  disconnectPrisma,
  getPrismaClient,
} from "../infrastructure/persistence/prismaClient";
import { PrismaInterlockRepository } from "../infrastructure/persistence/prismaRepository";
import { createApp } from "./http/app";

// Load .env.local first (Supabase guide convention), then .env as fallback
const envLocalPath = path.resolve(process.cwd(), ".env.local");
if (fs.existsSync(envLocalPath)) {
  dotenv.config({ path: envLocalPath });
}
dotenv.config();

async function bootstrap(): Promise<void> {
  const port = Number(process.env.PORT ?? 4000);
  const corsOrigin = process.env.CORS_ORIGIN ?? "http://localhost:5173";
  const useInMemory = process.env.USE_IN_MEMORY_DB === "true";

  const clock = new SystemClock();
  const sseBroker = new SseBroker();
  const controller = new SimulatedPlcAdapter(clock);

  let repo: InterlockRepository;
  if (useInMemory) {
    console.warn(
      "[Boot] USE_IN_MEMORY_DB=true — running with in-memory repository (data will not persist across restarts)"
    );
    const memRepo = new InMemoryInterlockRepository();
    const initialA = createInitialJunctionState(
      { id: "junction-a", name: "Junction A - Main Receiving Corridor" },
      clock.now()
    );
    await memRepo.createJunction(initialA, {
      junctionId: initialA.id,
      eventType: "JUNCTION_SEEDED",
      direction: null,
      mode: initialA.mode,
      actor: "SYSTEM",
      summary: "Initialized Junction A in safe ALL_RED state (in-memory mode)",
      payload: {},
    });
    repo = memRepo;
  } else {
    const prisma = getPrismaClient();
    repo = new PrismaInterlockRepository(prisma);
  }

  const service = new InterlockService(repo, controller, clock, sseBroker);

  // Execute crash recovery protocol across all persisted junctions on startup
  const recovered = await service.recoverOnStartup();
  console.log(
    `[Boot] Crash recovery completed for ${recovered.length} persisted junction(s).`
  );

  const app = createApp({ service, sseBroker, corsOrigin });
  const server = app.listen(port, () => {
    console.log(
      `[Server] Factory Interlock System listening on http://localhost:${port}`
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`\n[Shutdown] Received ${signal}; closing gracefully...`);
    service.dispose();
    sseBroker.close();
    server.close(async () => {
      if (!useInMemory) {
        await disconnectPrisma();
      }
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

bootstrap().catch((err) => {
  console.error("[Fatal Boot Error]", err);
  process.exit(1);
});
