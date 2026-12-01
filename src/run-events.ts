// Follows the threads an automation run started, so "finished" and "failed"
// notifications go out when the agent is done, with its final reply.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { NotifyEvent, NotifyPayload, Notifier } from "./notify";
import { getProfile, type Profile } from "./profile";
import { DEFAULT_SUMMARY_PROMPT } from "./summary-prompt";

const runSchema = z.object({
  profile: z.string(),
  projectId: z.string(),
  projectName: z.string().nullable(),
  box: z.string(),
  boxUrl: z.string().nullable(),
  hostId: z.string().nullable(),
  threadTitle: z.string().nullable(),
  startedAt: z.number(),
  /** running → (summarizing →) notified. */
  phase: z.enum(["running", "summarizing"]).default("running"),
  /** The run's final reply, kept while the summary is written. */
  finalReply: z.string().nullable().default(null),
  finishedAt: z.number().nullable().default(null),
});
export type TrackedRun = z.infer<typeof runSchema>;

const key = (threadId: string) => `run-thread/${threadId}`;

export function buildPayload(
  event: NotifyEvent,
  profile: Pick<Profile, "name" | "description" | "automation">,
  target: { projectId: string; projectName: string | null; box: string; boxUrl: string | null; hostId: string | null },
  extra: {
    message: string;
    thread?: { id: string; url: string | null; title: string | null } | null;
    startedAt?: number | null;
    finishedAt?: number | null;
    needs?: NotifyPayload["needs"];
    finalReply?: string | null;
    summary?: string | null;
    test?: true;
  },
): NotifyPayload {
  const verb: Record<NotifyEvent, string> = {
    started: "started",
    finished: "finished",
    failed: "failed",
    not_ready: "skipped: box not ready",
    paused: "done; box paused",
  };
  const status: Record<NotifyEvent, NotifyPayload["run"]["status"]> = {
    started: "started",
    finished: "succeeded",
    failed: "failed",
    not_ready: "skipped",
    paused: "paused",
  };
  const startedAt = extra.startedAt ?? null;
  const finishedAt = extra.finishedAt ?? null;
  return {
    version: 1,
    event,
    title: `${profile.name} ${verb[event]} on ${target.box}${extra.test ? " (test)" : ""}`,
    message: extra.message,
    occurredAt: new Date().toISOString(),
    profile: { name: profile.name, description: profile.description ?? null },
    target,
    thread: extra.thread ?? null,
    run: {
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      finishedAt: finishedAt ? new Date(finishedAt).toISOString() : null,
      durationSeconds: startedAt && finishedAt ? Math.max(0, (finishedAt - startedAt) / 1000) : null,
      status: status[event],
    },
    automation: profile.automation ?? null,
    needs: extra.needs ?? [],
    finalReply: extra.finalReply ?? null,
    summary: extra.summary ?? null,
    ...(extra.test ? { test: true as const } : {}),
  };
}

export function registerRunEvents(bb: BbPluginApi, notifier: Notifier) {
  async function notifyDone(
    threadId: string,
    run: TrackedRun,
    event: "finished" | "failed",
    texts: { finalReply: string; summary: string | null; error?: string },
  ) {
    const profile = await getProfile(bb, run.profile);
    if (profile === null) return;
    const message =
      event === "failed"
        ? texts.error || "The run failed."
        : texts.summary || texts.finalReply || "The agent finished without a final message.";
    await notifier.send(
      profile,
      buildPayload(event, profile, run, {
        message,
        finalReply: texts.finalReply || null,
        summary: texts.summary,
        thread: { id: threadId, url: await notifier.threadUrl(threadId), title: run.threadTitle },
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? Date.now(),
      }),
    );
  }

  async function onIdle(threadId: string, lastAssistantText: string) {
    const parsed = runSchema.safeParse(await bb.storage.kv.get(key(threadId)));
    if (!parsed.success) return;
    const run = parsed.data;
    const text = lastAssistantText.slice(0, 3000);
    if (run.phase === "summarizing") {
      await bb.storage.kv.delete(key(threadId));
      await notifyDone(threadId, run, "finished", { finalReply: run.finalReply ?? "", summary: text.trim() || null });
      return;
    }
    const profile = await getProfile(bb, run.profile);
    const wantsSummary =
      profile?.summary?.enabled === true && (profile.notify ?? []).some((channel) => channel.events.includes("finished"));
    if (wantsSummary) {
      // Ask the same agent, which has the whole run in context, for a catch-up.
      await bb.storage.kv.set(key(threadId), { ...run, phase: "summarizing", finalReply: text, finishedAt: Date.now() });
      try {
        await bb.sdk.threads.send({
          threadId,
          input: [{ type: "text", text: profile?.summary?.prompt?.trim() || DEFAULT_SUMMARY_PROMPT, mentions: [] }],
          mode: "queue-if-active",
        });
        return;
      } catch (error) {
        bb.log.warn(`Could not ask ${threadId} for a summary: ${error instanceof Error ? error.message : String(error)}`);
        // Fall through: notify with the final reply.
      }
    }
    await bb.storage.kv.delete(key(threadId));
    await notifyDone(threadId, { ...run, finishedAt: Date.now() }, "finished", { finalReply: text, summary: null });
  }

  async function onFailed(threadId: string, error: string) {
    const parsed = runSchema.safeParse(await bb.storage.kv.get(key(threadId)));
    if (!parsed.success) return;
    const run = parsed.data;
    await bb.storage.kv.delete(key(threadId));
    if (run.phase === "summarizing") {
      // The run itself finished; only the summary failed. Send the final reply.
      await notifyDone(threadId, run, "finished", { finalReply: run.finalReply ?? "", summary: null });
      return;
    }
    await notifyDone(threadId, { ...run, finishedAt: Date.now() }, "failed", { finalReply: "", summary: null, error });
  }

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => onIdle(thread.id, lastAssistantText ?? ""));
  bb.events.on("thread.failed", ({ thread, error }) => onFailed(thread.id, error ?? ""));

  // Runs whose events were missed (reload, restart) are dropped after a while, so
  // nothing waits on them forever (the after-run pause checks these entries).
  bb.background.schedule("run-events-sweep", "*/10 * * * *", async () => {
    for (const entry of await bb.storage.kv.list("run-thread/")) {
      const parsed = runSchema.safeParse(await bb.storage.kv.get(entry));
      if (!parsed.success || Date.now() - parsed.data.startedAt > 12 * 60 * 60_000) await bb.storage.kv.delete(entry);
    }
  });

  return {
    async track(threadId: string, run: Omit<TrackedRun, "phase" | "finalReply" | "finishedAt">) {
      await bb.storage.kv.set(key(threadId), { ...run, phase: "running", finalReply: null, finishedAt: null });
    },
  };
}
export type RunTracker = ReturnType<typeof registerRunEvents>;
