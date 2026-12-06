import { Clock, TimerHandle } from "../../domain/clock";
import {
  ControllerBehaviorConfig,
  ControllerFeedbackCallback,
  SignalControllerAdapter,
} from "../../domain/ports";
import {
  ControllerAckInput,
  ControllerDispatchIntent,
} from "../../domain/types";

const DEFAULT_BEHAVIOR: ControllerBehaviorConfig = {
  mode: "AUTO_ACK",
  delayMs: 120,
};

/**
 * Simulates a physical PLC / Signal Controller per junction.
 * Supports:
 *  - AUTO_ACK: automatically ACKs dispatched commands after a short non-blocking delay (e.g. 120ms)
 *  - MANUAL_ACK: holds command in PENDING_ACK until POST /api/controller/ack is invoked (or ACK timeout fires)
 *  - DELAYED_ACK: ACKs after configured delayMs (may trigger timeout if delayMs > ackTimeoutMs)
 *  - ALWAYS_NACK: responds with NACK immediately (triggers DEGRADED / FAIL_SAFE)
 *  - OFFLINE: responds with OFFLINE (triggers DEGRADED / FAIL_SAFE)
 */
export class SimulatedPlcAdapter implements SignalControllerAdapter {
  private callback: ControllerFeedbackCallback | null = null;
  private readonly behaviors = new Map<string, ControllerBehaviorConfig>();
  private readonly timers = new Set<TimerHandle>();

  constructor(private readonly clock: Clock) {}

  onFeedback(callback: ControllerFeedbackCallback): void {
    this.callback = callback;
  }

  setBehavior(junctionId: string, config: ControllerBehaviorConfig): void {
    this.behaviors.set(junctionId, { ...config });
  }

  getBehavior(junctionId: string): ControllerBehaviorConfig {
    return (
      this.behaviors.get(junctionId) ?? {
        ...DEFAULT_BEHAVIOR,
      }
    );
  }

  async dispatch(intent: ControllerDispatchIntent): Promise<void> {
    const behavior = this.getBehavior(intent.junctionId);

    if (behavior.mode === "MANUAL_ACK") {
      // Wait for explicit POST /api/controller/ack or ACK_TIMEOUT
      return;
    }

    if (behavior.mode === "OFFLINE") {
      this.scheduleFeedback(
        {
          junction_id: intent.junctionId,
          command_id: intent.commandId,
          status: "OFFLINE",
          reason: "Simulated PLC controller is OFFLINE",
        },
        20
      );
      return;
    }

    if (behavior.mode === "ALWAYS_NACK") {
      this.scheduleFeedback(
        {
          junction_id: intent.junctionId,
          command_id: intent.commandId,
          status: "NACK",
          reason: `Simulated PLC rejected command ${intent.commandId} (${intent.targetPhase})`,
        },
        20
      );
      return;
    }

    const delayMs =
      behavior.mode === "DELAYED_ACK"
        ? Math.max(0, behavior.delayMs)
        : Math.max(0, behavior.delayMs);

    this.scheduleFeedback(
      {
        junction_id: intent.junctionId,
        command_id: intent.commandId,
        status: "ACK",
        reported_signals: intent.targetSignals,
      },
      delayMs
    );
  }

  async simulateFeedback(feedback: ControllerAckInput): Promise<void> {
    if (feedback.set_behavior_mode) {
      this.setBehavior(feedback.junction_id, {
        mode: feedback.set_behavior_mode,
        delayMs:
          feedback.delay_ms ??
          (feedback.set_behavior_mode === "DELAYED_ACK" ? 1500 : 120),
      });
    }

    if (feedback.status === "DELAYED_ACK") {
      const delay = Math.max(50, feedback.delay_ms ?? 1500);
      this.scheduleFeedback(
        {
          ...feedback,
          status: "ACK",
        },
        delay
      );
      return;
    }

    if (this.callback) {
      await this.callback(feedback);
    }
  }

  dispose(): void {
    for (const timer of this.timers) {
      timer.cancel();
    }
    this.timers.clear();
  }

  private scheduleFeedback(
    feedback: ControllerAckInput,
    delayMs: number
  ): void {
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(handle);
      if (this.callback) {
        void this.callback(feedback).catch((err) => {
          console.error(
            `[SimulatedPlcAdapter] Error delivering feedback for ${feedback.junction_id}:`,
            err
          );
        });
      }
    }, delayMs);
    this.timers.add(handle);
  }
}
