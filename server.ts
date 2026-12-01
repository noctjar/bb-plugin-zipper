// Zipper (bb-plugin-zipper) — run BB machines and automations on Zipbox VMs.
//
// - Machine provider "zipbox": create a new box or adopt an existing one,
//   pause/resume it with BB's machine lifecycle, and clean it up on removal.
// - Environment composition "zipbox": "New Zipbox" in the environment picker,
//   which creates a box and clones the project onto it.
// - Idle pausing, detection of boxes paused outside BB, and a dispatch hook
//   that wakes a box before a thread or automation run needs it.
// - `bb zipper …` CLI and a Zipbox page in the sidebar.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerCli } from "./src/cli";
import { registerAfterRun } from "./src/after-run";
import { channelSchema, createNotifier } from "./src/notify";
import { buildPayload, registerRunEvents } from "./src/run-events";
import { createZipboxPlugin } from "./src/core";
import { BOX_NAME_PATTERN, TIERS, boxOsUrl, describeError } from "./src/zipbox";
import { randomUUID } from "node:crypto";
import { runPrepare } from "./src/prepare";
import { PROFILE_NAME_PATTERN, deleteProfile, duplicateProfile, getProfile, listProfiles, profileTargets } from "./src/profile";
import { parseToolSpec } from "./src/tools";

const PREPARE_PROGRESS = "prepare-progress";

const boxRowSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  status: z.string(),
  phase: z.string().nullable(),
  tier: z.string().nullable(),
  cpuPct: z.number().nullable(),
  memPct: z.number().nullable(),
  diskPct: z.number().nullable(),
  domain: z.string().nullable(),
  machine: z
    .object({
      hostId: z.string(),
      name: z.string(),
      phase: z.string(),
      status: z.string(),
      adopted: z.boolean(),
    })
    .nullable(),
});
export type BoxRowDto = z.infer<typeof boxRowSchema>;

const stepSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(["ok", "done", "needed", "warn", "skipped"]),
  detail: z.string(),
  todo: z.string().optional(),
  url: z.string().optional(),
  action: z
    .union([
      z.object({ kind: z.literal("terminal"), hostId: z.string(), command: z.string() }),
      z.object({ kind: z.literal("zipbox-keys"), names: z.array(z.string()) }),
    ])
    .optional(),
});
const reportSchema = z.object({
  ready: z.boolean(),
  box: z.string().nullable(),
  hostId: z.string().nullable(),
  boxId: z.string().nullable(),
  boxUrl: z.string().nullable(),
  steps: z.array(stepSchema),
});
const profileDtoSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  box: z.string().nullable(),
  tier: z.string().optional(),
  projectId: z.string(),
  targets: z
    .array(
      z.object({
        projectId: z.string(),
        box: z.string(),
        afterRun: z.enum(["keep", "pause", "restore"]).optional(),
        pauseDelayMinutes: z.number().optional(),
      }),
    )
    .optional(),
  providerId: z.string(),
  model: z.string().optional(),
  permissions: z.enum(["skip", "settings"]).optional(),
  tools: z.array(z.object({ name: z.string(), install: z.string().optional() })),
  secrets: z.array(z.string()),
  prompt: z.string().optional(),
  notify: z.array(channelSchema).optional(),
  summary: z.object({ enabled: z.boolean(), prompt: z.string().optional() }).optional(),
  automation: z.object({ id: z.string(), projectId: z.string(), cron: z.string(), timezone: z.string() }).optional(),
  updatedAt: z.number(),
});
export type PreflightStepDto = z.infer<typeof stepSchema>;
export type ProfileDto = z.infer<typeof profileDtoSchema>;
const jobSchema = z.object({
  id: z.string(),
  status: z.enum(["running", "done", "failed"]),
  progress: z.array(z.string()),
  /** One per target, in order; empty while running. */
  reports: z.array(reportSchema),
  ready: z.boolean().nullable(),
  note: z.string(),
  error: z.string().nullable(),
});
export type PrepareJobDto = z.infer<typeof jobSchema>;

