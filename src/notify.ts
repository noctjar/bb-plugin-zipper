// Notifications for automation profiles: ntfy and webhooks (generic JSON,
// Slack, Discord). Profiles store channel settings without secrets; tokens and
// signing secrets live in plugin storage under their own keys and are never
// sent back to the frontend.
import { createHmac, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const NOTIFY_EVENTS = ["started", "finished", "failed", "not_ready", "paused"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export const EVENT_LABELS: Record<NotifyEvent, string> = {
  started: "Run started",
  finished: "Run finished",
  failed: "Run failed",
  not_ready: "Box not ready (run skipped)",
  paused: "Box paused after the run",
};

export const channelSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1).max(40),
    kind: z.literal("ntfy"),
    label: z.string().max(80).optional(),
    /** ntfy server, e.g. https://ntfy.sh or your own. */
    server: z.string().url().default("https://ntfy.sh"),
    topic: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    /** Priority for runs that went fine; failures and skipped runs are sent as high. */
    priority: z.enum(["min", "low", "default", "high", "urgent"]).default("default"),
    events: z.array(z.enum(NOTIFY_EVENTS)).min(1),
    /** True when an access token is stored for this channel (the token itself is never in the profile). */
    hasToken: z.boolean().default(false),
    /**
     * Use a BB global variable (Settings → Machines → Environment) as the token,
     * e.g. NTFY_API_KEY. BB only reveals it inside sessions it starts, so the
     * message is sent from a short BB terminal on a machine.
     */
    tokenVariable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  }),
  z.object({
    id: z.string().min(1).max(40),
    kind: z.literal("webhook"),
    label: z.string().max(80).optional(),
    url: z.string().url(),
    /** json = the documented payload; slack/discord = their incoming-webhook formats. */
    format: z.enum(["json", "slack", "discord"]).default("json"),
    events: z.array(z.enum(NOTIFY_EVENTS)).min(1),
    /** True when a signing secret is stored: requests carry X-Zipper-Signature. */
    hasSecret: z.boolean().default(false),
    /** Send "Authorization: Bearer $VAR" from a BB global variable (sent via a BB terminal, like ntfy). */
    authVariable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  }),
]);
export type NotifyChannel = z.infer<typeof channelSchema>;

/** The documented payload every channel is built from (webhook format "json" sends it as is). */
export interface NotifyPayload {
  version: 1;
  event: NotifyEvent;
  /** One-line human summary, e.g. "nightly finished on vps-1". */
  title: string;
  /** Longer text: the agent's final reply, the error, or what is missing. */
  message: string;
  occurredAt: string;
  profile: { name: string; description: string | null };
  target: { projectId: string; projectName: string | null; box: string; boxUrl: string | null; hostId: string | null };
  thread: { id: string; url: string | null; title: string | null } | null;
  run: { startedAt: string | null; finishedAt: string | null; durationSeconds: number | null; status: "started" | "succeeded" | "failed" | "skipped" | "paused" };
  automation: { id: string; cron: string; timezone: string } | null;
  /** For not_ready: what the user needs to do. */
  needs: { label: string; todo: string; url: string | null }[];
  /** The agent's final reply of the run (finished events). */
  finalReply: string | null;
  /** The AI catch-up summary, when the profile asks for one (finished events). */
  summary: string | null;
  test?: true;
}

const tokenKey = (profile: string, channelId: string) => `notify-secret/${profile}/${channelId}`;

export function newChannelId() {
  return randomUUID().slice(0, 8);
}

