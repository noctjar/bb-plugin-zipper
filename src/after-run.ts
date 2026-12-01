// "After each run": pause a box once the automation threads started on it are
// done. A run only starts threads, so the plugin records them and acts when
// they go idle (or fail), from events and a once-a-minute sweep for anything an
// event missed (plugin reloads, server restarts).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { describeError } from "./zipbox";

export const AFTER_RUN = ["keep", "pause", "restore"] as const;
export type AfterRun = (typeof AFTER_RUN)[number];

const pendingSchema = z.object({
  hostId: z.string(),
  box: z.string(),
  profile: z.string(),
  /** Threads this run started on the host; the box pauses when all are done. */
  threadIds: z.array(z.string()),
  createdAt: z.number(),
  /** Wait this long after the run's threads finish before pausing. */
  delayMs: z.number().int().nonnegative().default(0),
  /** When the run's threads were all done (set once). */
  doneAt: z.number().nullable().default(null),
});
type Pending = z.infer<typeof pendingSchema>;

const key = (hostId: string) => `after-run/${hostId}`;
/** Give up on a pause that is still blocked by other work after this long. */
const GIVE_UP_MS = 6 * 60 * 60_000;
const DONE = new Set(["idle", "error"]);
const BUSY = new Set(["pending", "starting", "active", "stopping"]);

export interface AfterRunHooks {
  onChange(): void;
  /** Agent harness processes on the box that BB did not start (e.g. someone's terminal session). */
  outsideWork(hostId: string): Promise<string[]>;
  /** Called after a box was paused for a run. */
  onPaused(entry: { hostId: string; box: string; profile: string }): Promise<void>;
}

export function registerAfterRun(bb: BbPluginApi, hooks: AfterRunHooks) {
  async function threadDone(threadId: string): Promise<boolean> {
    // A run still being summarized or notified counts as busy.
    if ((await bb.storage.kv.get(`run-thread/${threadId}`)) !== undefined) return false;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      return DONE.has(String(thread.status)) || thread.archivedAt !== null;
    } catch {
      return true; // deleted
    }
  }

  async function settle(hostId: string): Promise<void> {
    const parsed = pendingSchema.safeParse(await bb.storage.kv.get(key(hostId)));
    if (!parsed.success) return;
    const pending = parsed.data;
    const remaining: string[] = [];
    for (const threadId of pending.threadIds) {
      if (!(await threadDone(threadId))) remaining.push(threadId);
    }
    if (remaining.length > 0) {
      if (remaining.length !== pending.threadIds.length) {
        await bb.storage.kv.set(key(hostId), { ...pending, threadIds: remaining });
      }
      return;
    }
    const doneAt = pending.doneAt ?? Date.now();
    if (pending.doneAt === null) await bb.storage.kv.set(key(hostId), { ...pending, threadIds: [], doneAt });
    if (Date.now() < doneAt + pending.delayMs) return; // still in the grace period; the sweep comes back
    const host = await bb.sdk.hosts.get({ hostId }).catch(() => null);
    if (host === null || host.lifecycle.phase !== "active") {
      await bb.storage.kv.delete(key(hostId)); // already paused, gone or being removed
      return;
    }
    // Other work on the box (a person's thread, another automation) keeps it on.
    const threads = await bb.sdk.threads.list({ hostId, archived: false, limit: 200 });
    const busy = threads.some((thread) => BUSY.has(String(thread.status)));
    if (busy) {
      if (Date.now() - doneAt - pending.delayMs > GIVE_UP_MS) {
        bb.log.info(`After-run pause of ${pending.box} given up: the box stayed busy`);
        await bb.storage.kv.delete(key(hostId));
      }
      return;
    }
    // Work outside BB: an agent someone runs in a Zipbox terminal or over SSH.
    const outside = await hooks.outsideWork(hostId).catch(() => [] as string[]);
    if (outside.length > 0) {
      if (Date.now() - doneAt - pending.delayMs > GIVE_UP_MS) {
        bb.log.info(`After-run pause of ${pending.box} given up: agents outside BB kept running (${outside.join(", ")})`);
        await bb.storage.kv.delete(key(hostId));
      }
      return;
    }
    try {
      await bb.sdk.hosts.experimental_suspend({ hostId });
      bb.log.info(`Paused ${pending.box} after profile ${pending.profile} finished`);
      await bb.storage.kv.delete(key(hostId));
      hooks.onChange();
      await hooks.onPaused({ hostId, box: pending.box, profile: pending.profile }).catch(() => undefined);
    } catch (error) {
      // machine_busy and similar: the sweep retries.
      bb.log.debug(`After-run pause of ${pending.box} deferred: ${describeError(error)}`);
    }
  }

  async function hostsWaiting(): Promise<string[]> {
    const keys = await bb.storage.kv.list("after-run/");
    return keys.map((entry) => entry.slice("after-run/".length));
  }

  const onThreadEnded = async (threadId: string) => {
    for (const hostId of await hostsWaiting()) {
      const parsed = pendingSchema.safeParse(await bb.storage.kv.get(key(hostId)));
      if (parsed.success && parsed.data.threadIds.includes(threadId)) await settle(hostId);
    }
  };
  bb.events.on("thread.idle", ({ thread }) => onThreadEnded(thread.id));
  bb.events.on("thread.failed", ({ thread }) => onThreadEnded(thread.id));
  bb.events.on("thread.archived", ({ thread }) => onThreadEnded(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => onThreadEnded(thread.id));

  bb.background.schedule("after-run-sweep", "* * * * *", async () => {
    for (const hostId of await hostsWaiting()) await settle(hostId);
  });

  return {
    settle,
    /** Record threads a run started on a box that should pause when they finish. */
    async track(entry: { hostId: string; box: string; profile: string; threadIds: string[]; delayMs?: number }) {
      const existing = pendingSchema.safeParse(await bb.storage.kv.get(key(entry.hostId)));
      const threadIds = [...new Set([...(existing.success ? existing.data.threadIds : []), ...entry.threadIds])];
      // A new run restarts the wait: the box pauses after the latest run's grace period.
      const next: Pending = { ...entry, threadIds, createdAt: Date.now(), delayMs: entry.delayMs ?? 0, doneAt: null };
      await bb.storage.kv.set(key(entry.hostId), next);
    },
  };
}
