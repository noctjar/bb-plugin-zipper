// `bb zipper …` — the agent- and automation-facing command line.
import { PluginCliError, cliCommand, defineCli } from "@get-bb/plugin-sdk";
import {
  PROJECT_CHECKOUT_PROVIDER_ID,
  PROVIDER_ID,
  type BoxAction,
  type BoxRow,
  type ZipboxPlugin,
} from "./core";
import { BOX_NAME_PATTERN, TIERS, boxExecutor, boxOsUrl, describeError, type Tier } from "./zipbox";
import { formatPreflight, preflight, type PreflightReport } from "./preflight";
import { PROFILE_NAME_PATTERN, deleteProfile, duplicateProfile, listProfiles, profileTargets } from "./profile";
import { requireProfile, runPrepare } from "./prepare";
import { parseToolSpec } from "./tools";
import type { registerAfterRun } from "./after-run";

type AfterRunTracker = ReturnType<typeof registerAfterRun>;
import { EVENT_LABELS, NOTIFY_EVENTS, newChannelId, type NotifyChannel, type NotifyEvent, type Notifier } from "./notify";
import { buildPayload, type RunTracker } from "./run-events";

const json = { type: "boolean", description: "Print machine-readable JSON" } as const;
const tier = {
  type: "enum",
  values: TIERS,
  description: "Box size for a new box (xs, s, m, l, xl, xxl). Ignored for an existing box.",
} as const;

function out(asJson: boolean | undefined, value: unknown, text: string) {
  return { exitCode: 0, stdout: asJson ? JSON.stringify(value, null, 2) : text };
}

function fail(error: unknown, hint?: string): never {
  if (error instanceof PluginCliError) throw error;
  throw new PluginCliError(describeError(error), {
    code: "zipbox_error",
    ...(hint ? { hint } : {}),
  });
}

function formatRow(row: BoxRow): string {
  const usage =
    row.status === "running" && row.cpuPct !== null
      ? `  cpu ${Math.round(row.cpuPct)}% mem ${Math.round(row.memPct ?? 0)}%`
      : "";
  const machine = row.machine
    ? `  BB: ${row.machine.hostId} ${row.machine.phase}/${row.machine.status}${row.machine.adopted ? " (adopted)" : ""}`
    : "  BB: not attached";
  return `${(row.name ?? row.id).padEnd(24)} ${row.status.padEnd(12)} ${(row.tier ?? "-").padEnd(4)}${usage}${machine}\n${"".padEnd(25)}${boxOsUrl(row.id)}`;
}

function checkName(name: string | undefined) {
  if (name !== undefined && !BOX_NAME_PATTERN.test(name)) {
    throw new PluginCliError(`"${name}" is not a valid box name.`, {
      code: "invalid_box_name",
      hint: "Use lowercase letters, digits and hyphens, at most 63 characters.",
    });
  }
}

function actionCommand(action: BoxAction, summary: string, description: string) {
  return cliCommand({
    summary,
    description,
    positionals: [
      {
        name: "target",
        description: "Box name, box id, or BB machine id (host_…)",
        required: true,
      },
    ],
    options: {
      json,
      ...(action === "delete"
        ? { yes: { type: "boolean", description: "Confirm deletion" } as const }
        : {}),
    },
    async run(input, ctx) {
      const options = input.options as { json?: boolean; yes?: boolean };
      if (action === "delete" && options.yes !== true) {
        throw new PluginCliError("Deleting a box needs confirmation.", {
          code: "confirmation_required",
          hint: `Re-run with --yes: bb zipper delete ${input.positionals.target} --yes`,
        });
      }
      try {
        const message = await plugin().act(input.positionals.target, action, ctx.signal);
        return out(options.json, { ok: true, action, target: input.positionals.target, message }, message);
      } catch (error) {
        fail(error, "Run `bb zipper boxes` to list boxes and their BB machines.");
      }
    },
  });
}

function buildNotifyChannels(ntfy: string[], webhooks: string[], format: string | undefined, on: string[]): NotifyChannel[] {
  const events = (on.length ? on : ["finished", "failed", "not_ready"]).map((event) => event.trim()) as NotifyEvent[];
  const bad = events.find((event) => !(NOTIFY_EVENTS as readonly string[]).includes(event));
  if (bad) {
    throw new PluginCliError(`Unknown event "${bad}".`, { code: "invalid_event", hint: `Events: ${NOTIFY_EVENTS.map((e) => `${e} (${EVENT_LABELS[e]})`).join(", ")}` });
  }
  const channels: NotifyChannel[] = [];
  for (const spec of ntfy) {
    let server = "https://ntfy.sh";
    let topic = spec.trim();
    if (/^https?:\/\//.test(topic)) {
      const url = new URL(topic);
      topic = url.pathname.replace(/^\/+|\/+$/g, "");
      server = `${url.protocol}//${url.host}`;
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
      throw new PluginCliError(`"${spec}" is not an ntfy topic (letters, digits, - and _).`, { code: "invalid_topic" });
    }
    channels.push({ id: newChannelId(), kind: "ntfy", server, topic, priority: "default", events, hasToken: false });
  }
  for (const url of webhooks) {
    try {
      new URL(url);
    } catch {
      throw new PluginCliError(`"${url}" is not a URL.`, { code: "invalid_url" });
    }
    channels.push({ id: newChannelId(), kind: "webhook", url, format: (format as "json" | "slack" | "discord") ?? "json", events, hasSecret: false });
  }
  return channels;
}