export function createNotifier(bb: BbPluginApi, linkBase: () => Promise<string | null>) {
  async function secretFor(profile: string, channelId: string): Promise<string | null> {
    const value = await bb.storage.kv.get<string>(tokenKey(profile, channelId));
    return typeof value === "string" && value ? value : null;
  }

  async function setSecret(profile: string, channelId: string, value: string | null) {
    if (value === null || value === "") await bb.storage.kv.delete(tokenKey(profile, channelId));
    else await bb.storage.kv.set(tokenKey(profile, channelId), value);
  }

  async function copySecrets(fromProfile: string, toProfile: string, channelIds: string[]) {
    for (const id of channelIds) {
      const value = await secretFor(fromProfile, id);
      if (value) await setSecret(toProfile, id, value);
    }
  }

  /** A connected machine to send from: the run's box if it is up, else the BB server's own machine. */
  async function pickHost(preferred: string | null): Promise<string> {
    const hosts = await bb.sdk.hosts.list();
    const usable = (id: string) =>
      hosts.some((host) => host.id === id && host.status === "connected" && host.lifecycle.phase === "active");
    if (preferred && usable(preferred)) return preferred;
    const local = hosts.find((host) => host.machineProviderId === null && host.status === "connected");
    const any = hosts.find((host) => host.status === "connected" && host.lifecycle.phase === "active");
    const chosen = local ?? any;
    if (!chosen) throw new Error("No connected BB machine to send the notification from");
    return chosen.id;
  }

  /**
   * POST a body with curl from a BB terminal, so $VARIABLE references in the
   * headers are filled in by BB (its global variables are only visible inside
   * sessions BB starts). The body travels through a temporary file that the
   * script deletes; no secret passes through the plugin.
   */
  async function postViaTerminal(hostId: string, url: string, headers: Record<string, string>, body: string) {
    for (const [name, value] of Object.entries(headers)) {
      // Header values are placed inside "…" so $VAR expands: refuse anything that could break out.
      if (!/^[A-Za-z0-9-]+$/.test(name) || /["`\\]/.test(value) || /\$(?![A-Za-z_][A-Za-z0-9_]*$)/.test(value.replace(/^Bearer /, ""))) {
        throw new Error(`Header ${name} cannot be sent from a terminal`);
      }
    }
    const id = randomUUID().slice(0, 10);
    const file = `/tmp/zipbox-notify-${id}.json`;
    const out = `/tmp/zipbox-notify-${id}.out`;
    await bb.sdk.files.write({ hostId, path: file, content: body });
    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
    const headerArgs = Object.entries(headers)
      .map(([name, value]) => `-H "${name}: ${value}"`)
      .join(" ");
    const script = [
      `code=$(curl -sS -o ${out} -w '%{http_code}' --max-time 15 -X POST ${headerArgs} --data-binary @${file} ${quote(url)})`,
      "rc=$?",
      `rm -f ${file}`,
      `if [ $rc -ne 0 ]; then echo "curl failed ($rc)"; rm -f ${out}; exit 1; fi`,
      `case "$code" in 2*) rm -f ${out}; exit 0;; esac`,
      `echo "HTTP $code: $(head -c 300 ${out})"; rm -f ${out}; exit 1`,
    ].join("\n");
    const terminal = await bb.sdk.terminals.create({
      cols: 160,
      rows: 20,
      scope: { kind: "host_path", hostId, cwd: null },
      start: { mode: "argv", argv: ["bash", "-c", script] },
      title: "Zipbox notification",
    });
    const deadline = Date.now() + 30_000;
    let session = terminal;
    while (session.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      session = await bb.sdk.terminals.get({ terminalId: terminal.id });
    }
    let output = "";
    if (session.exitCode !== 0) {
      const raw = await bb.sdk.terminals.output({ terminalId: terminal.id, tailBytes: 600 }).catch(() => null);
      output = raw ? JSON.stringify(raw).replace(/\\u001b\[[0-9;]*[A-Za-z]/g, "").slice(-400) : "";
    }
    await bb.sdk.terminals.close({ terminalId: terminal.id, mode: "force" }).catch(() => undefined);
    if (session.exitCode === null) throw new Error("Sending from the BB terminal timed out");
    if (session.exitCode !== 0) throw new Error(`Sending from the BB terminal failed: ${output || `exit ${session.exitCode}`}`);
  }

  async function threadUrl(threadId: string): Promise<string | null> {
    const base = await linkBase();
    return base ? `${base.replace(/\/+$/, "")}/threads/${threadId}` : null;
  }

  const ICON: Record<NotifyEvent, string> = { started: "▶️", finished: "✅", failed: "❌", not_ready: "⚠️", paused: "⏸️" };
  const NTFY_TAGS: Record<NotifyEvent, string> = {
    started: "arrow_forward",
    finished: "white_check_mark",
    failed: "x",
    not_ready: "warning",
    paused: "pause_button",
  };

  function textBody(p: NotifyPayload) {
    const lines = [p.message.trim()];
    if (p.needs.length) lines.push(...p.needs.map((need) => `• ${need.label}: ${need.todo}`));
    lines.push(`Box: ${p.target.box}${p.target.projectName ? ` · Project: ${p.target.projectName}` : ""}`);
    if (p.run.durationSeconds !== null) lines.push(`Took ${Math.round(p.run.durationSeconds)} s`);
    return lines.filter(Boolean).join("\n").slice(0, 3500);
  }

  async function sendOne(profile: string, channel: NotifyChannel, p: NotifyPayload): Promise<void> {
    const link = p.thread?.url ?? p.target.boxUrl ?? null;
    const signal = AbortSignal.timeout(10_000);
    if (channel.kind === "ntfy") {
      const token = await secretFor(profile, channel.id);
      const important = p.event === "failed" || p.event === "not_ready";
      const body = {
        topic: channel.topic,
        // No emoji in the title: ntfy already shows the first tag as one.
        title: p.title.slice(0, 250),
        message: textBody(p),
        tags: [NTFY_TAGS[p.event], "zipbox"],
        priority: { min: 1, low: 2, default: 3, high: 4, urgent: 5 }[important ? "high" : channel.priority],
        ...(link ? { click: link, actions: [{ action: "view", label: p.thread?.url ? "Open thread" : "Open box", url: link }] } : {}),
      };
      if (channel.tokenVariable) {
        await postViaTerminal(
          await pickHost(p.target.hostId),
          channel.server.replace(/\/+$/, ""),
          { "Content-Type": "application/json", Authorization: `Bearer $${channel.tokenVariable}` },
          JSON.stringify(body),
        );
        return;
      }
      const response = await fetch(channel.server.replace(/\/+$/, ""), {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`ntfy answered ${response.status} ${response.statusText}`);
      return;
    }
    let body: unknown;
    if (channel.format === "slack") {
      body = {
        text: `${ICON[p.event]} ${p.title}`,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `*${ICON[p.event]} ${p.title}*\n${textBody(p)}`.slice(0, 2900) } },
          ...(link ? [{ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: p.thread?.url ? "Open thread" : "Open box" }, url: link }] }] : []),
        ],
      };
    } else if (channel.format === "discord") {
      body = {
        username: "Zipper",
        embeds: [
          {
            title: `${ICON[p.event]} ${p.title}`.slice(0, 250),
            description: textBody(p).slice(0, 3900),
            ...(link ? { url: link } : {}),
            color: { started: 0x3b82f6, finished: 0x22c55e, failed: 0xef4444, not_ready: 0xf59e0b, paused: 0x6b7280 }[p.event],
            timestamp: p.occurredAt,
          },
        ],
      };
    } else {
      body = p;
    }
    const raw = JSON.stringify(body);
    const secret = channel.kind === "webhook" ? await secretFor(profile, channel.id) : null;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "bb-plugin-zipper",
      "x-zipper-event": p.event,
    };
    if (secret) headers["x-zipper-signature"] = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    if (channel.authVariable) {
      await postViaTerminal(await pickHost(p.target.hostId), channel.url, { ...headers, Authorization: `Bearer $${channel.authVariable}` }, raw);
      return;
    }
    const response = await fetch(channel.url, { method: "POST", signal, headers, body: raw });
    if (!response.ok) throw new Error(`webhook answered ${response.status} ${response.statusText}`);
  }

  /** Send to every channel subscribed to the event. Failures are logged, never thrown. */
  async function send(profile: { name: string; notify?: NotifyChannel[] | undefined }, payload: NotifyPayload) {
    for (const channel of profile.notify ?? []) {
      if (!payload.test && !channel.events.includes(payload.event)) continue;
      try {
        await sendOne(profile.name, channel, payload);
      } catch (error) {
        bb.log.warn(`Notification to ${channel.kind} ${channel.label ?? channel.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        if (payload.test) throw error;
      }
    }
  }

  return { send, sendOne, setSecret, secretFor, copySecrets, threadUrl };
}
export type Notifier = ReturnType<typeof createNotifier>;
