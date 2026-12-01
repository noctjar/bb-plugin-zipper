// prepare: save a requirements profile, run the preflight, book the automation.
import { PluginCliError } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ZipboxPlugin } from "./core";
import { preflight, type PreflightReport } from "./preflight";
import { getProfile, profileTargets, saveProfile, type Profile, type ProfileTarget } from "./profile";
import type { ToolRequirement } from "./tools";
import type { NotifyChannel } from "./notify";
import type { Tier } from "./zipbox";

export interface PrepareArgs {
  name: string;
  box?: string | undefined;
  tier?: Tier | undefined;
  projectId?: string | undefined;
  providerId?: string | undefined;
  model?: string | undefined;
  description?: string | undefined;
  permissions?: "skip" | "settings" | undefined;
  tools?: ToolRequirement[] | undefined;
  secrets?: string[] | undefined;
  prompt?: string | undefined;
  cron?: string | undefined;
  timezone?: string | undefined;
  /** Stores a channel secret (the notifier's setSecret). */
  setNotifySecret?: ((profile: string, channelId: string, value: string | null) => Promise<void>) | undefined;
  /** AI catch-up summary for notifications (replaces the profile's when given). */
  summary?: { enabled: boolean; prompt?: string | undefined } | undefined;
  /** Notification channels (replace the profile's when given). */
  notify?: NotifyChannel[] | undefined;
  /** Channel id → token/secret to store (null clears; absent keeps). */
  notifySecrets?: Record<string, string | null> | undefined;
  /** Set "after each run" on every target. */
  afterRun?: "keep" | "pause" | "restore" | undefined;
  /** Set the pause delay (minutes) on every target. */
  pauseDelayMinutes?: number | undefined;
  /** Every project+box to run against; overrides projectId/box. */
  targets?: ProfileTarget[] | undefined;
  checkOnly: boolean;
  /** The user agreed to create the box if it does not exist. */
  createBox?: boolean | undefined;
  threadId?: string | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((text: string) => void) | undefined;
}

export interface PrepareResult {
  profile: Profile;
  /** One preflight per target, in target order. */
  reports: PreflightReport[];
  ready: boolean;
  note: string;
}

function dedupeTargets(targets: ProfileTarget[]): ProfileTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const k = `${target.projectId}@${target.box}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export async function runPrepare(zipbox: ZipboxPlugin, args: PrepareArgs): Promise<PrepareResult> {
  const existing = await getProfile(zipbox.bb, args.name);
  const existingTargets = existing ? profileTargets(existing) : [];
  let targets: ProfileTarget[];
  if (args.targets && args.targets.length > 0) {
    targets = args.targets;
  } else if (args.projectId || args.box) {
    // Single-target shorthand (--project/--box): replaces the first target.
    const projectId = args.projectId ?? existingTargets[0]?.projectId;
    if (!projectId) {
      throw new PluginCliError("--project is required for a new profile.", { code: "missing_project", hint: "List projects with `bb project list`." });
    }
    const box = args.box ?? existingTargets[0]?.box ?? (await profileBoxName(zipbox, args.name));
    const kept = existingTargets[0];
    targets = [
      {
        projectId,
        box,
        ...(kept?.afterRun ? { afterRun: kept.afterRun } : {}),
        ...(kept?.pauseDelayMinutes !== undefined ? { pauseDelayMinutes: kept.pauseDelayMinutes } : {}),
      },
      ...existingTargets.slice(1),
    ];
  } else if (existingTargets.length > 0) {
    targets = existingTargets;
  } else {
    throw new PluginCliError("A new profile needs at least one target: --project (and --box), or --target PROJECT_ID=BOX.", {
      code: "missing_target",
      hint: "List projects with `bb project list` and boxes with `bb zipper boxes`.",
    });
  }
  targets = dedupeTargets(targets);
  if (args.afterRun) targets = targets.map((target) => ({ ...target, afterRun: args.afterRun }));
  if (args.pauseDelayMinutes !== undefined) targets = targets.map((target) => ({ ...target, pauseDelayMinutes: args.pauseDelayMinutes }));
  const tools = args.tools ?? existing?.tools ?? [];
  const secrets = args.secrets ? args.secrets.map((name) => name.trim()).filter(Boolean) : (existing?.secrets ?? []);
  const tierValue = args.tier ?? existing?.tier;
  const promptValue = args.prompt ?? existing?.prompt;
  const modelValue = args.model ?? existing?.model;
  const permissionsValue = args.permissions ?? existing?.permissions;
  const descriptionValue = (args.description ?? existing?.description ?? "").trim();
  const notifyValue = args.notify ?? existing?.notify ?? [];
  const summaryValue = args.summary ?? existing?.summary;
  const profile: Profile = {
    name: args.name,
    ...(descriptionValue ? { description: descriptionValue } : {}),
    box: targets[0]!.box,
    ...(tierValue ? { tier: tierValue } : {}),
    projectId: targets[0]!.projectId,
    targets,
    providerId: args.providerId ?? existing?.providerId ?? "pi",
    ...(modelValue ? { model: modelValue } : {}),
    ...(permissionsValue ? { permissions: permissionsValue } : {}),
    tools,
    secrets,
    ...(promptValue ? { prompt: promptValue } : {}),
    ...(notifyValue.length ? { notify: notifyValue } : {}),
    ...(summaryValue
      ? { summary: { enabled: summaryValue.enabled, ...(summaryValue.prompt?.trim() ? { prompt: summaryValue.prompt.trim() } : {}) } }
      : {}),
    ...(existing?.automation ? { automation: existing.automation } : {}),
    updatedAt: Date.now(),
  };
  if (!args.checkOnly) {
    // Secrets first, so hasToken/hasSecret flags match what is stored.
    if (args.notifySecrets && args.setNotifySecret) {
      for (const [channelId, value] of Object.entries(args.notifySecrets)) await args.setNotifySecret(args.name, channelId, value);
    }
    await saveProfile(zipbox.bb, profile);
  }

  // Every target gets the full preflight: its project, and the harness, tools,
  // keys and permissions on its box.
  const reports: PreflightReport[] = [];
  for (const [index, target] of targets.entries()) {
    if (targets.length > 1) args.onProgress?.(`— Target ${index + 1}/${targets.length}: ${target.box}`);
    reports.push(
      await preflight(zipbox, {
        box: target.box,
        tier: profile.tier,
        projectId: target.projectId,
        providerId: profile.providerId,
        permissions: profile.permissions,
        tools: profile.tools,
        secrets: profile.secrets,
        fix: !args.checkOnly,
        allowCreate: args.createBox === true,
        requestSecrets: !args.checkOnly,
        signal: args.signal,
        onProgress: args.onProgress,
      }),
    );
  }
  const report = { ready: reports.every((item) => item.ready) };

  let automationNote = "";
  if (!args.checkOnly) {
    if (args.cron === "" && profile.automation) {
      // Schedule removed: pause (not delete) so a new schedule updates the same automation.
      await setAutomationEnabled(zipbox, profile.automation.projectId, profile.automation.id, false);
      automationNote = `\nSchedule removed: automation ${profile.automation.id} is paused.`;
    } else if (args.cron) {
      if (!profile.prompt) {
        throw new PluginCliError("--cron needs a prompt for each run: add --prompt.", { code: "missing_prompt" });
      }
      const timezone = args.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      const automation = await bookAutomation(zipbox, profile, args.cron, timezone, report.ready, args.threadId);
      profile.automation = { id: automation.id, projectId: profile.projectId, cron: args.cron, timezone };
      await saveProfile(zipbox.bb, profile);
      automationNote = report.ready
        ? `\nBooked automation ${automation.id} (${args.cron}, ${timezone}). It is enabled.`
        : `\nBooked automation ${automation.id} (${args.cron}, ${timezone}), PAUSED until every target's list above is done. Re-run \`bb zipper prepare --profile ${profile.name}\` to enable it.`;
    } else if (profile.automation && report.ready) {
      await setAutomationEnabled(zipbox, profile.automation.projectId, profile.automation.id, true);
      automationNote = `\nAutomation ${profile.automation.id} is enabled.`;
    }
  }
  return { profile, reports, ready: report.ready, note: automationNote };
}

