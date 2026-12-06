import { NextFunction, Request, Response, Router } from "express";
import { z } from "zod";
import { InterlockService } from "../../application/interlockService";
import { SseBroker } from "../../infrastructure/events/sseBroker";
import {
  CORRIDORS,
  DIRECTIONS,
  VEHICLE_TYPES,
} from "../../domain/types";

const directionSchema = z.enum(DIRECTIONS);
const corridorSchema = z.enum(CORRIDORS);
const vehicleTypeSchema = z.enum(VEHICLE_TYPES);
const signalColorSchema = z.enum(["RED", "YELLOW", "GREEN"]);
const junctionModeSchema = z.enum([
  "AUTOMATIC",
  "MANUAL",
  "EMERGENCY",
  "DEGRADED",
]);

const telemetryEventSchema = z
  .object({
    event_id: z.string().trim().min(1, "event_id is required").max(128),
    junction_id: z.string().trim().min(1, "junction_id is required").max(64),
    event_type: z.enum(["VEHICLE_ARRIVED", "VEHICLE_CLEARED"]),
    direction: directionSchema,
    vehicle_id: z.string().trim().min(1, "vehicle_id is required").max(64),
    vehicle_type: vehicleTypeSchema,
    sequence_no: z.number().int().min(0, "sequence_no must be a non-negative integer"),
    timestamp: z
      .string()
      .refine((v) => !Number.isNaN(Date.parse(v)), "timestamp must be valid ISO-8601"),
  })
  .strict();

const operatorCommandSchema = z
  .object({
    command: z.enum([
      "MANUAL_GREEN_REQUEST",
      "RETURN_TO_AUTOMATIC",
      "RECOVER_DEGRADED",
    ]),
    corridor: corridorSchema.optional(),
    direction: directionSchema.optional(),
    ttl_seconds: z.number().int().min(1).max(3600).optional(),
    operator_id: z.string().trim().min(1).max(64).optional(),
    reason: z.string().trim().max(256).optional(),
  })
  .strict();

const createJunctionSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(
        /^[a-z0-9][a-z0-9-_]*$/,
        "id must be lowercase alphanumeric with hyphens or underscores (e.g. junction-b)"
      ),
    name: z.string().trim().min(2).max(120),
    timing: z
      .object({
        yellowDurationMs: z.number().int().min(1000).max(30000).optional(),
        allRedDurationMs: z.number().int().min(500).max(15000).optional(),
        minGreenDurationMs: z.number().int().min(1000).max(60000).optional(),
        ackTimeoutMs: z.number().int().min(500).max(30000).optional(),
        starvationThresholdSec: z.number().int().min(5).max(300).optional(),
        defaultManualTtlSec: z.number().int().min(5).max(3600).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const controllerAckSchema = z
  .object({
    junction_id: z.string().trim().min(1).max(64),
    command_id: z.string().trim().min(1).max(128).optional(),
    status: z.enum(["ACK", "NACK", "OFFLINE", "DELAYED_ACK"]),
    delay_ms: z.number().int().min(0).max(30000).optional(),
    reported_signals: z
      .object({
        NORTH: signalColorSchema,
        SOUTH: signalColorSchema,
        EAST: signalColorSchema,
        WEST: signalColorSchema,
      })
      .strict()
      .optional(),
    reason: z.string().trim().max(256).optional(),
    set_behavior_mode: z
      .enum(["AUTO_ACK", "MANUAL_ACK", "DELAYED_ACK", "ALWAYS_NACK", "OFFLINE"])
      .optional(),
  })
  .strict();

const historyQuerySchema = z.object({
  event_type: z.string().trim().min(1).optional(),
  direction: directionSchema.optional(),
  mode: junctionModeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res, next).catch(next);
  };
}

export function createApiRouter(
  service: InterlockService,
  sseBroker?: SseBroker
): Router {
  const router = Router();

  router.get(
    "/health",
    asyncRoute(async (_req, res) => {
      const health = await service.healthCheck();
      res.status(health.ok ? 200 : 503).json({
        status: health.ok ? "ok" : "degraded",
        database: health.dbConnected ? "connected" : "disconnected",
        timestamp: new Date().toISOString(),
      });
    })
  );

  router.get(
    "/junctions",
    asyncRoute(async (_req, res) => {
      const junctions = await service.listJunctions();
      res.json({ junctions });
    })
  );

  router.post(
    "/junctions",
    asyncRoute(async (req, res) => {
      const parsed = createJunctionSchema.parse(req.body);
      const created = await service.createJunction(parsed);
      res.status(201).json({ junction: created });
    })
  );

  router.get(
    "/junctions/:id",
    asyncRoute(async (req, res) => {
      const junction = await service.getJunction(String(req.params.id));
      res.json({ junction });
    })
  );

  router.post(
    "/telemetry/events",
    asyncRoute(async (req, res) => {
      const parsed = telemetryEventSchema.parse(req.body);
      const result = await service.ingestTelemetry(parsed);
      const statusCode = result.status === "APPLIED" ? 202 : 200;
      res.status(statusCode).json(result);
    })
  );

  router.post(
    "/junctions/:id/commands",
    asyncRoute(async (req, res) => {
      const parsed = operatorCommandSchema.parse(req.body);
      const junction = await service.submitOperatorCommand(
        String(req.params.id),
        parsed
      );
      res.status(202).json({
        accepted: true,
        command: parsed.command,
        junction,
      });
    })
  );

  router.post(
    "/controller/ack",
    asyncRoute(async (req, res) => {
      const parsed = controllerAckSchema.parse(req.body);
      const result = await service.submitControllerAck(parsed);
      res.status(200).json(result);
    })
  );

  router.get(
    "/junctions/:id/history",
    asyncRoute(async (req, res) => {
      const query = historyQuerySchema.parse(req.query);
      const history = await service.getAuditHistory(String(req.params.id), {
        eventType: query.event_type,
        direction: query.direction,
        mode: query.mode,
        limit: query.limit,
        offset: query.offset,
      });
      res.json(history);
    })
  );

  if (sseBroker) {
    router.get("/events/stream", (req, res) => {
      req.setTimeout(0);
      const junctionId =
        typeof req.query.junction_id === "string" &&
        req.query.junction_id.trim().length > 0
          ? req.query.junction_id.trim()
          : undefined;
      const unsubscribe = sseBroker.subscribe(res, junctionId);
      res.on("close", () => {
        unsubscribe();
      });
    });
  }

  return router;
}
