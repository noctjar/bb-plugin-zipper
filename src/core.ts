// Shared plugin state: settings, the Zipbox machine provider, the mapping
// between Zipbox boxes and BB machines, and box operations used by the CLI,
// RPC, idle sweep and dispatch hook.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, PluginSettingDescriptor } from "@get-bb/plugin-sdk";
import type { PluginMachineProviderProgress } from "@get-bb/plugin-sdk/machine-provider";
import type { Sandbox, SandboxInfo, Zipbox } from "@zipbox/sdk";
import { z } from "zod";
import {
  BOX_NAME_PATTERN,
  TIERS,
  boxExecutor,
  createClient,
  defaultBoxName,
  describeError,
  ensureRunning,
  findBoxByName,
  getBoxOrNull,
  isZipboxError,
  joinTailnet,
  sleep,
  type Tier,
} from "./zipbox";
import { linkZipboxGitCredentials } from "./readiness";
import { ensureDaemonEnv } from "./boxenv";

export const PROVIDER_ID = "zipbox";
/** Core's environment provider that clones the project onto a machine. */
export const PROJECT_CHECKOUT_PROVIDER_ID = "project-checkout";
export const BOXES_CHANGED = "boxes-changed";

const ON_REMOVE = ["delete", "pause", "keep"] as const;

export const settingsDescriptors = {
  apiKey: {
    type: "string",
    label: "Zipbox API key",
    description: "Account key (zb_…) from zipbox.ai → Settings → API keys.",
    secret: true,
  },
  apiUrl: {
    type: "string",
    label: "API URL",
    description: "Leave empty for the default Zipbox control plane.",
    default: "",
  },
  defaultTier: {
    type: "select",
    label: "Default tier for new boxes",
    options: [...TIERS],
    default: "s",
  },
  namePrefix: {
    type: "string",
    label: "Name prefix for new boxes",
    description: "Boxes created without a name are called <prefix>-<hash>.",
    default: "bb",
  },
  idlePauseMinutes: {
    type: "number",
    label: "Pause idle boxes after (minutes)",
    description:
      "BB pauses a Zipbox machine after this long with no thread or terminal activity. 0 turns idle pausing off.",
    default: 30,
  },
  onRemove: {
    type: "select",
    label: "When a BB machine is removed",
    description:
      "What happens to a box BB created. Boxes you adopted are never deleted.",
    options: [...ON_REMOVE],
    experimental_optionLabels: {
      delete: "Delete the box (recoverable for 30 days)",
      pause: "Pause the box",
      keep: "Leave the box running",
    },
    default: "delete",
  },
  recreateMissing: {
    type: "boolean",
    label: "Recreate a box that was deleted outside BB",
    description:
      "When BB wakes a machine whose box no longer exists, create a fresh box in its place. Off by default: a new box uses one of your Zipbox box names, which stay used even after a delete.",
    default: false,
  },
  linkBaseUrl: {
    type: "string",
    label: "Link base URL for notifications (optional)",
    description:
      "Where your BB opens, e.g. https://bb.example.ts.net. Used for 'Open thread' links in notifications. Empty: BB's configured app URL, then BB_EXTERNAL_URL.",
    default: "",
  },
  tailscaleAuthKey: {
    type: "string",
    label: "Tailscale auth key (optional)",
    description:
      "Join new boxes to your tailnet before installing the BB daemon. Use this when your BB server is only reachable on Tailscale.",
    secret: true,
  },
} satisfies Record<string, PluginSettingDescriptor>;

export const machineInputsSchema = z.preprocess(
  (value) => value ?? {},
  z
    .object({
      box: z
        .string()
        .trim()
        .regex(BOX_NAME_PATTERN, "Use lowercase letters, digits and hyphens (max 63).")
        .optional(),
      tier: z.enum(TIERS).optional(),
    })
    .strict(),
);
export type MachineInputs = z.infer<typeof machineInputsSchema>;

export const resourceSchema = z.object({
  boxId: z.string().min(1),
  boxName: z.string().min(1),
  /** The box existed before BB attached it; BB never deletes it. */
  adopted: z.boolean(),
  /** Key BB enrolled the daemon with; reused for every re-bootstrap. */
  bootstrapKey: z.string().min(1),
});
export type BoxResource = z.infer<typeof resourceSchema>;

