// Notify section of the profile form: ntfy and webhook channels.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Bell, Braces, Loader2, Plus, Send, Shuffle, Sparkles, Webhook, X } from "lucide-react";
import { DEFAULT_SUMMARY_PROMPT } from "./summary-prompt";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tip } from "@/components/ui/tip";
import { cn } from "@/lib/utils";

export const EVENTS = [
  { id: "started", label: "Run started" },
  { id: "finished", label: "Run finished" },
  { id: "failed", label: "Run failed" },
  { id: "not_ready", label: "Box not ready (run skipped)" },
  { id: "paused", label: "Box paused after the run" },
] as const;
type EventId = (typeof EVENTS)[number]["id"];

export interface ChannelRow {
  id: string;
  kind: "ntfy" | "webhook";
  label: string;
  server: string;
  topic: string;
  priority: "min" | "low" | "default" | "high" | "urgent";
  url: string;
  format: "json" | "slack" | "discord";
  events: EventId[];
  /** A secret is stored on the server for this channel. */
  stored: boolean;
  /** Typed secret: "" = unchanged; null = clear. */
  secret: string | null;
  /** Use this BB global variable instead of a saved secret ("" = saved secret). */
  variable: string;
}

const SELECT = "h-9 rounded-md border border-input bg-transparent px-2 text-sm";
const DEFAULT_EVENTS: EventId[] = ["finished", "failed", "not_ready"];

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

export function newChannel(kind: "ntfy" | "webhook"): ChannelRow {
  return {
    id: newId(),
    kind,
    label: "",
    server: "",
    topic: "",
    priority: "default",
    url: "",
    format: "json",
    events: [...DEFAULT_EVENTS],
    stored: false,
    secret: "",
    variable: "",
  };
}

type StoredChannel =
  | { id: string; kind: "ntfy"; label?: string; server: string; topic: string; priority: ChannelRow["priority"]; events: EventId[]; hasToken: boolean; tokenVariable?: string }
  | { id: string; kind: "webhook"; label?: string; url: string; format: ChannelRow["format"]; events: EventId[]; hasSecret: boolean; authVariable?: string };

export function fromStored(channel: StoredChannel): ChannelRow {
  const base = newChannel(channel.kind);
  if (channel.kind === "ntfy") {
    return { ...base, id: channel.id, label: channel.label ?? "", server: channel.server === "https://ntfy.sh" ? "" : channel.server, topic: channel.topic, priority: channel.priority, events: channel.events, stored: channel.hasToken, variable: channel.tokenVariable ?? "" };
  }
  return { ...base, id: channel.id, label: channel.label ?? "", url: channel.url, format: channel.format, events: channel.events, stored: channel.hasSecret, variable: channel.authVariable ?? "" };
}

/** Channel config for the server (no secrets), or an error message. */
export function toStored(row: ChannelRow): StoredChannel | string {
  if (row.events.length === 0) return "pick at least one event";
  const label = row.label.trim() || undefined;
  if (row.kind === "ntfy") {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(row.topic.trim())) return "the ntfy topic uses letters, digits, - and _ (max 64)";
    const server = row.server.trim() || "https://ntfy.sh";
    if (!/^https?:\/\/[^\s/]+/.test(server)) return "the ntfy server must start with https://";
    const hasToken = row.secret === null ? false : row.secret ? true : row.stored;
    return { id: row.id, kind: "ntfy", ...(label ? { label } : {}), server: server.replace(/\/+$/, ""), topic: row.topic.trim(), priority: row.priority, events: row.events, hasToken, ...(row.variable ? { tokenVariable: row.variable } : {}) };
  }
  if (!/^https?:\/\/[^\s]+$/.test(row.url.trim())) return "the webhook URL must start with https://";
  const hasSecret = row.secret === null ? false : row.secret ? true : row.stored;
  return { id: row.id, kind: "webhook", ...(label ? { label } : {}), url: row.url.trim(), format: row.format, events: row.events, hasSecret, ...(row.variable ? { authVariable: row.variable } : {}) };
}

