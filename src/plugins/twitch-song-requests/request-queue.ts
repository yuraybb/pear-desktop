/**
 * A waiting line for song requests. Looking a song up takes a second or two, so
 * requests are handled one by one; the line interleaves viewers instead of
 * serving them strictly first-come, first-served, so one person cannot delay
 * everybody else.
 */

export interface QueuedRequestJob {
  /** Viewer login used for round-robin fairness. */
  user: string;
  /** Deduplication key inside one viewer's line. */
  key: string;
  priority: boolean;
  /** Paid requests ignore the per-viewer waiting cap. */
  bypassUserLimit?: boolean;
}

export type EnqueueOutcome<Result> =
  | { queued: true; done: Promise<Result | null> }
  | { queued: false; reason: 'duplicate' | 'full' | 'user-limit' };

interface PendingJob<Job, Result> {
  job: Job;
  resolve: (result: Result | null) => void;
}

interface UserLine<Job, Result> {
  priority: PendingJob<Job, Result>[];
  normal: PendingJob<Job, Result>[];
}

export class FairRequestQueue<Job extends QueuedRequestJob, Result> {
  private readonly lines = new Map<string, UserLine<Job, Result>>();
  private order: string[] = [];
  private active: PendingJob<Job, Result> | null = null;
  private total = 0;
  private running = false;

  constructor(
    private readonly options: {
      maxTotal: number;
      maxPerUser: number;
      onError?: (error: unknown) => void;
      process: (job: Job) => Promise<Result>;
    },
  ) {}

  /** Jobs that are still waiting for their turn. */
  get size(): number {
    return this.total;
  }

  enqueue(job: Job): EnqueueOutcome<Result> {
    const existing = this.lines.get(job.user);
    const waiting = existing
      ? existing.priority.length + existing.normal.length
      : 0;

    if (!job.bypassUserLimit && waiting >= this.options.maxPerUser) {
      return { queued: false, reason: 'user-limit' };
    }

    if (this.total >= this.options.maxTotal) {
      return { queued: false, reason: 'full' };
    }

    const duplicated = existing
      ? [...existing.priority, ...existing.normal].some(
          (pending) => pending.job.key === job.key,
        )
      : false;

    if (
      duplicated ||
      (this.active !== null &&
        this.active.job.user === job.user &&
        this.active.job.key === job.key)
    ) {
      return { queued: false, reason: 'duplicate' };
    }

    let resolve: (result: Result | null) => void = () => {};
    const done = new Promise<Result | null>((settle) => {
      resolve = settle;
    });

    const line = existing ?? { priority: [], normal: [] };
    if (!existing) this.lines.set(job.user, line);

    (job.priority ? line.priority : line.normal).push({ job, resolve });
    this.total += 1;

    if (!this.order.includes(job.user)) this.order.push(job.user);

    this.start();

    return { queued: true, done };
  }

  /** Drops every waiting job. A job that is already running still finishes. */
  cancelAll(): void {
    for (const line of this.lines.values()) {
      for (const pending of [...line.priority, ...line.normal]) {
        pending.resolve(null);
      }
    }

    this.lines.clear();
    this.order = [];
    this.total = 0;
  }

  private start(): void {
    this.run().catch((error: unknown) => {
      this.options.onError?.(error);
    });
  }

  private async run(): Promise<void> {
    if (this.running) return;

    this.running = true;

    try {
      let pending = this.takeNext();

      while (pending) {
        this.active = pending;
        let result: Result | null = null;

        try {
          result = await this.options.process(pending.job);
        } catch (error) {
          this.options.onError?.(error);
        } finally {
          this.active = null;
        }

        pending.resolve(result);
        pending = this.takeNext();
      }
    } finally {
      this.running = false;

      // A job could have arrived while the loop was finishing.
      if (this.total > 0) this.start();
    }
  }

  private takeNext(): PendingJob<Job, Result> | null {
    // Priority jobs jump the line, but still take turns between viewers.
    for (const tier of ['priority', 'normal'] as const) {
      for (let index = 0; index < this.order.length; index += 1) {
        const user = this.order[index];
        const line = this.lines.get(user);
        if (!line) continue;

        const next = (
          tier === 'priority' ? line.priority : line.normal
        ).shift();
        if (!next) continue;

        this.total -= 1;

        if (line.priority.length === 0 && line.normal.length === 0) {
          this.lines.delete(user);
          this.order.splice(index, 1);
        } else {
          // Move the served viewer to the back so the next one gets a turn.
          this.order.splice(index, 1);
          this.order.push(user);
        }

        return next;
      }
    }

    return null;
  }
}