export async function requireProfile(zipbox: ZipboxPlugin, name: string): Promise<Profile> {
  const profile = await getProfile(zipbox.bb, name);
  if (profile === null) {
    throw new PluginCliError(`No profile named ${name}.`, {
      code: "profile_not_found",
      hint: "List them with `bb zipper profiles`, or create one with `bb zipper prepare --profile NAME …`.",
    });
  }
  return profile;
}

const automationSchema = z.object({ id: z.string(), enabled: z.boolean() }).passthrough();

/** Book (or update) the script automation that runs a profile. */
async function bookAutomation(
  zipbox: ZipboxPlugin,
  profile: Profile,
  cron: string,
  timezone: string,
  ready: boolean,
  threadId: string | undefined,
) {
  const { bb } = zipbox;
  const script = `exec "\${BB_CLI:-bb}" zipper run --profile ${profile.name}\n`;
  const execution = {
    mode: "script",
    script,
    interpreter: "bash",
    timeoutMs: 15 * 60_000,
    workingDirectory: { type: "automation-storage" },
  };
  const trigger = { triggerType: "schedule", cron, timezone };
  if (profile.automation) {
    const updated = await bb.sdk.plugins.callRpc({
      pluginId: "automations",
      method: "automations_update",
      input: { projectId: profile.automation.projectId, automationId: profile.automation.id, trigger, execution },
      outputSchema: automationSchema,
    });
    await setAutomationEnabled(zipbox, profile.automation.projectId, updated.id, ready);
    return updated;
  }
  return bb.sdk.plugins.callRpc({
    pluginId: "automations",
    method: "automations_create",
    input: {
      projectId: profile.projectId,
      name: `Zipper: ${profile.name}`,
      enabled: ready,
      trigger,
      execution,
      origin: threadId ? "agent" : "human",
      ...(threadId ? { createdByThreadId: threadId } : {}),
    },
    outputSchema: automationSchema,
  });
}

export async function setAutomationEnabled(zipbox: ZipboxPlugin, projectId: string, automationId: string, enabled: boolean) {
  await zipbox.bb.sdk.plugins.callRpc({
    pluginId: "automations",
    method: enabled ? "automations_resume" : "automations_pause",
    input: { projectId, automationId },
    outputSchema: automationSchema,
  });
}


/** Default box for a profile: <prefix>-<profile>, within the 63-character subdomain limit. */
async function profileBoxName(zipbox: ZipboxPlugin, profileName: string) {
  const { namePrefix } = await zipbox.settings();
  const prefix =
    namePrefix
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 14) || "bb";
  return `${prefix}-${profileName}`.slice(0, 63).replace(/-+$/, "");
}
