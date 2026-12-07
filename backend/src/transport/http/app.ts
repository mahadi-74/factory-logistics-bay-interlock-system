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
  corsOrigin,
}: AppDependencies): Express {
  const app = express();

  const extraOrigins =
    corsOrigin && corsOrigin !== "*"
      ? corsOrigin.split(",").map((s) => s.trim())
      : [];

  const allowedOrigins = [
    "http://localhost:5173",
    "https://factory-logistics-interlock-system.vercel.app",
    process.env.FRONTEND_URL,
    ...extraOrigins,
  ]
    .filter((v): v is string => Boolean(v))
    .map((o) => o.replace(/\/$/, ""));

  const corsOptions: cors.CorsOptions = {
    origin: (origin, callback) => {
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        origin.endsWith(".vercel.app")
      ) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      }
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  };

  app.use(cors(corsOptions));
  app.options("*", cors(corsOptions));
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