function formatDelay(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} h` : "", m ? `${m} min` : ""].filter(Boolean).join(" ") || "0 min";
}

type ParsedTarget = { projectId: string; box: string; afterRun?: "keep" | "pause" | "restore"; pauseDelayMinutes?: number };

/** "30", "30m", "2h", "1h30m" → minutes. */
function parseDelay(text: string): number | null {
  const trimmed = text.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const match = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/.exec(trimmed);
  if (!match || (!match[1] && !match[2])) return null;
  return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
}

function parseTarget(spec: string): ParsedTarget {
  const i = spec.indexOf("=");
  const projectId = i > 0 ? spec.slice(0, i).trim() : "";
  const [box = "", after, delay] = (i > 0 ? spec.slice(i + 1).trim() : "").split(":");
  const afterRun = after === undefined ? undefined : after.trim();
  const minutes = delay === undefined ? undefined : parseDelay(delay);
  if (
    !projectId ||
    !BOX_NAME_PATTERN.test(box) ||
    (afterRun !== undefined && !["keep", "pause", "restore"].includes(afterRun)) ||
    minutes === null
  ) {
    throw new PluginCliError(`"${spec}" is not PROJECT_ID=BOX[:keep|pause|restore[:DELAY]].`, {
      code: "invalid_target",
      hint: "Examples: --target proj_abc123=vps-1:pause, --target proj_abc123=vps-2:pause:30m (pause 30 minutes after the run). Projects: `bb project list`, boxes: `bb zipper boxes`.",
    });
  }
  return {
    projectId,
    box,
    ...(afterRun ? { afterRun: afterRun as "keep" | "pause" | "restore" } : {}),
    ...(minutes !== undefined ? { pauseDelayMinutes: minutes } : {}),
  };
}

let current: ZipboxPlugin | null = null;

/** Read a dotenv file on the invoking machine (the caller thread's host, else the server). */
async function readEnvFile(path: string, threadId: string | undefined) {
  const { bb } = plugin();
  let hostId: string | undefined;
  if (threadId) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.environmentId) {
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      hostId = environment.hostId;
    }
  }
  const file = await bb.sdk.files.read({ path, ...(hostId ? { hostId } : {}) });
  const text =
    file.contentEncoding === "base64" ? Buffer.from(file.content, "base64").toString("utf8") : file.content;
  return parseDotenv(text);
}

/** The box behind a target, which must be running. */
async function runningBox(target: string, signal?: AbortSignal) {
  const zipbox = plugin();
  const resolved = await zipbox.resolveTarget(target, signal);
  if (resolved.box === null) throw new Error(`Box ${target} not found.`);
  if (resolved.box.status !== "running") {
    throw new PluginCliError(`Box ${resolved.box.name ?? target} is ${resolved.box.status}.`, {
      code: "box_not_running",
      hint: `Run \`bb zipper wake ${resolved.box.name ?? target}\` first.`,
    });
  }
  const zb = await zipbox.client();
  return zb.sandboxes.get(resolved.box.id, signal ? { signal } : {});
}
function plugin(): ZipboxPlugin {
  if (current === null) throw new Error("Zipbox plugin is not loaded");
  return current;
}