export const rpcContract = defineRpcContract({
  projects_list: {
    input: z.null(),
    output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), remote: z.string().nullable() })) }),
  },
  profiles_list: {
    input: z.null(),
    output: z.object({ profiles: z.array(profileDtoSchema) }),
  },
  profile_duplicate: {
    input: z.object({ name: z.string().min(1), newName: z.string().optional() }).strict(),
    output: z.object({ profile: profileDtoSchema }),
  },
  bb_variables_list: {
    input: z.null(),
    output: z.object({ names: z.array(z.string()) }),
  },
  notify_test: {
    input: z
      .object({
        profile: z.string().regex(PROFILE_NAME_PATTERN),
        channel: channelSchema,
        /** A secret typed in the form but not saved yet; else the stored one is used. */
        secret: z.string().max(500).optional(),
      })
      .strict(),
    output: z.object({ ok: z.boolean(), message: z.string() }),
  },
  profile_delete: {
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ deleted: z.boolean() }),
  },
  prepare_start: {
    input: z
      .object({
        name: z.string().regex(PROFILE_NAME_PATTERN),
        description: z.string().max(500).optional(),
        targets: z
          .array(
            z
              .object({
                projectId: z.string().min(1),
                box: z.string().trim().regex(BOX_NAME_PATTERN),
                afterRun: z.enum(["keep", "pause", "restore"]).optional(),
                pauseDelayMinutes: z.number().int().min(0).max(7 * 24 * 60).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(20),
        createBox: z.boolean(),
        tier: z.enum(TIERS).optional(),
        providerId: z.string().min(1),
        model: z.string().optional(),
        permissions: z.enum(["skip", "settings"]).optional(),
        tools: z.array(z.string().min(1).max(4000)).max(50),
        secrets: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(50),
        prompt: z.string().max(20_000).optional(),
        notify: z.array(channelSchema).max(10).optional(),
        summary: z.object({ enabled: z.boolean(), prompt: z.string().max(8000).optional() }).strict().optional(),
        notifySecrets: z.record(z.string(), z.string().max(500).nullable()).optional(),
        cron: z.string().max(100).optional(),
        timezone: z.string().max(100).optional(),
        checkOnly: z.boolean(),
      })
      .strict(),
    output: z.object({ jobId: z.string() }),
  },
  models_list: {
    input: z.object({ providerId: z.string().min(1), box: z.string().optional() }).strict(),
    output: z.object({
      models: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean() })),
      note: z.string().nullable(),
    }),
  },
  prepare_job: {
    input: z.object({ jobId: z.string() }).strict(),
    output: jobSchema,
  },
  status: {
    input: z.null(),
    output: z.object({
      configured: z.boolean(),
      defaultTier: z.string(),
      error: z.string().nullable(),
    }),
  },
  boxes_list: {
    input: z.null(),
    output: z.object({ boxes: z.array(boxRowSchema) }),
  },
  box_action: {
    input: z
      .object({
        target: z.string().min(1).max(128),
        action: z.enum(["pause", "resume", "restart", "wake", "delete"]),
      })
      .strict(),
    output: z.object({ message: z.string() }),
  },
  machine_create: {
    input: z
      .object({
        box: z.string().trim().regex(BOX_NAME_PATTERN).optional(),
        tier: z.enum(TIERS).optional(),
      })
      .strict(),
    output: z.object({ hostId: z.string(), name: z.string(), phase: z.string() }),
  },
});

