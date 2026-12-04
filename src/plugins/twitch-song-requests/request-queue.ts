/**
 * A waiting line for song requests. Looking a song up takes a second or two, so
 * requests are handled one by one in arrival order. `!priority` jumps ahead of
 * the line; a viewer can only keep a few requests in flight, so nobody has to
 * wait long behind a spammer.
 */

export interface QueuedRequestJob {
  /** Viewer login, used for the per-viewer waiting cap. */
  user: string;
  /** Deduplication key inside one viewer's requests. */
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

export class RequestQueue<Job extends QueuedRequestJob, Result> {
  private readonly pending: PendingJob<Job, Result>[] = [];
  private active: PendingJob<Job, Result> | null = null;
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
    return this.pending.length;
  }

  enqueue(job: Job): EnqueueOutcome<Result> {
    if (
      !job.bypassUserLimit &&
      this.inFlightFor(job.user) >= this.options.maxPerUser
    ) {
      return { queued: false, reason: 'user-limit' };
    }

    if (this.inFlight() >= this.options.maxTotal) {
      return { queued: false, reason: 'full' };
    }

    if (
      this.pending.some(
        (pending) =>
          pending.job.user === job.user && pending.job.key === job.key,
      ) ||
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

    this.pending.push({ job, resolve });
    this.start();

    return { queued: true, done };
  }

  /** Drops every waiting job. A job that is already running still finishes. */
  cancelAll(): void {
    for (const pending of this.pending) {
      pending.resolve(null);
    }

    this.pending.length = 0;
  }

  private inFlight(): number {
    return this.pending.length + (this.active ? 1 : 0);
  }

  private inFlightFor(user: string): number {
    const running = this.active?.job.user === user ? 1 : 0;

    return (
      running +
      this.pending.filter((pending) => pending.job.user === user).length
    );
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
      if (this.pending.length > 0) this.start();
    }
  }

  private takeNext(): PendingJob<Job, Result> | null {
    if (this.pending.length === 0) return null;

    // Requests keep their arrival order; priority requests jump ahead of them.
    const index = this.pending.findIndex((pending) => pending.job.priority);
    const [next] = this.pending.splice(index >= 0 ? index : 0, 1);

    return next;
  }
}
