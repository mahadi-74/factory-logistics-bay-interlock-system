/**
 * Per-junction FIFO async serializer (Actor / Mailbox pattern).
 *
 * Concurrency guarantee:
 *  - Operations targeting the SAME junction_id execute strictly sequentially in arrival order,
 *    preventing read-modify-write races when events arrive milliseconds apart.
 *  - Operations targeting DIFFERENT junction_ids run in parallel without blocking one another.
 */
export class JunctionActorRegistry {
  private readonly chains = new Map<string, Promise<unknown>>();

  enqueue<T>(junctionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(junctionId) ?? Promise.resolve();

    const next = previous
      .catch(() => undefined)
      .then(() => task());

    const tracked = next
      .catch(() => undefined)
      .finally(() => {
        if (this.chains.get(junctionId) === tracked) {
          this.chains.delete(junctionId);
        }
      });

    this.chains.set(junctionId, tracked);
    return next;
  }

  activeJunctionCount(): number {
    return this.chains.size;
  }
}