const SAMPLE_PAYLOAD = {
  version: 1,
  event: "finished",
  title: "nightly-report finished on vps-1",
  message: "The agent's final reply (up to 3000 characters).",
  occurredAt: "2026-12-02T12:00:41.000Z",
  profile: { name: "nightly-report", description: "Check for Linux updates and restart the web container" },
  target: { projectId: "proj_abc123", projectName: "infra", box: "vps-1", boxUrl: "https://zipbox.ai/os/<box id>", hostId: "host_abc123" },
  thread: { id: "thr_abc123", url: "https://your-bb/threads/thr_abc123", title: "nightly-report (2026-12-02 12:00)" },
  run: { startedAt: "2026-12-02T12:00:00.000Z", finishedAt: "2026-12-02T12:00:41.000Z", durationSeconds: 41, status: "succeeded" },
  automation: { id: "auto_abc123", cron: "0 6 * * *", timezone: "America/Chicago" },
  needs: [],
  finalReply: "web container restarted; 12 packages upgraded",
  summary: "Outcome: succeeded, both updates applied\nWhat happened:\n- apt upgraded 12 packages (openssl 3.0.15)\n- restarted docker container web\nChanges made:\n- packages: openssl, curl, …\nNeeds attention:\n- nothing",
};

const FIELD_DOCS: [string, string][] = [
  ["event", "started · finished · failed · not_ready · paused"],
  ["title / message", "Ready-made text: one-line summary, and the final reply, error, or what is missing"],
  ["profile", "name and description"],
  ["target", "project, box, link to the box in Zipbox, BB machine id"],
  ["thread", "the run's BB thread and a link to it (null for not_ready / paused)"],
  ["run", "start, finish, duration in seconds, status (started, succeeded, failed, skipped, paused)"],
  ["automation", "id, cron and time zone (null when run by hand)"],
  ["needs", "for not_ready: each thing to do, with a link to the box when it is done in Zipbox"],
  ["finalReply", "finished: the agent's last message of the run"],
  ["summary", "finished, with AI summary on: the structured catch-up (message then holds it too)"],
];