const allocationSchema = z.object({ name: z.string(), adopted: z.boolean() });

export interface BoxRow {
  id: string;
  name: string | null;
  status: SandboxInfo["status"];
  phase: string | null;
  tier: string | null;
  cpuPct: number | null;
  memPct: number | null;
  diskPct: number | null;
  domain: string | null;
  machine: {
    hostId: string;
    name: string;
    phase: string;
    status: string;
    adopted: boolean;
  } | null;
}

export type BoxAction = "pause" | "resume" | "restart" | "wake" | "delete";

export interface ZipboxPlugin {
  readonly bb: BbPluginApi;
  client(): Promise<Zipbox>;
  settings(): Promise<Settings>;
  listBoxes(signal?: AbortSignal): Promise<BoxRow[]>;
  /** Resolve a host id, box name or box id to a box and (optional) BB machine. */
  resolveTarget(target: string, signal?: AbortSignal): Promise<ResolvedTarget>;
  createMachine(args: {
    box?: string;
    tier?: Tier;
    wait: boolean;
    signal?: AbortSignal;
  }): Promise<{ hostId: string; name: string; phase: string }>;
  act(target: string, action: BoxAction, signal?: AbortSignal): Promise<string>;
  /** Make sure the machine's box is running and its daemon connected. */
  wake(hostId: string, signal?: AbortSignal): Promise<void>;
  bumpActivity(hostId: string): Promise<void>;
  changed(): void;
  /** Agent harness processes on a machine's box that BB did not start. */
  outsideAgentProcesses(hostId: string): Promise<string[]>;
  /** Save secret settings; never logged or echoed. */
  saveSecrets(values: { apiKey?: string; tailscaleAuthKey?: string }): Promise<string[]>;
}

export interface ResolvedTarget {
  box: SandboxInfo | null;
  hostId: string | null;
  resource: BoxResource | null;
}

type Settings = Awaited<ReturnType<ReturnType<typeof defineSettings>["get"]>>;

function defineSettings(bb: BbPluginApi) {
  return bb.settings.define(settingsDescriptors);
}

const activityKey = (hostId: string) => `activity/${hostId}`;

/**
 * Lists agent harness processes (claude, codex, pi, …) whose ancestry does not
 * include the BB daemon or this plugin's own exec, i.e. someone using an agent
 * on the box directly. Prints "name:pid,…".
 */
const OUTSIDE_AGENTS_SCRIPT = `
const fs = require("fs");
const procs = {};
for (const d of fs.readdirSync("/proc")) {
  if (!/^\\d+$/.test(d)) continue;
  try {
    const stat = fs.readFileSync("/proc/" + d + "/stat", "utf8");
    const m = /^\\d+ \\((.*)\\) \\S (\\d+)/.exec(stat);
    const cmd = fs.readFileSync("/proc/" + d + "/cmdline", "utf8").split("\\0").join(" ").trim();
    if (m) procs[d] = { comm: m[1], ppid: m[2], cmd };
  } catch {}
}
const agents = /^(claude|codex|pi|cursor-agent|opencode|amp|gemini|aider|goose|cline|hermes|grok|muse|herdr)$/;
const fromBb = (p) => /bb-app host-daemon|host-daemon\\/dist|zipbox-exec/.test(p.cmd);
const out = [];
for (const [pid, p] of Object.entries(procs)) {
  const parts = p.cmd.split(" ");
  const base = (parts[0] || "").split("/").pop();
  const script = (parts[1] || "").split("/").pop();
  if (!(agents.test(p.comm) || agents.test(base) || (base === "node" && agents.test(script)))) continue;
  let cur = procs[p.ppid], bb = false, guard = 0;
  while (cur && guard++ < 64) { if (fromBb(cur)) { bb = true; break; } cur = procs[cur.ppid]; }
  if (!bb) out.push((agents.test(base) ? base : agents.test(script) ? script : p.comm) + ":" + pid);
}
process.stdout.write(out.join(","));
`;
const allocationKey = (key: string) => `alloc/${key}`;

