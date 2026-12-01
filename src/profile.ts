// A requirements profile: everything an automation needs on its box.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { BOX_NAME_PATTERN, TIERS } from "./zipbox";
import { channelSchema } from "./notify";

export const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export const targetSchema = z.object({
  projectId: z.string().min(1),
  box: z.string().regex(BOX_NAME_PATTERN),
  /** After each run: keep the box on, pause it, or pause only if the run found it off. */
  afterRun: z.enum(["keep", "pause", "restore"]).optional(),
  /** Minutes to wait after the run finishes before pausing (0 = right away). */
  pauseDelayMinutes: z.number().int().min(0).max(7 * 24 * 60).optional(),
});
export type ProfileTarget = z.infer<typeof targetSchema>;

export const profileSchema = z.object({
  name: z.string().regex(PROFILE_NAME_PATTERN),
  /** What the automation is for; shown under the name in lists. */
  description: z.string().max(500).optional(),
  /** Box to run on; null creates a new box for every run. */
  box: z.string().regex(BOX_NAME_PATTERN).nullable(),
  tier: z.enum(TIERS).optional(),
  /** First target's project (kept for older readers; `targets` is the source of truth). */
  projectId: z.string().min(1),
  /** Every project+box the automation runs against. Older profiles have none: see profileTargets. */
  targets: z.array(targetSchema).max(20).optional(),
  providerId: z.string().min(1),
  model: z.string().min(1).optional(),
  /** skip = dangerously skip permissions (full access); settings = only what the harness settings allow. */
  permissions: z.enum(["skip", "settings"]).optional(),
  tools: z.array(z.object({ name: z.string().min(1).max(64), install: z.string().max(4000).optional() })).default([]),
  /** Env var names the job needs (values live in Zipbox keys, never here). */
  secrets: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
  /** Where to send run notifications (ntfy / webhooks). Secrets are stored separately. */
  notify: z.array(channelSchema).max(10).optional(),
  /** Ask the run's agent for a structured catch-up after the run, for notifications. */
  summary: z.object({ enabled: z.boolean(), prompt: z.string().max(8000).optional() }).optional(),
  /** Default prompt for `bb zipper run --profile`. */
  prompt: z.string().max(20_000).optional(),
  automation: z
    .object({ id: z.string(), projectId: z.string(), cron: z.string(), timezone: z.string() })
    .optional(),
  updatedAt: z.number(),
});
export type Profile = z.infer<typeof profileSchema>;

const key = (name: string) => `profile/${name}`;

/** The targets a profile runs against (older profiles: their single project + box). */
export function profileTargets(profile: Profile): ProfileTarget[] {
  if (profile.targets && profile.targets.length > 0) return profile.targets;
  return profile.box ? [{ projectId: profile.projectId, box: profile.box }] : [];
}

export async function getProfile(bb: BbPluginApi, name: string): Promise<Profile | null> {
  const parsed = profileSchema.safeParse(await bb.storage.kv.get(key(name)));
  return parsed.success ? parsed.data : null;
}

export async function saveProfile(bb: BbPluginApi, profile: Profile): Promise<void> {
  const targets = profileTargets(profile);
  // Keep the legacy single-target fields pointing at the first target.
  const first = targets[0];
  const normalized = first ? { ...profile, targets, projectId: first.projectId, box: first.box } : profile;
  await bb.storage.kv.set(key(profile.name), profileSchema.parse({ ...normalized, updatedAt: Date.now() }));
}

export async function deleteProfile(bb: BbPluginApi, name: string): Promise<void> {
  await bb.storage.kv.delete(key(name));
}

export async function listProfiles(bb: BbPluginApi): Promise<Profile[]> {
  const keys = await bb.storage.kv.list("profile/");
  const profiles: Profile[] = [];
  for (const entry of keys) {
    const parsed = profileSchema.safeParse(await bb.storage.kv.get(entry));
    if (parsed.success) profiles.push(parsed.data);
  }
  return profiles.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Copy a profile under a new name (default <name>-copy, -copy-2, …). The copy
 * has no automation: booking one for it is a separate, explicit step.
 */
export async function duplicateProfile(bb: BbPluginApi, source: Profile, requested?: string): Promise<Profile> {
  let name = requested?.trim() ?? "";
  if (name) {
    if (!PROFILE_NAME_PATTERN.test(name)) throw new Error("Profile names use lowercase letters, digits and hyphens (max 48).");
    if (await getProfile(bb, name)) throw new Error(`A profile named ${name} already exists.`);
  } else {
    const base = `${source.name.slice(0, 40)}-copy`;
    name = base;
    for (let i = 2; await getProfile(bb, name); i++) name = `${base}-${i}`;
  }
  const { automation: _automation, ...rest } = source;
  const copy: Profile = {
    ...rest,
    name,
    ...(source.description ? { description: `${source.description} (copy)`.slice(0, 500) } : {}),
    updatedAt: Date.now(),
  };
  await saveProfile(bb, copy);
  return copy;
}