export function registerCli(
  zipbox: ZipboxPlugin,
  services: { afterRun: AfterRunTracker; notifier: Notifier; runs: RunTracker },
) {
  const { afterRun, notifier, runs } = services;
  current = zipbox;
  const { bb } = zipbox;

  bb.cli.register(
    defineCli({
      name: "zipper",
      summary: "Manage Zipbox VMs as BB machines",
      description:
        "Create Zipbox boxes, attach existing ones to BB, pause/resume/restart them, and start threads on them (for automations).",
      commands: {
        boxes: cliCommand({
          summary: "List Zipbox boxes and the BB machine each one backs",
          aliases: ["list", "ls"],
          options: {
            json,
            raw: {
              type: "boolean",
              description: "Show every row Zipbox returns (name, status, phase, isArchived), unfiltered",
            },
          },
          async run(input, ctx) {
            try {
              if (input.options.raw) {
                const zb = await zipbox.client();
                const rows = (await zb.sandboxes.list({ signal: ctx.signal })).map((box) => ({
                  name: box.name ?? null,
                  status: box.status,
                  phase: box.phase ?? null,
                  isArchived: box.isArchived ?? null,
                  tier: box.tier ?? null,
                }));
                return out(true, rows, "");
              }
              const rows = await zipbox.listBoxes(ctx.signal);
              return out(
                input.options.json,
                rows,
                rows.length === 0 ? "No boxes." : rows.map(formatRow).join("\n"),
              );
            } catch (error) {
              fail(error);
            }
          },
        }),
        create: cliCommand({
          summary: "Create a new box and add it to BB as a machine",
          options: {
            name: {
              type: "string",
              description: "Box name (its subdomain). Default: <prefix>-<hash>",
            },
            tier,
            "no-wait": {
              type: "boolean",
              description: "Return as soon as creation starts",
            },
            json,
          },
          async run(input, ctx) {
            checkName(input.options.name);
            try {
              const host = await zipbox.createMachine({
                ...(input.options.name ? { box: input.options.name } : {}),
                ...(input.options.tier ? { tier: input.options.tier as Tier } : {}),
                wait: input.options["no-wait"] !== true,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
              });
              return out(
                input.options.json,
                host,
                `Machine ${host.name} (${host.hostId}) is ${host.phase}.`,
              );
            } catch (error) {
              fail(error, "Check `bb machine show <id>` for creation progress.");
            }
          },
        }),
        adopt: cliCommand({
          summary: "Add an existing Zipbox box to BB as a machine",
          description:
            "Installs the BB daemon on the box (resuming it if paused). BB never deletes an adopted box.",
          positionals: [{ name: "box", description: "Existing box name", required: true }],
          options: {
            "no-wait": { type: "boolean", description: "Return as soon as adoption starts" },
            json,
          },
          async run(input, ctx) {
            checkName(input.positionals.box);
            try {
              const resolved = await zipbox
                .resolveTarget(input.positionals.box, ctx.signal)
                .catch(() => null);
              if (resolved?.hostId) {
                return out(
                  input.options.json,
                  { hostId: resolved.hostId, alreadyAttached: true },
                  `${input.positionals.box} is already BB machine ${resolved.hostId}.`,
                );
              }
              if (resolved?.box == null) {
                throw new PluginCliError(`No box named ${input.positionals.box}.`, {
                  code: "box_not_found",
                  hint: "Use `bb zipper create --name <name>` to make a new one.",
                });
              }
              const host = await zipbox.createMachine({
                box: input.positionals.box,
                wait: input.options["no-wait"] !== true,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
              });
              return out(
                input.options.json,
                host,
                `Adopted ${input.positionals.box} as machine ${host.name} (${host.hostId}), ${host.phase}.`,
              );
            } catch (error) {
              fail(error);
            }
          },
        }),
        pause: actionCommand(
          "pause",
          "Pause a box (stops billing)",
          "For a BB machine, BB drains running work first, then pauses the box.",
        ),
        resume: actionCommand(
          "resume",
          "Resume a paused box",
          "For a BB machine, waits until the BB daemon is connected again.",
        ),
        wake: actionCommand(
          "wake",
          "Make sure a box is running and connected to BB",
          "Resumes a paused box, restarts a stopped daemon, and (when enabled) recreates a deleted box. Safe to run when the box is already up; use it at the start of a script automation.",
        ),
        restart: actionCommand(
          "restart",
          "Hard-restart a box; files survive",
          "For a BB machine, the BB daemon is started again after the reboot.",
        ),
        delete: actionCommand(
          "delete",
          "Delete a box (recoverable for 30 days) and remove its BB machine",
          "Needs --yes.",
        ),
        run: cliCommand({
          summary: "Start a thread on a Zipbox box after making it ready (wake, adopt or create; install; check)",
          description:
            "With --profile, uses a profile saved by `bb zipper prepare` (flags override it). The box is woken or adopted; it is only created with --create-box (box names count toward your Zipbox limit, even after a delete). Automations never create boxes. Before the thread starts, the same preflight as prepare runs: project checkout, harness, tools and secrets. Anything that needs you fails the run at once with the list, instead of starting a thread that cannot work.",
          options: {
            profile: { type: "string", description: "Profile saved with `bb zipper prepare`" },
            project: { type: "string", description: "BB project id" },
            prompt: { type: "string", description: "First message for the thread" },
            box: { type: "string", description: "Box name to run on (default: the profile's box, else a new box)" },
            tier,
            title: { type: "string", description: "Thread title" },
            provider: { type: "string", description: "Agent provider id (pi, claude-code, codex, acp-cursor)" },
            model: { type: "string", description: "Model id" },
            "create-box": {
              type: "boolean",
              description: "Allow creating the box if it does not exist (uses one of your Zipbox box names, even after a delete)",
            },
            permissions: {
              type: "enum",
              values: ["skip", "settings"],
              description: "Permission prompts in unattended runs: skip (dangerously skip permissions, full access; Claude Code needs a one-time acceptance on the box) or settings (only what the agent's settings allow)",
            },
            "pause-delay": {
              type: "string",
              description: "With pause/restore: wait this long after the run finishes before pausing, e.g. 30m, 2h, 1h30m (default 0)",
            },
            "after-run": {
              type: "enum",
              values: ["keep", "pause", "restore"],
              description: "After the threads finish: keep the box on, pause it, or restore (pause only if this run found it off). Overrides the profile's per-target setting",
            },
            json,
          },
          async run(input, ctx) {
            const { options } = input;
            checkName(options.box);
            try {
              const profile = options.profile ? await requireProfile(zipbox, options.profile) : null;
              const prompt = options.prompt ?? profile?.prompt;
              const providerId = options.provider ?? profile?.providerId;
              const model = options.model ?? profile?.model;
              const permissions = (options.permissions as "skip" | "settings" | undefined) ?? profile?.permissions;
              const tierValue = (options.tier as Tier | undefined) ?? profile?.tier;
              if (!prompt) throw new PluginCliError("--prompt is required (or a --profile with one).", { code: "missing_prompt" });

              // Targets: --project/--box run one; otherwise every target of the profile.
              const delayOverride = options["pause-delay"] === undefined ? undefined : parseDelay(options["pause-delay"]);
              if (delayOverride === null) throw new PluginCliError(`"${options["pause-delay"]}" is not a delay like 30m or 2h.`, { code: "invalid_delay" });
              let targets: {
                projectId: string;
                box: string | null;
                afterRun?: "keep" | "pause" | "restore" | undefined;
                pauseDelayMinutes?: number | undefined;
              }[];
              if (options.project || options.box || !profile) {
                const projectId = options.project ?? profile?.projectId;
                if (!projectId) throw new PluginCliError("--project is required (or a --profile with one).", { code: "missing_project" });
                targets = [
                  {
                    projectId,
                    box: options.box ?? (options.project ? null : (profile?.box ?? null)),
                    ...(options["after-run"] ? { afterRun: options["after-run"] as "keep" | "pause" | "restore" } : {}),
                    ...(delayOverride !== undefined ? { pauseDelayMinutes: delayOverride } : {}),
                  },
                ];
              } else {
                targets = profileTargets(profile).map((target) => ({
                  ...target,
                  ...(options["after-run"] ? { afterRun: options["after-run"] as "keep" | "pause" | "restore" } : {}),
                  ...(delayOverride !== undefined ? { pauseDelayMinutes: delayOverride } : {}),
                }));
              }
              if (targets.length === 0) {
                throw new PluginCliError("The profile has no targets.", { code: "missing_target", hint: `Add one: bb zipper prepare --profile ${profile?.name ?? "NAME"} --target PROJECT_ID=BOX` });
              }

              const started: { projectId: string; box: string; threadId: string; hostId: string }[] = [];
              const notReady: { box: string; report: PreflightReport }[] = [];
              const lines: string[] = [];
              for (const target of targets) {
                let box = target.box;
                if (box === null) {
                  if (options["create-box"] !== true) {
                    throw new PluginCliError("No box given, and creating one needs your OK.", {
                      code: "box_required",
                      hint: "Pass --box NAME (an existing box), or --create-box to create a new one (uses one of your Zipbox box names, even after a delete).",
                    });
                  }
                  const host = await zipbox.createMachine({
                    ...(tierValue ? { tier: tierValue } : {}),
                    wait: true,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                  });
                  box = host.hostId;
                }
                // For "restore": was the box off when this run found it?
                const before = await zipbox.resolveTarget(box, ctx.signal).catch(() => null);
                let wasOff = before?.box?.status === "paused" || before?.box?.status === "stopping";
                if (!wasOff && before?.hostId) {
                  const host = await bb.sdk.hosts.get({ hostId: before.hostId }).catch(() => null);
                  wasOff = host !== null && ["suspended", "suspending"].includes(host.lifecycle.phase);
                }
                const report = await preflight(zipbox, {
                  box,
                  tier: tierValue,
                  projectId: target.projectId,
                  providerId,
                  permissions,
                  tools: profile?.tools,
                  secrets: profile?.secrets,
                  fix: true,
                  allowCreate: options["create-box"] === true,
                  requestSecrets: false,
                  signal: ctx.signal,
                });
                lines.push(formatPreflight(report));
                const projectName = await bb.sdk.projects
                  .get({ projectId: target.projectId })
                  .then((project) => project.name)
                  .catch(() => null);
                const targetInfo = { projectId: target.projectId, projectName, box, boxUrl: report.boxUrl, hostId: report.hostId };
                if (!report.ready || report.hostId === null) {
                  if (profile) {
                    const needs = report.steps
                      .filter((step) => step.status === "needed")
                      .map((step) => ({ label: step.label, todo: step.todo ?? step.detail, url: step.url ?? null }));
                    await notifier.send(
                      profile,
                      buildPayload("not_ready", profile, targetInfo, {
                        message: `The run did not start on ${box}: ${needs.length} thing(s) need you first.`,
                        needs,
                      }),
                    );
                  }
                  notReady.push({ box, report });
                  lines.push(`Not started on ${box}: it is not ready.`, "");
                  continue;
                }
                const thread = await bb.sdk.threads.spawn({
                  projectId: target.projectId,
                  prompt,
                  environment: {
                    type: "provider" as const,
                    environmentProviderId: PROJECT_CHECKOUT_PROVIDER_ID,
                    inputs: {},
                    machine: { type: "existing" as const, hostId: report.hostId },
                  },
                  ...(options.title
                    ? { title: options.title }
                    : profile
                      ? { title: `${profile.name}${targets.length > 1 ? ` · ${box}` : ""} (${new Date().toISOString().slice(0, 16).replace("T", " ")})` }
                      : {}),
                  ...(providerId ? { providerId } : {}),
                  ...(model ? { model } : {}),
                  ...(permissions === "skip" ? { permissionMode: "full" as const } : {}),
                  ...(ctx.threadId ? { parentThreadId: ctx.threadId } : {}),
                });
                started.push({ projectId: target.projectId, box, threadId: thread.id, hostId: report.hostId });
                if (profile) {
                  const startedAt = Date.now();
                  const title = typeof thread.title === "string" ? thread.title : null;
                  await runs.track(thread.id, { profile: profile.name, ...targetInfo, threadTitle: title, startedAt });
                  await notifier.send(
                    profile,
                    buildPayload("started", profile, targetInfo, {
                      message: prompt.slice(0, 500),
                      thread: { id: thread.id, url: await notifier.threadUrl(thread.id), title },
                      startedAt,
                    }),
                  );
                }
                const pauseAfter = target.afterRun === "pause" || (target.afterRun === "restore" && wasOff);
                if (pauseAfter) {
                  await afterRun.track({
                    hostId: report.hostId,
                    box,
                    profile: profile?.name ?? "(ad hoc)",
                    threadIds: [thread.id],
                    delayMs: (target.pauseDelayMinutes ?? 0) * 60_000,
                  });
                }
                lines.push(
                  `Started thread ${thread.id} on ${box} (${report.hostId}).${pauseAfter ? ` The box pauses ${target.pauseDelayMinutes ? `${formatDelay(target.pauseDelayMinutes)} after` : "when"} the thread finishes.` : target.afterRun === "restore" ? " The box was already on, so it stays on." : ""}`,
                  "",
                );
              }
              const summary =
                notReady.length === 0
                  ? `All ${targets.length} target(s) started.`
                  : `${started.length} of ${targets.length} target(s) started; not ready: ${notReady.map((item) => item.box).join(", ")}.`;
              const value = { started, notReady: notReady.map((item) => ({ box: item.box, preflight: item.report })) };
              if (notReady.length > 0) {
                // The run fails so the automation records it, after starting every target that was ready.
                throw new PluginCliError(summary, { code: "targets_not_ready", hint: lines.join("\n").trim() });
              }
              return out(options.json, value, `${lines.join("\n").trim()}\n${summary}`);
            } catch (error) {
              fail(error);
            }
          },
        }),
        prepare: cliCommand({
          summary: "Get a box ready for an automation: do what can be done now, list what you must do, optionally book it",
          description:
            "Saves a profile (box, project, harness, tools, secrets, prompt), then runs the preflight: creates/adopts/wakes the box, gives the BB daemon the box's Zipbox environment, clones the project, installs the harness with ZipOS's installer, installs missing tools, and opens a Zipbox key form for missing secrets. With --cron, books a script automation that runs `bb zipper run --profile NAME`: enabled when ready, paused until the list is done otherwise. Re-run prepare with just --profile to re-check; it enables the automation once ready.",
          options: {
            profile: { type: "string", required: true, description: "Profile name (lowercase, digits, hyphens)" },
            description: { type: "string", description: "What the automation is for (shown under its name; max 500 characters)" },
            box: { type: "string", description: "Box to run on (existing or new). Default: <prefix>-<profile>, created now and reused by every run" },
            tier,
            project: { type: "string", description: "BB project id (required for a new profile)" },
            provider: { type: "string", description: "Harness: pi, claude-code, codex, acp-cursor (default pi)" },
            model: { type: "string", description: "Model id for the harness" },
            permissions: {
              type: "enum",
              values: ["skip", "settings"],
              description: "Permission prompts in unattended runs: skip (dangerously skip permissions, full access; Claude Code needs a one-time acceptance on the box) or settings (only what the agent's settings allow)",
            },
            tool: {
              type: "string",
              repeatable: true,
              description: "CLI tool the job needs, e.g. --tool jq. Custom install: --tool 'mytool=curl -fsSL … | sh'",
            },
            secret: {
              type: "string",
              repeatable: true,
              split: ",",
              description: "Env var the job needs, e.g. --secret TAVILY_API_KEY (collected with Zipbox's own key form)",
            },
            "pause-delay": {
              type: "string",
              description: "With pause/restore: wait this long after the run finishes before pausing, e.g. 30m, 2h, 1h30m (default 0)",
            },
            ntfy: {
              type: "string",
              repeatable: true,
              description: "Notify an ntfy topic: TOPIC (on ntfy.sh) or https://your-server/TOPIC. Replaces the profile's notifications",
            },
            "ntfy-token-var": {
              type: "string",
              description: "Use a BB global variable as the ntfy access token, e.g. NTFY_API_KEY (Settings → Machines → Environment). Sent from a BB terminal, where BB fills it in",
            },
            webhook: {
              type: "string",
              repeatable: true,
              description: "Notify a webhook URL (POST). Replaces the profile's notifications",
            },
            "webhook-format": {
              type: "enum",
              values: ["json", "slack", "discord"],
              description: "Body for --webhook: json (documented payload), slack or discord (their incoming-webhook format). Default json",
            },
            "notify-on": {
              type: "string",
              repeatable: true,
              split: ",",
              description: `Events to notify: ${NOTIFY_EVENTS.join(", ")} (default finished,failed,not_ready)`,
            },
            summary: {
              type: "enum",
              values: ["on", "off"],
              description: "on: after each run, ask the same agent for a structured catch-up and send it in the 'finished' notification (one extra short turn)",
            },
            "no-notify": { type: "boolean", description: "Remove all notifications from the profile" },
            "after-run": {
              type: "enum",
              values: ["keep", "pause", "restore"],
              description: "Set every target's after-run behaviour: keep the box on, pause it, or restore its earlier state. Per target: --target PROJECT_ID=BOX:pause",
            },
            target: {
              type: "string",
              repeatable: true,
              description: "Project and box to run against, PROJECT_ID=BOX[:keep|pause|restore[:DELAY]] (after each run; DELAY like 30m or 2h waits before pausing). Repeat for several (e.g. two servers). Replaces the profile's targets",
            },
            prompt: { type: "string", description: "Prompt each run starts with" },
            cron: { type: "string", description: "Book an automation on this 5-field cron schedule" },
            timezone: { type: "string", description: "IANA timezone for --cron (default: the server's)" },
            "create-box": {
              type: "boolean",
              description: "Allow creating the box if it does not exist (uses one of your Zipbox box names, even after a delete)",
            },
            "check-only": { type: "boolean", description: "Check and report without changing anything" },
            json,
          },
          async run(input, ctx) {
            const { options } = input;
            if (!PROFILE_NAME_PATTERN.test(options.profile)) {
              throw new PluginCliError("Profile names use lowercase letters, digits and hyphens (max 48).", { code: "invalid_profile" });
            }
            checkName(options.box);
            try {
              const targets = (options.target ?? []).map(parseTarget);
              const afterRunAll = options["after-run"] as "keep" | "pause" | "restore" | undefined;
              const notify = buildNotifyChannels(options.ntfy ?? [], options.webhook ?? [], options["webhook-format"], options["notify-on"] ?? []).map(
                (channel) =>
                  channel.kind === "ntfy" && options["ntfy-token-var"] ? { ...channel, tokenVariable: options["ntfy-token-var"] } : channel,
              );
              const delayAll = options["pause-delay"] === undefined ? undefined : parseDelay(options["pause-delay"]);
              if (delayAll === null) throw new PluginCliError(`"${options["pause-delay"]}" is not a delay like 30m or 2h.`, { code: "invalid_delay" });
              const { profile, reports, ready, note: automationNote } = await runPrepare(zipbox, {
                ...(targets.length > 0 ? { targets } : {}),
                ...(afterRunAll ? { afterRun: afterRunAll } : {}),
                ...(options["no-notify"] ? { notify: [] } : notify.length ? { notify } : {}),
                ...(options.summary ? { summary: { enabled: options.summary === "on" } } : {}),
                ...(delayAll !== undefined ? { pauseDelayMinutes: delayAll } : {}),
                name: options.profile,
                description: options.description,
                box: options.box,
                tier: options.tier as Tier | undefined,
                projectId: options.project,
                providerId: options.provider,
                model: options.model,
                permissions: options.permissions as "skip" | "settings" | undefined,
                tools: options.tool && options.tool.length > 0 ? options.tool.map(parseToolSpec) : undefined,
                secrets: options.secret && options.secret.length > 0 ? options.secret : undefined,
                prompt: options.prompt,
                cron: options.cron,
                timezone: options.timezone,
                checkOnly: options["check-only"] === true,
                createBox: options["create-box"] === true,
                threadId: ctx.threadId,
                signal: ctx.signal,
              });
              return {
                exitCode: ready ? 0 : 2,
                stdout: options.json
                  ? JSON.stringify({ profile, reports, ready, automation: profile.automation ?? null }, null, 2)
                  : `${reports.map(formatPreflight).join("\n\n")}${reports.length > 1 ? `\n\n${ready ? "All targets ready." : `${reports.filter((r) => !r.ready).length} of ${reports.length} targets need something from you.`}` : ""}${automationNote}`,
              };
            } catch (error) {
              fail(error);
            }
          },
        }),
        profiles: cliCommand({
          summary: "List saved automation profiles",
          options: { json },
          async run(input) {
            const profiles = await listProfiles(bb);
            const text =
              profiles.length === 0
                ? "No profiles. Create one with `bb zipper prepare --profile NAME …`."
                : profiles
                    .map((p) => `${p.name.padEnd(20)} ${p.description ? `${p.description}\n${"".padEnd(21)}` : ""}targets=${profileTargets(p).map((t) => `${t.projectId}@${t.box}${t.afterRun && t.afterRun !== "keep" ? `:${t.afterRun}${t.pauseDelayMinutes ? `+${formatDelay(t.pauseDelayMinutes)}` : ""}` : ""}`).join(",")} harness=${p.providerId}${p.tools.length ? ` tools=${p.tools.map((t) => t.name).join(",")}` : ""}${p.secrets.length ? ` secrets=${p.secrets.join(",")}` : ""}${p.automation ? ` automation=${p.automation.id} (${p.automation.cron})` : ""}`)
                    .join("\n");
            return out(input.options.json, profiles, text);
          },
        }),
        "profile duplicate": cliCommand({
          summary: "Copy a profile under a new name (its automation is not copied)",
          positionals: [
            { name: "name", description: "Profile to copy", required: true },
            { name: "new-name", description: "Name for the copy (default <name>-copy)" },
          ],
          options: { json },
          async run(input) {
            try {
              const source = await requireProfile(zipbox, input.positionals.name);
              const copy = await duplicateProfile(bb, source, input.positionals["new-name"]);
              await notifier.copySecrets(source.name, copy.name, (source.notify ?? []).map((channel) => channel.id));
              return out(
                input.options.json,
                copy,
                `Created profile ${copy.name}. It has no automation yet: run \`bb zipper prepare --profile ${copy.name} --cron "…"\` to book one.`,
              );
            } catch (error) {
              fail(error);
            }
          },
        }),
        "notify test": cliCommand({
          summary: "Send a test notification to every channel of a profile",
          positionals: [{ name: "profile", description: "Profile name", required: true }],
          options: { json },
          async run(input) {
            const profile = await requireProfile(zipbox, input.positionals.profile);
            const channels = profile.notify ?? [];
            if (channels.length === 0) {
              throw new PluginCliError("This profile has no notifications.", {
                code: "no_channels",
                hint: `Add one: bb zipper prepare --profile ${profile.name} --ntfy my-topic`,
              });
            }
            const first = profileTargets(profile)[0];
            const results: { channel: string; ok: boolean; message: string }[] = [];
            for (const channel of channels) {
              const payload = buildPayload(
                "finished",
                profile,
                { projectId: first?.projectId ?? profile.projectId, projectName: null, box: first?.box ?? "example-box", boxUrl: null, hostId: null },
                {
                  message: "This is a test notification from the Zipbox plugin in BB.",
                  thread: { id: "thr_example", url: await notifier.threadUrl("thr_example"), title: "Test" },
                  startedAt: Date.now() - 42_000,
                  finishedAt: Date.now(),
                  test: true,
                },
              );
              const name = channel.kind === "ntfy" ? `ntfy ${channel.topic}` : `webhook ${new URL(channel.url).host} (${channel.format})`;
              try {
                await notifier.sendOne(profile.name, channel, payload);
                results.push({ channel: name, ok: true, message: "sent" });
              } catch (error) {
                results.push({ channel: name, ok: false, message: error instanceof Error ? error.message : String(error) });
              }
            }
            return {
              exitCode: results.every((r) => r.ok) ? 0 : 1,
              stdout: input.options.json ? JSON.stringify(results, null, 2) : results.map((r) => `${r.ok ? "ok  " : "FAIL"} ${r.channel}: ${r.message}`).join("\n"),
            };
          },
        }),
        "profile delete": cliCommand({
          summary: "Delete a saved profile (its automation is left alone)",
          positionals: [{ name: "name", description: "Profile name", required: true }],
          options: { json },
          async run(input) {
            await requireProfile(zipbox, input.positionals.name);
            await deleteProfile(bb, input.positionals.name);
            for (const entry of await bb.storage.kv.list(`notify-secret/${input.positionals.name}/`)) await bb.storage.kv.delete(entry);
            return out(input.options.json, { deleted: input.positionals.name }, `Deleted profile ${input.positionals.name}.`);
          },
        }),
        setup: cliCommand({
          summary: "Save the Zipbox API key and Tailscale auth key from a dotenv file",
          description:
            "Reads ZIPBOX_API_KEY and TAILSCALE_AUTH_KEY from the file on the invoking machine and stores them as secret plugin settings. Values are never printed. Delete the file afterwards.",
          options: {
            "env-file": {
              type: "string",
              required: true,
              description: "Absolute path of a dotenv file on this machine",
            },
            json,
          },
          async run(input, ctx) {
            const path = input.options["env-file"];
            if (!path.startsWith("/")) {
              throw new PluginCliError("--env-file must be an absolute path.", {
                code: "invalid_path",
              });
            }
            try {
              const values = await readEnvFile(path, ctx.threadId);
              const saved = await zipbox.saveSecrets({
                apiKey: values.ZIPBOX_API_KEY,
                tailscaleAuthKey: values.TAILSCALE_AUTH_KEY,
              });
              if (saved.length === 0) {
                throw new PluginCliError("No ZIPBOX_API_KEY or TAILSCALE_AUTH_KEY in that file.", {
                  code: "nothing_to_save",
                });
              }
              return out(input.options.json, { saved }, `Saved: ${saved.join(", ")}`);
            } catch (error) {
              fail(error);
            }
          },
        }),
        exec: cliCommand({
          summary: "Run a command on a running box",
          description:
            "Everything after -- is the command (argv, no shell; use bash -lc for shell syntax). Output is capped at 64 KiB per stream. The box must be running: run `bb zipper wake` first.",
          positionals: [
            { name: "target", description: "Box name, box id, or BB machine id", required: true },
          ],
          passthrough: true,
          options: {
            timeout: {
              type: "duration",
              defaultUnit: "s",
              description: "Kill the command after this long (default 120s, max 30m)",
            },
            json,
          },
          async run(input, ctx) {
            if (input.passthrough.length === 0) {
              throw new PluginCliError("Give the command after --.", {
                code: "missing_command",
                hint: `bb zipper exec ${input.positionals.target} -- bash -lc 'uname -a'`,
              });
            }
            try {
              const box = await runningBox(input.positionals.target, ctx.signal);
              const timeoutMs = Math.min(input.options.timeout ?? 120_000, 30 * 60_000);
              const result = await box.exec(input.passthrough, {
                timeoutMs,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
              });
              const cap = (text: string) =>
                text.length > 65_536 ? `${text.slice(0, 65_536)}\n[truncated]` : text;
              const stdout = cap(result.stdout);
              const stderr = cap(result.stderr);
              const exitCode = result.exitCode ?? 1;
              if (input.options.json) {
                return { exitCode, stdout: JSON.stringify({ exitCode, stdout, stderr }, null, 2) };
              }
              return { exitCode, stdout, stderr };
            } catch (error) {
              fail(error);
            }
          },
        }),
        doctor: cliCommand({
          summary: "Check a box for a workflow and fix what needs nothing from you (no profile saved)",
          description:
            "Same preflight as `prepare`, without saving a profile or booking anything. --check-only changes nothing.",
          positionals: [
            { name: "target", description: "Box name, box id, or BB machine id", required: true },
          ],
          options: {
            project: { type: "string", description: "BB project id to check out" },
            provider: { type: "string", description: "Harness to check (pi, claude-code, codex, acp-cursor)" },
            permissions: {
              type: "enum",
              values: ["skip", "settings"],
              description: "Permission prompts in unattended runs: skip (dangerously skip permissions, full access; Claude Code needs a one-time acceptance on the box) or settings (only what the agent's settings allow)",
            },
            tool: { type: "string", repeatable: true, description: "CLI tool to check/install (name or name=install command)" },
            secret: { type: "string", repeatable: true, split: ",", description: "Env var to check" },
            "check-only": { type: "boolean", description: "Report without fixing anything" },
            json,
          },
          async run(input, ctx) {
            try {
              const report = await preflight(zipbox, {
                box: input.positionals.target,
                projectId: input.options.project,
                providerId: input.options.provider,
                permissions: input.options.permissions as "skip" | "settings" | undefined,
                tools: (input.options.tool ?? []).map(parseToolSpec),
                secrets: input.options.secret ?? [],
                fix: input.options["check-only"] !== true,
                requestSecrets: false,
                signal: ctx.signal,
              });
              return {
                exitCode: report.ready ? 0 : 2,
                stdout: input.options.json ? JSON.stringify(report, null, 2) : formatPreflight(report),
              };
            } catch (error) {
              fail(error);
            }
          },
        }),
        "github-login": cliCommand({
          summary: "Sign a box into GitHub with a token from a dotenv file",
          description:
            "Reads GITHUB_TOKEN from the file and pipes it to the box over stdin (never in argv or output). Uses `gh auth login` + `gh auth setup-git` when gh exists, otherwise git's credential store (~/.git-credentials, mode 600). Delete the file afterwards.",
          positionals: [
            { name: "target", description: "Box name, box id, or BB machine id", required: true },
          ],
          options: {
            "env-file": {
              type: "string",
              required: true,
              description: "Absolute path of a dotenv file holding GITHUB_TOKEN",
            },
            json,
          },
          async run(input, ctx) {
            const path = input.options["env-file"];
            if (!path.startsWith("/")) {
              throw new PluginCliError("--env-file must be an absolute path.", { code: "invalid_path" });
            }
            try {
              const values = await readEnvFile(path, ctx.threadId);
              const token = values.GITHUB_TOKEN ?? values.GH_TOKEN;
              if (!token) {
                throw new PluginCliError("No GITHUB_TOKEN in that file.", { code: "nothing_to_save" });
              }
              const box = await runningBox(input.positionals.target, ctx.signal);
              const script = [
                "set -eu",
                'TOKEN="$(cat)"',
                "git config --global credential.https://github.com.helper store",
                "umask 077",
                'printf "https://x-access-token:%s@github.com\\n" "$TOKEN" > "$HOME/.git-credentials"',
                'echo "Stored git credentials for github.com"',
                "if command -v gh >/dev/null 2>&1; then",
                '  printf "%s" "$TOKEN" | env -u GH_TOKEN -u GITHUB_TOKEN gh auth login --with-token --hostname github.com',
                '  echo "gh signed in as $(env -u GH_TOKEN -u GITHUB_TOKEN gh api user --jq .login)"',
                "fi",
              ].join("\n");
              let output = "";
              const controller = new AbortController();
              ctx.signal?.addEventListener("abort", () => controller.abort(), { once: true });
              const { exitCode } = await boxExecutor(box).exec({
                command: ["bash", "-c", script],
                stdin: token,
                timeoutMs: 60_000,
                signal: controller.signal,
                onOutput: (chunk) => {
                  output += chunk;
                },
              });
              const clean = output.split(token).join("[redacted]").trim();
              if (exitCode !== 0) {
                throw new PluginCliError(`GitHub sign-in failed on the box (exit ${exitCode}).`, {
                  code: "github_login_failed",
                  hint: clean.slice(-2_000),
                });
              }
              return out(input.options.json, { ok: true, message: clean }, clean);
            } catch (error) {
              fail(error);
            }
          },
        }),
        account: cliCommand({
          summary: "Check the Zipbox connection and credit balance",
          options: { json },
          async run(input, ctx) {
            try {
              const zb = await zipbox.client();
              const [who, balance] = await Promise.all([
                zb.account.whoami({ signal: ctx.signal }),
                zb.account.balance({ signal: ctx.signal }),
              ]);
              const safe = { username: who.username ?? null, userId: who.userId ?? null, balance };
              return out(
                input.options.json,
                safe,
                `Connected as ${String(who.username ?? who.userId ?? "unknown")}.\nBalance: ${JSON.stringify(balance)}`,
              );
            } catch (error) {
              fail(error, "Set the key with `bb plugin config zipper set apiKey <zb_…>`.");
            }
          },
        }),
      },
    }),
  );
}

/** Minimal dotenv parsing: KEY=value, optional quotes, # comments. */
function parseDotenv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[2]!.trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value !== "") values[match[1]!] = value;
  }
  return values;
}
