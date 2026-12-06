import cors from "cors";
import express, { Express } from "express";
import { InterlockService } from "../../application/interlockService";
import { SseBroker } from "../../infrastructure/events/sseBroker";
import { createApiRouter } from "./routes";
import { errorHandler } from "./errorHandler";

export interface AppDependencies {
  service: InterlockService;
  sseBroker?: SseBroker;
  corsOrigin?: string;
}

export function createApp({
  service,
  sseBroker,
  corsOrigin = "*",
}: AppDependencies): Express {
  const app = express();

  app.use(
    cors({
      origin: corsOrigin === "*" ? true : corsOrigin.split(",").map((s) => s.trim()),
      credentials: true,
    })
  );
  app.use(express.json({ limit: "256kb" }));

  app.use("/api", createApiRouter(service, sseBroker));

  app.use((_req, res) => {
    res.status(404).json({
      error: "NOT_FOUND",
      message: "Endpoint not found",
    });
  });

  app.use(errorHandler);
  return app;
}