export function createZipboxPlugin(bb: BbPluginApi): ZipboxPlugin {
  const settingsHandle = defineSettings(bb);
  let cachedClient: { apiKey: string; apiUrl: string; client: Zipbox } | null = null;

  async function settings(): Promise<Settings> {
    return settingsHandle.get();
  }

  async function client(): Promise<Zipbox> {
    const current = await settings();
    const apiKey = current.apiKey ?? "";
    const apiUrl = current.apiUrl ?? "";
    if (
      cachedClient === null ||
      cachedClient.apiKey !== apiKey ||
      cachedClient.apiUrl !== apiUrl
    ) {
      const created = {
        apiKey,
        apiUrl,
        client: createClient({ apiKey, apiUrl: apiUrl || undefined }),
      };
      cachedClient = created;
      return created.client;
    }
    return cachedClient.client;
  }

  function changed() {
    bb.realtime.publish(BOXES_CHANGED, { at: Date.now() });
  }

  /** Every BB machine this provider owns, with its parsed resource. */
  async function ownedMachines() {
    const hosts = (await bb.sdk.hosts.list({ includeCreating: true })).filter(
      (host) => host.machineProviderId === PROVIDER_ID && host.lifecycle.phase !== "destroyed",
    );
    // One resource read per machine, in parallel: this runs on every page load.
    return Promise.all(
      hosts.map(async (host) => {
        const parsed = resourceSchema.safeParse(await bb.experimental_machines.getResource(host.id));
        return { host, resource: parsed.success ? parsed.data : null };
      }),
    );
  }

  async function machineForHost(hostId: string) {
    const host = await bb.sdk.hosts.get({ hostId });
    if (host.machineProviderId !== PROVIDER_ID) {
      throw new Error(`Machine ${hostId} is not a Zipbox machine.`);
    }
    const resource = resourceSchema.parse(
      await bb.experimental_machines.getResource(hostId),
    );
    return { host, resource };
  }

  async function bootstrap(
    box: Sandbox,
    key: string,
    report: PluginMachineProviderProgress,
    signal: AbortSignal,
  ) {
    const current = await settings();
    await joinTailnet(box, current.tailscaleAuthKey, report, signal);
    // Reuse Zipbox's GitHub connection for every process, the daemon included.
    try {
      if (await linkZipboxGitCredentials(box, signal)) {
        report.log("Linked Zipbox's GitHub credentials into ~/.gitconfig\n");
      }
    } catch (error) {
      report.log(`Could not link Zipbox git credentials: ${describeError(error)}\n`);
    }
    // An existing daemon unit (resume) starts with the Zipbox environment.
    await ensureDaemonEnv(box, { restart: false, signal }).catch(() => undefined);
    report.step("Installing and starting the BB daemon");
    const result = await bb.experimental_machines.bootstrap({
      key,
      executor: boxExecutor(box),
      report,
      signal,
    });
    // A freshly installed unit gets the Zipbox environment (git, keys, PATH).
    try {
      const env = await ensureDaemonEnv(box, { restart: true, signal });
      if (env.restarted) report.log("Restarted the BB daemon with the box's Zipbox environment\n");
    } catch (error) {
      report.log(`Could not give the daemon the Zipbox environment: ${describeError(error)}\n`);
    }
    return result;
  }

  // ---------------------------------------------------------------------
  // Machine provider
  // ---------------------------------------------------------------------

  bb.experimental_machines.register({
    id: PROVIDER_ID,
    displayName: "Zipbox",
    description:
      "Run threads on a long-lived Zipbox VM: a new box, or one you already have.",
    icon: "./assets/zipper.svg",
    inputs: machineInputsSchema,
    async availability() {
      const current = await settings();
      if (!current.apiKey) {
        return {
          status: "setup-required",
          message: "Add your Zipbox API key in the Zipbox plugin settings.",
        };
      }
      return { status: "available" };
    },
    async validate({ inputs }) {
      if (inputs.box === undefined) return { action: "accept" };
      const owned = await ownedMachines();
      const taken = owned.find((machine) => machine.resource?.boxName === inputs.box);
      if (taken !== undefined) {
        return {
          action: "refuse",
          message: `Box "${inputs.box}" is already the BB machine "${taken.host.name}". Pick that machine instead.`,
        };
      }
      return { action: "accept" };
    },
    async create({ inputs, key, checkpoint, report, signal }) {
      try {
        const zb = await client();
        const current = await settings();
        let allocation = allocationSchema.safeParse(
          await bb.storage.kv.get(allocationKey(key)),
        ).data;
        if (allocation === undefined) {
          const name = inputs.box ?? defaultBoxName(current.namePrefix, key);
          const existing = await findBoxByName(zb, name, signal);
          allocation = { name, adopted: existing !== null };
          // Persist intent before allocating so reconcileCleanup can find it.
          await bb.storage.kv.set(allocationKey(key), allocation);
        }
        const tier = inputs.tier ?? (current.defaultTier as Tier);
        report.step(
          allocation.adopted
            ? `Starting existing box ${allocation.name}`
            : `Creating box ${allocation.name} (${tier})`,
        );
        // getOrCreate resumes a paused box and waits until it is ready.
        const box = await zb.sandboxes.getOrCreate(allocation.name, { tier, signal });
        const resource: BoxResource = {
          boxId: box.id,
          boxName: allocation.name,
          adopted: allocation.adopted,
          bootstrapKey: key,
        };
        await checkpoint(resource);
        report.log(`Box ${allocation.name} is ready (${box.baseUrl ?? box.id})\n`);
        const { hostId } = await bootstrap(box, key, report, signal);
        await bb.storage.kv.delete(allocationKey(key));
        await bb.storage.kv.set(activityKey(hostId), Date.now());
        changed();
        return { status: "created", name: `${allocation.name} (Zipbox)`, resource };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: describeError(error) };
      }
    },
    async reconcileCleanup({ key, report, signal }) {
      try {
        const allocation = allocationSchema.safeParse(
          await bb.storage.kv.get(allocationKey(key)),
        ).data;
        if (allocation === undefined || allocation.adopted) {
          await bb.storage.kv.delete(allocationKey(key));
          return { status: "removed" };
        }
        const zb = await client();
        const box = await findBoxByName(zb, allocation.name, signal);
        if (box !== null) {
          await disposeOwnedBox(zb, box.id, report, signal);
        }
        await bb.storage.kv.delete(allocationKey(key));
        changed();
        return { status: "removed" };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: describeError(error) };
      }
    },
    async suspend({ resource, report, signal }) {
      const owned = resourceSchema.parse(resource);
      const zb = await client();
      const box = await getBoxOrNull(zb, owned.boxId, signal);
      if (box === null) {
        report.log(`Box ${owned.boxName} no longer exists; nothing to pause.\n`);
        return { resource: owned };
      }
      if (box.status !== "paused") {
        report.step(`Pausing box ${owned.boxName}`);
        await zb.sandboxes.pause(owned.boxId, { signal });
      }
      changed();
      return { resource: owned };
    },
    async resume({ resource, checkpoint, report, signal, hostId }) {
      let owned = resourceSchema.parse(resource);
      const zb = await client();
      let box = await getBoxOrNull(zb, owned.boxId, signal);
      if (box === null) {
        const current = await settings();
        if (!current.recreateMissing) {
          throw new Error(
            `Box ${owned.boxName} no longer exists on Zipbox. Remove this machine, or turn on "Recreate a box that was deleted outside BB".`,
          );
        }
        const name = `${owned.boxName.slice(0, 54)}-${randomUUID().slice(0, 6)}`;
        report.step(`Box ${owned.boxName} is gone; creating ${name}`);
        box = await zb.sandboxes.getOrCreate(name, {
          tier: current.defaultTier as Tier,
          signal,
        });
        owned = { ...owned, boxId: box.id, boxName: name, adopted: false };
        await checkpoint(owned);
        report.log(
          "This is a fresh box: project checkouts from the old box are not on it. Start a new thread to clone the project again.\n",
        );
      } else {
        report.step(`Resuming box ${owned.boxName}`);
        box = await ensureRunning(zb, box, signal);
        await checkpoint(owned);
      }
      await bootstrap(box, owned.bootstrapKey, report, signal);
      await bb.storage.kv.set(activityKey(hostId), Date.now());
      changed();
      return { resource: owned };
    },
    async remove({ resource, report, signal, hostId }) {
      try {
        const owned = resourceSchema.parse(resource);
        await bb.storage.kv.delete(activityKey(hostId));
        const zb = await client();
        const box = await getBoxOrNull(zb, owned.boxId, signal);
        if (box === null) return { status: "removed" };
        if (owned.adopted) {
          const current = await settings();
          if (current.onRemove === "pause" && box.status !== "paused") {
            report.step(`Pausing adopted box ${owned.boxName}`);
            await zb.sandboxes.pause(owned.boxId, { signal });
          } else {
            report.log(`Left adopted box ${owned.boxName} as it is.\n`);
          }
        } else {
          await disposeOwnedBox(zb, owned.boxId, report, signal);
        }
        changed();
        return { status: "removed" };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", message: describeError(error) };
      }
    },
  });

  // One environment-picker entry: a new Zipbox box with the project cloned.
  bb.experimental_environments.register({
    id: PROVIDER_ID,
    displayName: "New Zipbox",
    description: "Create a Zipbox VM and clone this project onto it.",
    icon: "./assets/zipper.svg",
    machineProviderId: PROVIDER_ID,
    environmentProviderId: PROJECT_CHECKOUT_PROVIDER_ID,
  });

  async function disposeOwnedBox(
    zb: Zipbox,
    boxId: string,
    report: PluginMachineProviderProgress,
    signal: AbortSignal,
  ) {
    const current = await settings();
    if (current.onRemove === "delete") {
      report.step("Deleting box (recoverable for 30 days)");
      try {
        await zb.sandboxes.delete(boxId, { signal });
      } catch (error) {
        if (!isZipboxError(error, "not_found")) throw error;
      }
    } else if (current.onRemove === "pause") {
      report.step("Pausing box");
      try {
        await zb.sandboxes.pause(boxId, { signal });
      } catch (error) {
        if (!isZipboxError(error, "not_found", "conflict")) throw error;
      }
    } else {
      report.log("Left the box running (onRemove = keep).\n");
    }
  }

  // ---------------------------------------------------------------------
  // Box operations shared by CLI and RPC
  // ---------------------------------------------------------------------

  async function listBoxes(signal?: AbortSignal): Promise<BoxRow[]> {
    const zb = await client();
    const [boxes, owned] = await Promise.all([
      zb.sandboxes.list({ signal }),
      ownedMachines(),
    ]);
    const byBoxId = new Map(
      owned
        .filter((machine) => machine.resource !== null)
        .map((machine) => [machine.resource!.boxId, machine]),
    );
    return boxes
      .filter((box) => box.status !== "destroyed" && box.status !== "deleting")
      .map((box) => {
        const machine = byBoxId.get(box.id);
        return {
          id: box.id,
          name: box.name ?? null,
          status: box.status,
          phase: box.phase ?? null,
          tier: box.tier ?? null,
          cpuPct: box.cpuPct ?? null,
          memPct: box.memPct ?? null,
          diskPct: box.diskPct ?? null,
          domain: box.domain ?? null,
          machine:
            machine === undefined
              ? null
              : {
                  hostId: machine.host.id,
                  name: machine.host.name,
                  phase: machine.host.lifecycle.phase,
                  status: machine.host.status,
                  adopted: machine.resource!.adopted,
                },
        };
      })
      .sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id));
  }

  async function resolveTarget(
    target: string,
    signal?: AbortSignal,
  ): Promise<ResolvedTarget> {
    const zb = await client();
    const owned = await ownedMachines();
    const machine = owned.find(
      (candidate) =>
        candidate.host.id === target ||
        candidate.resource?.boxName === target ||
        candidate.resource?.boxId === target,
    );
    const boxes = await zb.sandboxes.list({ signal });
    const boxId = machine?.resource?.boxId;
    const box =
      boxes.find(
        (candidate) =>
          candidate.status !== "destroyed" &&
          (candidate.id === target || candidate.name === target || candidate.id === boxId),
      ) ?? null;
    if (box === null && machine === undefined) {
      throw new Error(
        `No Zipbox box or Zipbox machine matches "${target}". Run \`bb zipper boxes\` to list them.`,
      );
    }
    return {
      box,
      hostId: machine?.host.id ?? null,
      resource: machine?.resource ?? null,
    };
  }

  async function createMachine(args: {
    box?: string;
    tier?: Tier;
    wait: boolean;
    signal?: AbortSignal;
  }) {
    const inputs: MachineInputs = {
      ...(args.box !== undefined ? { box: args.box } : {}),
      ...(args.tier !== undefined ? { tier: args.tier } : {}),
    };
    const host = await bb.sdk.hosts.experimental_create({
      machineProviderId: PROVIDER_ID,
      inputs,
      key: args.box !== undefined ? `zipbox-box-${args.box}` : `zipbox-${randomUUID()}`,
      wait: args.wait,
      ...(args.signal ? { signal: args.signal } : {}),
    });
    changed();
    return { hostId: host.id, name: host.name, phase: host.lifecycle.phase };
  }

  async function waitForHost(
    hostId: string,
    done: (host: Awaited<ReturnType<typeof bb.sdk.hosts.get>>) => boolean,
    timeoutMs: number,
    what: string,
    signal?: AbortSignal,
  ) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const host = await bb.sdk.hosts.get({ hostId });
      if (done(host)) return host;
      if (host.lifecycle.phase === "destroyed" || host.lifecycle.phase === "removing") {
        throw new Error(`Machine ${host.name} is being removed.`);
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${what} on ${host.name} (phase ${host.lifecycle.phase}, ${host.status}).${host.lifecycle.message ? ` ${host.lifecycle.message}` : ""}`,
        );
      }
      await sleep(2_000, signal);
    }
  }

  const wakes = new Map<string, Promise<void>>();
  const wakeFailures = new Map<string, number>();

  async function wakeOnce(hostId: string, signal?: AbortSignal) {
    const { host, resource } = await machineForHost(hostId);
    let phase = host.lifecycle.phase;
    if (phase === "creating") {
      await waitForHost(hostId, (h) => h.lifecycle.phase !== "creating", 30 * 60_000, "creation", signal);
      return wakeOnce(hostId, signal);
    }
    if (phase === "active") {
      if (host.status === "connected") return;
      // Core believes the machine is up but its daemon is gone. If the box was
      // paused or deleted behind BB's back, record that through core so its
      // normal resume path (which calls our resume) brings it back.
      const zb = await client();
      const box = await getBoxOrNull(zb, resource.boxId, signal);
      if (box === null || box.status === "paused" || box.status === "stopping") {
        await bb.sdk.hosts.experimental_suspend({ hostId });
        await waitForHost(hostId, (h) => h.lifecycle.phase === "suspended", 10 * 60_000, "pause", signal);
        phase = "suspended";
      } else {
        // The box runs but the daemon is down (e.g. after a restart): start it.
        const running = await ensureRunning(zb, box, signal);
        await bootstrap(running, resource.bootstrapKey, logReport(), signal ?? new AbortController().signal);
      }
    }
    if (phase === "suspending") {
      await waitForHost(hostId, (h) => h.lifecycle.phase !== "suspending", 10 * 60_000, "pause", signal);
    }
    const now = await bb.sdk.hosts.get({ hostId });
    if (now.lifecycle.phase === "suspended") {
      await bb.sdk.hosts.experimental_resume({ hostId });
    }
    await waitForHost(
      hostId,
      (h) => h.lifecycle.phase === "active" && h.status === "connected",
      20 * 60_000,
      "the BB daemon to connect",
      signal,
    );
    await bb.storage.kv.set(activityKey(hostId), Date.now());
  }

  async function wake(hostId: string, signal?: AbortSignal) {
    const running = wakes.get(hostId);
    if (running !== undefined) return running;
    const pending = wakeOnce(hostId, signal).finally(() => {
      wakes.delete(hostId);
      changed();
    });
    wakes.set(hostId, pending);
    return pending;
  }

  function logReport(): PluginMachineProviderProgress {
    return {
      step: (text: string) => bb.log.info(text),
      log: (text: string) => bb.log.debug(text.trimEnd()),
    };
  }

  async function act(target: string, action: BoxAction, signal?: AbortSignal) {
    const resolved = await resolveTarget(target, signal);
    const zb = await client();
    const label = resolved.box?.name ?? resolved.resource?.boxName ?? target;
    try {
      if (resolved.hostId !== null) {
        const hostId = resolved.hostId;
        switch (action) {
          case "pause":
            await bb.sdk.hosts.experimental_suspend({ hostId });
            return `Pausing ${label}: BB drains running work, then pauses the box.`;
          case "resume":
          case "wake":
            await wake(hostId, signal);
            return `${label} is running and connected to BB.`;
          case "restart": {
            if (resolved.resource === null || resolved.box === null) {
              throw new Error(`Box for ${label} not found.`);
            }
            await zb.sandboxes.restart(resolved.box.id, { signal });
            const box = await zb.sandboxes.waitReady(resolved.box.id, { signal });
            await bootstrap(
              box,
              resolved.resource.bootstrapKey,
              logReport(),
              signal ?? new AbortController().signal,
            );
            return `Restarted ${label} and reconnected the BB daemon.`;
          }
          case "delete":
            await bb.sdk.hosts.delete({ hostId });
            if (resolved.box !== null) {
              try {
                await zb.sandboxes.delete(resolved.box.id, { signal });
              } catch (error) {
                if (!isZipboxError(error, "not_found")) throw error;
              }
            }
            return `Removed the BB machine and deleted box ${label} (recoverable for 30 days).`;
        }
      }
      if (resolved.box === null) throw new Error(`Box ${label} not found.`);
      const boxId = resolved.box.id;
      switch (action) {
        case "pause":
          await zb.sandboxes.pause(boxId, { signal });
          return `Paused ${label}.`;
        case "resume":
          await zb.sandboxes.resume(boxId, { signal });
          return `Resumed ${label}. It is not a BB machine yet: run \`bb zipper adopt ${label}\` to use it in BB.`;
        case "wake":
          await ensureRunning(zb, await zb.sandboxes.get(boxId, { signal }), signal);
          return `${label} is running.`;
        case "restart":
          await zb.sandboxes.restart(boxId, { signal });
          return `Restarting ${label}.`;
        case "delete":
          await zb.sandboxes.delete(boxId, { signal });
          return `Deleted ${label} (recoverable for 30 days).`;
      }
    } finally {
      changed();
    }
  }

  async function bumpActivity(hostId: string) {
    await bb.storage.kv.set(activityKey(hostId), Date.now());
  }

  // ---------------------------------------------------------------------
  // Activity tracking, idle pause and external-pause detection
  // ---------------------------------------------------------------------

  async function bumpEnvironmentHost(environmentId: string) {
    const environment = await bb.sdk.environments.get({ environmentId });
    const host = await bb.sdk.hosts.get({ hostId: environment.hostId });
    if (host.machineProviderId === PROVIDER_ID && host.lifecycle.phase === "active") {
      await bumpActivity(host.id);
    }
  }

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    if (thread.status !== "starting" && thread.status !== "active") return;
    if (thread.environmentId === null) return;
    await bumpEnvironmentHost(thread.environmentId);
  });
  bb.events.on("thread.active", async ({ thread }) => {
    if (thread.environmentId === null) return;
    await bumpEnvironmentHost(thread.environmentId);
  });
  bb.events.on("experimental_terminal.input", async ({ terminal }) => {
    const host = await bb.sdk.hosts.get({ hostId: terminal.hostId });
    if (host.machineProviderId === PROVIDER_ID) await bumpActivity(host.id);
  });
  bb.events.on("experimental_host.deleted", async ({ host }) => {
    await bb.storage.kv.delete(activityKey(host.id));
  });

  bb.background.schedule("zipbox-sweep", "* * * * *", async () => {
    const current = await settings();
    if (!current.apiKey) return;
    const idleMs = current.idlePauseMinutes > 0 ? current.idlePauseMinutes * 60_000 : null;
    const zb = await client();
    const now = Date.now();
    for (const { host, resource } of await ownedMachines()) {
      if (host.lifecycle.phase !== "active" || resource === null) continue;
      if (wakes.has(host.id)) continue;
      try {
        if (host.status === "disconnected") {
          // Paused or deleted on zipbox.ai: let core record it as suspended so
          // the next thread or automation run wakes it through resume().
          const box = await getBoxOrNull(zb, resource.boxId);
          if (box === null || box.status === "paused") {
            bb.log.info(`Box ${resource.boxName} is ${box?.status ?? "gone"}; marking machine paused`);
            await bb.sdk.hosts.experimental_suspend({ hostId: host.id });
            changed();
          }
          continue;
        }
        if (idleMs === null) continue;
        const last = z.number().safeParse(await bb.storage.kv.get(activityKey(host.id)));
        if (!last.success) {
          await bumpActivity(host.id);
          continue;
        }
        if (now < last.data + idleMs) continue;
        bb.log.info(`Pausing idle Zipbox machine ${host.name}`);
        await bb.sdk.hosts.experimental_suspend({ hostId: host.id });
        changed();
      } catch (error) {
        // machine_busy and friends: retry on the next sweep.
        bb.log.debug(`Sweep skipped ${host.name}: ${describeError(error)}`);
      }
    }
  });

  // ---------------------------------------------------------------------
  // Dispatch hook: wake a box that was paused outside BB before work runs.
  // Core already wakes machines it paused itself; this covers the case where
  // core still thinks the machine is active but the box is paused or gone.
  // ---------------------------------------------------------------------

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const host = ctx.host;
    if (host === null || host.machineProviderId !== PROVIDER_ID) return { action: "proceed" };
    if (host.lifecycle.phase !== "active" || host.status === "connected") {
      return { action: "proceed" };
    }
    // A brief daemon blip reconnects by itself; leave it to core.
    if (host.lastSeenAt !== null && Date.now() - host.lastSeenAt < 60_000) {
      return { action: "proceed" };
    }
    // A wake that just failed would fail again: let core report the problem.
    const failedAt = wakeFailures.get(host.id);
    if (failedAt !== undefined && Date.now() - failedAt < 5 * 60_000) {
      return { action: "proceed" };
    }
    if (!wakes.has(host.id)) {
      void wake(host.id)
        .then(() => {
          wakeFailures.delete(host.id);
        })
        .catch((error) => {
          wakeFailures.set(host.id, Date.now());
          bb.log.warn(`Could not wake ${host.name}: ${describeError(error)}`);
        })
        .finally(() => void bb.experimental_hooks.recheck("message.dispatch"));
    }
    return {
      action: "wait",
      reason: `Waking Zipbox machine ${host.name}…`,
      sendAt: Date.now() + 60_000,
    };
  });

  return {
    bb,
    client,
    settings,
    listBoxes,
    resolveTarget,
    createMachine,
    act,
    wake,
    bumpActivity,
    changed,
    async outsideAgentProcesses(hostId: string) {
      const resolved = await resolveTarget(hostId);
      if (resolved.box === null || resolved.box.status !== "running") return [];
      const zb = await client();
      const box = await zb.sandboxes.get(resolved.box.id);
      const result = await box.exec(["node", "-e", OUTSIDE_AGENTS_SCRIPT], { timeoutMs: 30_000 });
      return result.stdout.trim().split(",").map((item) => item.trim()).filter(Boolean);
    },
    async saveSecrets(values) {
      const update: { apiKey?: string; tailscaleAuthKey?: string } = {};
      if (values.apiKey) update.apiKey = values.apiKey;
      if (values.tailscaleAuthKey) update.tailscaleAuthKey = values.tailscaleAuthKey;
      if (Object.keys(update).length === 0) return [];
      await settingsHandle.experimental_set(update);
      cachedClient = null;
      changed();
      return Object.keys(update);
    },
  };
}