export default async function plugin(bb: BbPluginApi) {
  const zipbox = createZipboxPlugin(bb);

  const initial = await zipbox.settings();
  if (!initial.apiKey) {
    bb.status.needsConfiguration(
      "Add your Zipbox API key: Settings → Plugins → Zipper, or `bb plugin config zipper set apiKey <zb_…>`.",
    );
  }

  const notifier = createNotifier(bb, async () => {
    const { linkBaseUrl } = await zipbox.settings();
    return linkBaseUrl?.trim() || bb.server.experimental_appUrl || process.env.BB_EXTERNAL_URL || null;
  });
  const runs = registerRunEvents(bb, notifier);
  const afterRun = registerAfterRun(bb, {
    onChange: () => zipbox.changed(),
    outsideWork: (hostId) => zipbox.outsideAgentProcesses(hostId),
    async onPaused({ box, profile: profileName }) {
      const profile = await getProfile(bb, profileName);
      if (profile === null) return;
      const target = profileTargets(profile).find((item) => item.box === box);
      const resolved = await zipbox.resolveTarget(box).catch(() => null);
      await notifier.send(
        profile,
        buildPayload("paused", profile, {
          projectId: target?.projectId ?? profile.projectId,
          projectName: await bb.sdk.projects
            .get({ projectId: target?.projectId ?? profile.projectId })
            .then((project) => project.name)
            .catch(() => null),
          box,
          boxUrl: resolved?.box ? boxOsUrl(resolved.box.id) : null,
          hostId: resolved?.hostId ?? null,
        }, { message: `${box} was paused after the run. It wakes by itself when a thread or the next run needs it.` }),
      );
    },
  });

  const jobs = new Map<string, PrepareJobDto>();
  let statusCache: { key: string; at: number; error: string | null } | null = null;

  bb.rpc.register(rpcContract, {
    async projects_list() {
      const projects = await bb.sdk.projects.list();
      return {
        projects: projects
          .filter((project) => project.kind === "standard")
          .map((project) => ({ id: project.id, name: project.name, remote: project.gitRemoteUrl })),
      };
    },
    async profiles_list() {
      return { profiles: await listProfiles(bb) };
    },
    async profile_duplicate({ name, newName }) {
      const source = await getProfile(bb, name);
      if (source === null) throw new Error(`No profile named ${name}.`);
      const profile = await duplicateProfile(bb, source, newName);
      await notifier.copySecrets(source.name, profile.name, (source.notify ?? []).map((channel) => channel.id));
      zipbox.changed();
      return { profile };
    },
    async bb_variables_list() {
      // Names only: BB never reveals values to plugins.
      const env = await bb.sdk.system.machineEnvironment().catch(() => null);
      return { names: (env?.variables ?? []).map((variable) => variable.name).sort() };
    },
    async notify_test({ profile: profileName, channel, secret }) {
      const saved = await getProfile(bb, profileName);
      const profile = saved ?? { name: profileName, description: undefined, automation: undefined };
      const first = saved ? profileTargets(saved)[0] : undefined;
      const payload = buildPayload(
        "finished",
        profile,
        { projectId: first?.projectId ?? "proj_example", projectName: null, box: first?.box ?? "example-box", boxUrl: null, hostId: null },
        {
          message: "This is a test notification from the Zipbox plugin in BB. Real ones carry the agent's final reply.",
          thread: { id: "thr_example", url: await notifier.threadUrl("thr_example"), title: "Test" },
          startedAt: Date.now() - 42_000,
          finishedAt: Date.now(),
          test: true,
        },
      );
      try {
        if (secret) {
          // Test an unsaved secret without storing it.
          const temp = `__test__${randomUUID().slice(0, 6)}`;
          await notifier.setSecret(temp, channel.id, secret);
          try {
            await notifier.sendOne(temp, channel, payload);
          } finally {
            await notifier.setSecret(temp, channel.id, null);
          }
        } else {
          await notifier.sendOne(profileName, channel, payload);
        }
        return { ok: true, message: "Sent. Check that it arrived." };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
    async profile_delete({ name }) {
      const existing = await getProfile(bb, name);
      if (existing === null) return { deleted: false };
      await deleteProfile(bb, name);
      for (const entry of await bb.storage.kv.list(`notify-secret/${name}/`)) await bb.storage.kv.delete(entry);
      zipbox.changed();
      return { deleted: true };
    },
    async prepare_start(input) {
      const jobId = randomUUID().slice(0, 8);
      const job: PrepareJobDto = { id: jobId, status: "running", progress: [], reports: [], ready: null, note: "", error: null };
      jobs.set(jobId, job);
      const publish = () => bb.realtime.publish(PREPARE_PROGRESS, { jobId });
      void runPrepare(zipbox, {
        name: input.name,
        description: input.description,
        targets: input.targets,
        tier: input.tier,
        providerId: input.providerId,
        model: input.model || undefined,
        permissions: input.permissions,
        tools: input.tools.map(parseToolSpec),
        secrets: input.secrets,
        prompt: input.prompt || undefined,
        cron: input.cron || undefined,
        timezone: input.timezone || undefined,
        checkOnly: input.checkOnly,
        createBox: input.createBox,
        ...(input.notify ? { notify: input.notify } : {}),
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.notifySecrets ? { notifySecrets: input.notifySecrets, setNotifySecret: notifier.setSecret } : {}),
        onProgress: (text) => {
          job.progress.push(text);
          publish();
        },
      })
        .then(({ reports, ready, note }) => {
          job.status = "done";
          job.reports = reports;
          job.ready = ready;
          job.note = note.trim();
        })
        .catch((error: unknown) => {
          job.status = "failed";
          job.error = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          publish();
          zipbox.changed();
          // Keep finished jobs for 30 minutes.
          setTimeout(() => jobs.delete(jobId), 30 * 60_000).unref?.();
        });
      return { jobId };
    },
    async models_list({ providerId, box }) {
      let hostId: string | undefined;
      if (box) hostId = (await zipbox.resolveTarget(box).catch(() => null))?.hostId ?? undefined;
      try {
        const result = await bb.sdk.providers.models(
          hostId ? { providerId, preferCached: true, hostId } : { providerId, preferCached: true },
        );
        return {
          models: result.models.map((model) => ({ id: model.id, label: model.displayName, isDefault: model.isDefault })),
          note: result.modelLoadError
            ? `Could not list models (${result.modelLoadError.code}); type one in.`
            : result.models.length === 0
              ? "This harness does not list its models; type one in, or leave it empty for its default."
              : null,
        };
      } catch (error) {
        return { models: [], note: `Could not list models: ${describeError(error)}` };
      }
    },
    async prepare_job({ jobId }) {
      const job = jobs.get(jobId);
      if (job === undefined) throw new Error("This prepare job is no longer available.");
      return job;
    },
    async status() {
      const current = await zipbox.settings();
      if (statusCache && statusCache.key === current.apiKey && Date.now() - statusCache.at < 5 * 60_000) {
        return { configured: true, defaultTier: current.defaultTier, error: statusCache.error };
      }
      if (!current.apiKey) {
        return { configured: false, defaultTier: current.defaultTier, error: null };
      }
      try {
        await (await zipbox.client()).account.whoami();
        statusCache = { key: current.apiKey, at: Date.now(), error: null };
        return { configured: true, defaultTier: current.defaultTier, error: null };
      } catch (error) {
        statusCache = { key: current.apiKey, at: Date.now(), error: describeError(error) };
        return { configured: true, defaultTier: current.defaultTier, error: describeError(error) };
      }
    },
    async boxes_list() {
      return { boxes: await zipbox.listBoxes() };
    },
    async box_action({ target, action }) {
      try {
        // Wake/resume of a BB machine can take minutes; start it and return.
        if (action === "wake" || action === "resume") {
          const resolved = await zipbox.resolveTarget(target);
          if (resolved.hostId !== null) {
            const hostId = resolved.hostId;
            void zipbox.wake(hostId).catch((error) => {
              bb.log.warn(`Wake of ${target} failed: ${describeError(error)}`);
            });
            return { message: "Waking the box; BB reconnects when it is up." };
          }
        }
        return { message: await zipbox.act(target, action) };
      } catch (error) {
        throw new Error(describeError(error));
      }
    },
    async machine_create({ box, tier }) {
      try {
        return await zipbox.createMachine({
          ...(box ? { box } : {}),
          ...(tier ? { tier } : {}),
          wait: false,
        });
      } catch (error) {
        throw new Error(describeError(error));
      }
    },
  });

  registerCli(zipbox, { afterRun, notifier, runs });
}