function ChannelEditor({
  row,
  profileName,
  variables,
  onChange,
  onRemove,
}: {
  row: ChannelRow;
  profileName: string;
  variables: string[];
  onChange: (next: ChannelRow) => void;
  onRemove: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [test, setTest] = useState<{ state: "idle" | "sending" | "ok" | "error"; message: string }>({ state: "idle", message: "" });
  const [showPayload, setShowPayload] = useState(false);
  const isNtfy = row.kind === "ntfy";
  const secretLabel = isNtfy ? "Access token" : "Signing secret";

  const sendTest = () => {
    const stored = toStored(row);
    if (typeof stored === "string") {
      setTest({ state: "error", message: `Can't send yet: ${stored}.` });
      return;
    }
    if (!profileName) {
      setTest({ state: "error", message: "Give the profile a name first." });
      return;
    }
    setTest({ state: "sending", message: "" });
    rpc
      .call("notify_test", { profile: profileName, channel: stored, ...(row.secret ? { secret: row.secret } : {}) })
      .then(
        (result) => setTest({ state: result.ok ? "ok" : "error", message: result.message }),
        (cause) => setTest({ state: "error", message: cause instanceof Error ? cause.message : String(cause) }),
      );
  };

  return (
    <div className="space-y-2 rounded-md border border-border/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-sm font-medium">
          {isNtfy ? <Bell className="size-4" aria-hidden /> : <Webhook className="size-4" aria-hidden />}
          {isNtfy ? "ntfy" : "Webhook"}
        </span>
        <Input
          className="h-8 max-w-56 flex-1"
          value={row.label}
          onChange={(event) => onChange({ ...row, label: event.target.value })}
          placeholder={isNtfy ? "label, e.g. My phone" : "label, e.g. #ops channel"}
          aria-label="Channel label"
        />
        <div className="ml-auto flex gap-1">
          <Tip label="Send a sample 'Run finished' message to this channel now">
            <Button type="button" size="sm" variant="outline" onClick={sendTest} disabled={test.state === "sending"}>
              {test.state === "sending" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Send className="size-3.5" aria-hidden />}
              Send test
            </Button>
          </Tip>
          <Tip label="Remove this channel">
            <Button type="button" size="icon" variant="ghost" className="size-8 text-muted-foreground hover:text-destructive" onClick={onRemove}>
              <X className="size-4" aria-hidden />
            </Button>
          </Tip>
        </div>
      </div>

      {isNtfy ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Topic (subscribe to it in the ntfy app)</span>
            <div className="flex gap-1">
              <Input
                className="font-mono"
                value={row.topic}
                onChange={(event) => onChange({ ...row, topic: event.target.value.replace(/[^A-Za-z0-9_-]/g, "") })}
                placeholder="e.g. zipbox-nightly-7f3k9q2x"
              />
              <Tip label="Make a hard-to-guess topic: on ntfy.sh anyone who knows the topic can read it">
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  className="size-9 shrink-0"
                  onClick={() =>
                    onChange({ ...row, topic: `zipbox-${(profileName || "bb").slice(0, 20)}-${Math.random().toString(36).slice(2, 10)}` })
                  }
                >
                  <Shuffle className="size-4" aria-hidden />
                </Button>
              </Tip>
            </div>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Server</span>
            <Input value={row.server} onChange={(event) => onChange({ ...row, server: event.target.value.trim() })} placeholder="https://ntfy.sh (default)" />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Priority for normal messages (failures are always high)</span>
            <select className={SELECT} value={row.priority} onChange={(event) => onChange({ ...row, priority: event.target.value as ChannelRow["priority"] })}>
              <option value="min">Min: no sound</option>
              <option value="low">Low</option>
              <option value="default">Default</option>
              <option value="high">High</option>
              <option value="urgent">Urgent</option>
            </select>
          </label>
          <TokenSource row={row} variables={variables} onChange={onChange}>
            <SecretField row={row} label={secretLabel} placeholder="optional, e.g. tk_… for a protected topic" onChange={onChange} />
          </TokenSource>
        </div>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs sm:col-span-2">
            <span className="text-muted-foreground">URL (receives a POST)</span>
            <Input
              className="font-mono"
              value={row.url}
              onChange={(event) => onChange({ ...row, url: event.target.value.trim() })}
              placeholder="e.g. https://hooks.slack.com/services/… or https://example.com/hooks/zipbox"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Format</span>
            <select className={SELECT} value={row.format} onChange={(event) => onChange({ ...row, format: event.target.value as ChannelRow["format"] })}>
              <option value="json">JSON: the full payload (for your own endpoint)</option>
              <option value="slack">Slack incoming webhook</option>
              <option value="discord">Discord webhook</option>
            </select>
          </label>
          <SecretField row={row} label={secretLabel} placeholder="optional: signs requests (X-Zipper-Signature)" onChange={onChange} />
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Authorization header from a BB variable (optional)</span>
            <select className={SELECT} value={row.variable} onChange={(event) => onChange({ ...row, variable: event.target.value })}>
              <option value="">None</option>
              {variables.map((name) => (
                <option key={name} value={name}>
                  Bearer ${name}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <legend className="mb-1 text-muted-foreground">Send when</legend>
        {EVENTS.map((event) => (
          <label key={event.id} className="inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={row.events.includes(event.id)}
              onChange={(change) =>
                onChange({ ...row, events: change.target.checked ? [...row.events, event.id] : row.events.filter((id) => id !== event.id) })
              }
            />
            {event.label}
          </label>
        ))}
      </fieldset>

      {!isNtfy && row.format === "json" ? (
        <div>
          <button type="button" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowPayload(!showPayload)}>
            <Braces className="size-3.5" aria-hidden />
            {showPayload ? "Hide" : "Show"} payload fields
          </button>
          {showPayload ? (
            <div className="mt-1 grid gap-2 lg:grid-cols-2">
              <ul className="space-y-0.5 text-xs">
                {FIELD_DOCS.map(([field, doc]) => (
                  <li key={field}>
                    <code>{field}</code> <span className="text-muted-foreground">: {doc}</span>
                  </li>
                ))}
                <li className="text-muted-foreground">Headers: X-Zipper-Event, and X-Zipper-Signature: sha256=… when a signing secret is set.</li>
              </ul>
              <pre className="max-h-64 overflow-auto rounded-md bg-muted/40 p-2 text-[11px] leading-snug">{JSON.stringify(SAMPLE_PAYLOAD, null, 2)}</pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {test.state === "ok" || test.state === "error" ? (
        <p role="status" className={cn("text-xs", test.state === "ok" ? "text-emerald-600" : "text-destructive")}>
          {test.state === "ok" ? "✓ " : "✗ "}
          {test.message}
        </p>
      ) : null}
    </div>
  );
}

function TokenSource({
  row,
  variables,
  onChange,
  children,
}: {
  row: ChannelRow;
  variables: string[];
  onChange: (next: ChannelRow) => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">Access token</span>
      <select
        className={SELECT}
        value={row.variable ? `var:${row.variable}` : "saved"}
        onChange={(event) => onChange({ ...row, variable: event.target.value.startsWith("var:") ? event.target.value.slice(4) : "" })}
        aria-label="Where the access token comes from"
      >
        <option value="saved">None, or a token saved here</option>
        {variables.map((name) => (
          <option key={name} value={`var:${name}`}>
            BB variable: ${name}
          </option>
        ))}
      </select>
      {row.variable ? (
        <span className="text-muted-foreground">
          BB fills in ${row.variable} itself: the message is sent from a short BB terminal on the box (or the BB server's machine).
          The value never passes through this plugin.
        </span>
      ) : (
        <div className="[&>label>span]:hidden">{children}</div>
      )}
    </div>
  );
}

function SecretField({
  row,
  label,
  placeholder,
  onChange,
}: {
  row: ChannelRow;
  label: string;
  placeholder: string;
  onChange: (next: ChannelRow) => void;
}) {
  const stored = row.stored && row.secret === "";
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <div className="flex gap-1">
        <Input
          type="password"
          autoComplete="off"
          value={row.secret ?? ""}
          onChange={(event) => onChange({ ...row, secret: event.target.value })}
          placeholder={row.secret === null ? "will be removed on save" : stored ? "saved: type to replace" : placeholder}
        />
        {row.stored && row.secret !== null ? (
          <Tip label={`Remove the saved ${label.toLowerCase()} on save`}>
            <Button type="button" size="icon" variant="ghost" className="size-9 shrink-0 text-muted-foreground" onClick={() => onChange({ ...row, secret: null })}>
              <X className="size-4" aria-hidden />
            </Button>
          </Tip>
        ) : null}
      </div>
    </label>
  );
}

export interface SummaryState {
  enabled: boolean;
  /** The prompt as edited; equal to the default unless changed. */
  prompt: string;
}

function SummaryControls({ value, rows, onChange }: { value: SummaryState; rows: ChannelRow[]; onChange: (next: SummaryState) => void }) {
  const [open, setOpen] = useState(false);
  const usable = rows.some((row) => row.events.includes("finished"));
  const customized = value.prompt.trim() !== DEFAULT_SUMMARY_PROMPT.trim();
  return (
    <div className="space-y-2 rounded-md border border-dashed border-border p-3">
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={value.enabled} onChange={(event) => onChange({ ...value, enabled: event.target.checked })} />
        <span>
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Sparkles className="size-3.5" aria-hidden />
            Add an AI catch-up summary to “Run finished”
          </span>
          <span className="block text-xs text-muted-foreground">
            When the run is done, the same agent (it has the whole run in context) is asked for a short structured summary: outcome, what
            happened, changes, what needs attention. It replaces the final reply in the message; the payload keeps both. Costs one short extra
            turn; the box is not paused until it is done.
          </span>
          {value.enabled && !usable ? (
            <span className="block text-xs text-amber-600">No channel sends “Run finished” yet, so no summary will be requested.</span>
          ) : null}
        </span>
      </label>
      {value.enabled ? (
        <div>
          <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={() => setOpen(!open)}>
            {open ? "Hide" : "Show"} the summary prompt{customized ? " (customized)" : ""}
          </button>
          {open ? (
            <div className="mt-1 space-y-1">
              <textarea
                className="min-h-56 w-full rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-xs"
                value={value.prompt}
                onChange={(event) => onChange({ ...value, prompt: event.target.value })}
                aria-label="Summary prompt"
              />
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span>Sent to the agent as a follow-up in the run's thread.</span>
                {customized ? (
                  <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => onChange({ ...value, prompt: DEFAULT_SUMMARY_PROMPT })}>
                    Reset to default
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function NotifySection({
  rows,
  profileName,
  onChange,
  summary,
  onSummaryChange,
}: {
  rows: ChannelRow[];
  profileName: string;
  onChange: (rows: ChannelRow[]) => void;
  summary: SummaryState;
  onSummaryChange: (next: SummaryState) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [variables, setVariables] = useState<string[]>([]);
  useEffect(() => {
    rpc.call("bb_variables_list").then((result) => setVariables(result.names), () => setVariables([]));
  }, [rpc]);
  return (
    <div className="flex flex-col gap-2">
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">No notifications. Add one to hear about runs on your phone or in a channel.</p> : null}
      {rows.map((row, index) => (
        <ChannelEditor
          key={row.id}
          row={row}
          profileName={profileName}
          variables={variables}
          onChange={(next) => onChange(rows.map((item, i) => (i === index ? next : item)))}
          onRemove={() => onChange(rows.filter((_, i) => i !== index))}
        />
      ))}
      <div className="flex flex-wrap gap-2">
        <Tip label="Push notifications to your phone or desktop with the free ntfy app">
          <Button type="button" size="sm" variant="outline" onClick={() => onChange([...rows, newChannel("ntfy")])}>
            <Plus className="size-3.5" aria-hidden />
            ntfy
          </Button>
        </Tip>
        <Tip label="POST to a URL: your own endpoint (JSON), Slack or Discord">
          <Button type="button" size="sm" variant="outline" onClick={() => onChange([...rows, newChannel("webhook")])}>
            <Plus className="size-3.5" aria-hidden />
            Webhook
          </Button>
        </Tip>
      </div>
      {rows.length > 0 ? <SummaryControls value={summary} rows={rows} onChange={onSummaryChange} /> : null}
    </div>
  );
}
