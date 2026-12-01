// "Automation profiles" panel: describe what an automation needs, let the
// plugin do what it can, and show what is left for the user.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useBbNavigate, useRealtime, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import {
  AlertTriangle,
  Check,
  CircleAlert,
  Copy,
  CircleCheck,
  ExternalLink,
  ListChecks,
  Loader2,
  Minus,
  Pencil,
  Plus,
  Rocket,
  Sparkles,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import type { BoxRowDto, PrepareJobDto, PreflightStepDto, ProfileDto, rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tip } from "@/components/ui/tip";
import { cn } from "@/lib/utils";
import { SchedulePicker, nextRuns, summarizeCron } from "./schedule";
import { HELP } from "./help";
import { NotifySection, fromStored, toStored, type ChannelRow, type SummaryState } from "./app-notify";
import { DEFAULT_SUMMARY_PROMPT } from "./summary-prompt";

const HARNESSES = [
  { id: "pi", label: "Pi (ships with ZipOS)" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "acp-cursor", label: "Cursor" },
];
const PROFILE_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CUSTOM = "__custom__";
const SELECT = "h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm";
const TEXTAREA =
  "rounded-md border border-input bg-transparent px-2 py-1.5 text-sm placeholder:text-muted-foreground";

type AfterRun = "keep" | "pause" | "restore";

interface TargetRow {
  projectId: string;
  box: string;
  newBoxName: string;
  afterRun: AfterRun;
  /** Wait before pausing, as typed (empty = right away). */
  delayValue: string;
  delayUnit: "minutes" | "hours";
}

function delayFromMinutes(minutes: number | undefined): { delayValue: string; delayUnit: "minutes" | "hours" } {
  if (!minutes) return { delayValue: "", delayUnit: "minutes" };
  return minutes % 60 === 0 ? { delayValue: String(minutes / 60), delayUnit: "hours" } : { delayValue: String(minutes), delayUnit: "minutes" };
}

function delayMinutes(row: TargetRow): number | null {
  const text = row.delayValue.trim();
  if (text === "") return 0;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  const minutes = Math.round(row.delayUnit === "hours" ? value * 60 : value);
  return minutes <= 7 * 24 * 60 ? minutes : null;
}

const AFTER_RUN_OPTIONS: { value: AfterRun; label: string; tip: string }[] = [
  { value: "keep", label: "keep on", tip: "Leave the box on after the run (the idle sweep may still pause it later)" },
  { value: "pause", label: "pause", tip: "Pause the box once the run's thread finishes; billing stops, files are kept" },
  {
    value: "restore",
    label: "pause if it was off",
    tip: "Pause the box after the run only if the run had to wake it; a box that was already on stays on",
  },
];

interface ToolRow {
  name: string;
  install: string;
}

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

function Field({ label, hint, info, children }: { label: string; hint?: ReactNode; info?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 text-sm">
      <span className="flex items-center gap-1 font-medium">
        {label}
        {info}
      </span>
      {children}
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

const STATUS_STYLE: Record<PreflightStepDto["status"], { Icon: typeof Check; tone: string; text: string }> = {
  ok: { Icon: Check, tone: "text-emerald-500", text: "Already in place" },
  done: { Icon: Sparkles, tone: "text-emerald-500", text: "Done for you" },
  needed: { Icon: CircleAlert, tone: "text-amber-500", text: "You need to do this" },
  warn: { Icon: AlertTriangle, tone: "text-amber-500", text: "Warning" },
  skipped: { Icon: Minus, tone: "text-muted-foreground", text: "Skipped" },
};

function StepRow({ step }: { step: PreflightStepDto }) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [error, setError] = useState<string | null>(null);
  const style = STATUS_STYLE[step.status];
  const openTerminal = async (hostId: string, command: string) => {
    try {
      const terminal = await sdk.terminals.create({
        cols: 120,
        rows: 32,
        scope: { kind: "host_path", hostId, cwd: null },
        start: { mode: "command", command: `bash -lc ${JSON.stringify(command)}` },
        title: command,
      });
      const shown = await navigate.experimental_openTerminal({ terminalId: terminal.id });
      if (!shown) setError("The terminal opened, but this view has no terminal panel. Find it under Terminals.");
    } catch (cause) {
      setError(message(cause));
    }
  };
  return (
    <li className="flex items-start gap-3 py-2.5 text-sm">
      <Tip label={style.text} side="left">
        <span className="mt-0.5 inline-flex">
          <style.Icon className={cn("size-4 shrink-0", style.tone)} aria-hidden />
        </span>
      </Tip>
      <div className="min-w-0 flex-1">
        <div className="font-medium">{step.label}</div>
        <div className="text-xs text-muted-foreground">{step.detail}</div>
        {step.status === "needed" && step.todo ? <div className="mt-1 text-xs">{step.todo}</div> : null}
        {error ? <div className="mt-1 text-xs text-destructive">{error}</div> : null}
      </div>
      <div className="flex shrink-0 gap-1">
        {step.status === "needed" && step.action?.kind === "terminal" ? (
          <Tip label={`Open a BB terminal on the box running: ${step.action.command}`}>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (step.action?.kind === "terminal") void openTerminal(step.action.hostId, step.action.command);
              }}
            >
              <SquareTerminal className="size-3.5" aria-hidden />
              Open terminal
            </Button>
          </Tip>
        ) : null}
        {step.status === "needed" && step.url ? (
          <Tip label="Open this box in the Zipbox web UI (new tab)">
            <Button size="sm" variant="outline" onClick={() => window.open(step.url, "_blank", "noopener")}>
              <ExternalLink className="size-3.5" aria-hidden />
              Open box
            </Button>
          </Tip>
        ) : null}
      </div>
    </li>
  );
}

function JobView({ job }: { job: PrepareJobDto }) {
  if (job.status === "running") {
    return (
      <div role="status" className="rounded-lg border border-border bg-card p-4 text-sm">
        <div className="flex items-center gap-2 font-medium">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Preparing the box… this can take a few minutes when tools are installed.
        </div>
        <ul className="mt-2 space-y-0.5 font-mono text-xs text-muted-foreground">
          {job.progress.length === 0 ? <li>Starting…</li> : null}
          {job.progress.slice(-12).map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      </div>
    );
  }
  if (job.status === "failed") {
    return (
      <p role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm text-destructive">
        Prepare failed: {job.error}
      </p>
    );
  }
  if (job.reports.length === 0) return null;
  const multi = job.reports.length > 1;
  const readyCount = job.reports.filter((report) => report.ready).length;
  return (
    <div className="space-y-2" role="status">
      {multi ? (
        <div className="flex items-center gap-2 text-sm font-medium">
          {job.ready ? (
            <CircleCheck className="size-4 text-emerald-500" aria-hidden />
          ) : (
            <CircleAlert className="size-4 text-amber-500" aria-hidden />
          )}
          {job.ready ? `All ${job.reports.length} targets are ready` : `${readyCount} of ${job.reports.length} targets ready`}
        </div>
      ) : null}
      {job.reports.map((report, index) => (
        <ReportCard key={`${report.box}-${index}`} report={report} />
      ))}
      {job.note ? <p className="text-sm">{job.note}</p> : null}
    </div>
  );
}

function ReportCard({ report }: { report: PrepareJobDto["reports"][number] }) {
  const needed = report.steps.filter((step) => step.status === "needed");
  const rest = report.steps.filter((step) => step.status !== "needed");
  return (
    <div className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
        {report.ready ? (
          <CircleCheck className="size-4 text-emerald-500" aria-hidden />
        ) : (
          <CircleAlert className="size-4 text-amber-500" aria-hidden />
        )}
        {report.ready
          ? "Ready to run"
          : `${needed.length} thing${needed.length === 1 ? "" : "s"} to do before this can run`}
        {report.box ? (
          report.boxUrl ? (
            <a
              className="font-normal text-muted-foreground underline-offset-2 hover:underline"
              href={report.boxUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              · box {report.box}
            </a>
          ) : (
            <span className="font-normal text-muted-foreground">· box {report.box}</span>
          )
        ) : null}
      </div>
      {needed.length > 0 ? (
        <ul className="mt-1 divide-y divide-border">
          {needed.map((step) => (
            <StepRow key={step.id} step={step} />
          ))}
        </ul>
      ) : null}
      <details className="mt-2 text-sm" open={needed.length === 0 && rest.length < 6}>
        <summary className="cursor-pointer text-muted-foreground">
          {rest.filter((step) => step.status === "done").length} done for you,{" "}
          {rest.filter((step) => step.status === "ok").length} already in place
        </summary>
        <ul className="divide-y divide-border">
          {rest.map((step) => (
            <StepRow key={step.id} step={step} />
          ))}
        </ul>
      </details>
    </div>
  );
}

/** Shell forms an agent may meet in a prompt, explained in plain words. */
function explainExpansion(expr: string): { name: string; meaning: string } | null {
  const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+=?])(.*))?\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(expr);
  if (match === null) return null;
  const name = match[1] ?? match[4] ?? "";
  const op = match[2];
  const word = match[3] ?? "";
  switch (op) {
    case undefined:
      return { name, meaning: `the value of ${name} (the agent sees it if it prints this)` };
    case ":+":
    case "+":
      return { name, meaning: `"${word}" if ${name} is set, otherwise nothing. Checks the key exists without showing its value` };
    case ":-":
    case "-":
      return { name, meaning: `the value of ${name}, or "${word}" if it is not set` };
    case ":=":
    case "=":
      return { name, meaning: `the value of ${name}; sets it to "${word}" first if it is not set` };
    case ":?":
    case "?":
      return { name, meaning: `the value of ${name}; the command fails with "${word || "not set"}" if it is not set` };
    default:
      return null;
  }
}

function PromptVariables({ prompt, secrets }: { prompt: string; secrets: string[] }) {
  const used = useMemo(() => {
    const found: { expr: string; name: string; meaning: string }[] = [];
    for (const m of prompt.matchAll(/\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*/g)) {
      const explained = explainExpansion(m[0]);
      if (explained && !found.some((item) => item.expr === m[0])) found.push({ expr: m[0], ...explained });
    }
    return found;
  }, [prompt]);
  const declared = secrets.filter((name) => ENV_PATTERN.test(name));
  if (declared.length === 0 && used.length === 0) {
    return (
      <span className="text-xs text-muted-foreground">
        Keys you add above become environment variables on the box (for example <code>$TAVILY_API_KEY</code>).
      </span>
    );
  }
  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2 text-xs">
      <p className="text-muted-foreground">
        The prompt is sent to the agent as written; BB does not fill variables in. They take effect when the agent
        runs a shell command that contains them, on the box, where these keys are set.
      </p>
      {declared.length > 0 ? (
        <div>
          <div className="font-medium">Available on the box</div>
          <ul className="mt-0.5 space-y-0.5">
            {declared.map((name) => (
              <li key={name}>
                <code>${name}</code> — your key from the list above (stored in Zipbox, value never shown here)
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {used.length > 0 ? (
        <div>
          <div className="font-medium">Used in this prompt</div>
          <ul className="mt-0.5 space-y-0.5">
            {used.map((item) => (
              <li key={item.expr} className={cn(!declared.includes(item.name) && "text-amber-600")}>
                <code>{item.expr}</code> — {item.meaning}
                {!declared.includes(item.name) ? ` (${item.name} is not in your keys list)` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function ModelPicker({
  providerId,
  box,
  value,
  onChange,
}: {
  providerId: string;
  box: string;
  value: string;
  onChange: (model: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [models, setModels] = useState<{ id: string; label: string; isDefault: boolean }[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setModels(null);
    rpc.call("models_list", { providerId, ...(box ? { box } : {}) }).then(
      (result) => {
        if (cancelled) return;
        setModels(result.models);
        setNote(result.note);
      },
      (cause) => {
        if (cancelled) return;
        setModels([]);
        setNote(message(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, providerId, box]);
  const known = models?.some((model) => model.id === value) ?? false;
  const showCustom = custom || (value !== "" && models !== null && !known);
  const fallback = models?.find((model) => model.isDefault);
  return (
    <div className="flex flex-col gap-1">
      <select
        className={SELECT}
        value={showCustom ? CUSTOM : value}
        disabled={models === null}
        onChange={(event) => {
          if (event.target.value === CUSTOM) {
            setCustom(true);
            onChange("");
          } else {
            setCustom(false);
            onChange(event.target.value);
          }
        }}
      >
        <option value="">
          {models === null ? "Loading models…" : `Harness default${fallback ? ` (${fallback.label})` : ""}`}
        </option>
        {(models ?? []).map((model) => (
          <option key={model.id} value={model.id}>
            {model.label} — {model.id}
          </option>
        ))}
        <option value={CUSTOM}>Custom…</option>
      </select>
      {showCustom ? (
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value.trim())}
          placeholder={providerId === "claude-code" ? "e.g. claude-sonnet-5-5" : providerId === "codex" ? "e.g. gpt-5.5" : "model id, e.g. openai/gpt-5.5"}
        />
      ) : null}
      {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
    </div>
  );
}

function RowRemove({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Tip label={label}>
      <Button type="button" size="icon" variant="ghost" className="size-9 shrink-0 text-muted-foreground hover:text-destructive" onClick={onClick}>
        <X className="size-4" aria-hidden />
      </Button>
    </Tip>
  );
}

export function AutomationsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [profiles, setProfiles] = useState<ProfileDto[] | null>(null);
  const [projects, setProjects] = useState<{ id: string; name: string; remote: string | null }[]>([]);
  const [boxes, setBoxes] = useState<BoxRowDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<PrepareJobDto | null>(null);
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** A just-duplicated profile that has not been prepared yet; renaming it replaces it. */
  const [freshCopy, setFreshCopy] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  /** box "__new__" means create one named newBoxName (needs the user's OK). */
  const [targets, setTargets] = useState<TargetRow[]>([{ projectId: "", box: "", newBoxName: "", afterRun: "keep", delayValue: "", delayUnit: "minutes" }]);
  const [providerId, setProviderId] = useState("pi");
  const [model, setModel] = useState("");
  const [permissions, setPermissions] = useState<"" | "skip" | "settings">("");
  const [tools, setTools] = useState<ToolRow[]>([]);
  const [secrets, setSecrets] = useState<string[]>([]);
  const [prompt, setPrompt] = useState("");
  const [notifyRows, setNotifyRows] = useState<ChannelRow[]>([]);
  const [summary, setSummary] = useState<SummaryState>({ enabled: false, prompt: DEFAULT_SUMMARY_PROMPT });
  const [cron, setCron] = useState("");
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);

  const refetch = useCallback(() => {
    rpc.call("profiles_list").then((result) => setProfiles(result.profiles), (cause) => setError(message(cause)));
  }, [rpc]);
  useEffect(() => {
    refetch();
    rpc.call("projects_list").then((result) => {
      setProjects(result.projects);
      const first = result.projects.find((p) => p.remote)?.id ?? "";
      setTargets((rows) => (rows.length === 1 && !rows[0]!.projectId ? [{ ...rows[0]!, projectId: first }] : rows));
    }, (cause) => setError(message(cause)));
    rpc.call("boxes_list").then((result) => setBoxes(result.boxes), () => setBoxes([]));
  }, [rpc, refetch]);

  const pollJob = useCallback(
    (jobId: string) => {
      rpc.call("prepare_job", { jobId }).then(
        (next) => {
          setJob(next);
          if (next.status !== "running") refetch();
        },
        (cause) => setError(message(cause)),
      );
    },
    [rpc, refetch],
  );
  useRealtime("prepare-progress", (payload) => {
    const jobId = (payload as { jobId?: string } | null)?.jobId;
    if (jobId && job?.id === jobId) pollJob(jobId);
  });

  const load = (profile: ProfileDto) => {
    setName(profile.name);
    setDescription(profile.description ?? "");
    const loaded = profile.targets && profile.targets.length > 0 ? profile.targets : profile.box ? [{ projectId: profile.projectId, box: profile.box }] : [];
    setTargets(
      loaded.length > 0
        ? loaded.map((target) => {
            const exists = boxes.some((row) => row.name === target.box);
            return {
              projectId: target.projectId,
              box: exists ? target.box : "__new__",
              newBoxName: exists ? "" : target.box,
              afterRun: target.afterRun ?? "keep",
              ...delayFromMinutes(target.pauseDelayMinutes),
            };
          })
        : [{ projectId: "", box: "", newBoxName: "", afterRun: "keep", delayValue: "", delayUnit: "minutes" }],
    );
    setProviderId(profile.providerId);
    setModel(profile.model ?? "");
    setPermissions(profile.permissions ?? "");
    setTools(profile.tools.map((tool) => ({ name: tool.name, install: tool.install ?? "" })));
    setSecrets(profile.secrets);
    setPrompt(profile.prompt ?? "");
    setNotifyRows((profile.notify ?? []).map(fromStored));
    setSummary({ enabled: profile.summary?.enabled ?? false, prompt: profile.summary?.prompt ?? DEFAULT_SUMMARY_PROMPT });
    setCron(profile.automation?.cron ?? "");
    setTimezone(profile.automation?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
    setJob(null);
    setNotice(null);
    setFreshCopy(null);
  };

  const duplicate = (profile: ProfileDto) => {
    setError(null);
    rpc.call("profile_duplicate", { name: profile.name }).then(
      ({ profile: copy }) => {
        refetch();
        load(copy);
        setFreshCopy(copy.name);
        // The copy has no automation; offer the source's schedule so booking one is a click away.
        if (profile.automation) {
          setCron(profile.automation.cron);
          setTimezone(profile.automation.timezone);
        }
        setNotice(`Created ${copy.name} from ${profile.name}. Rename it or change anything below, then Prepare.`);
        formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      },
      (cause) => setError(message(cause)),
    );
  };

  const start = (checkOnly: boolean) => (event?: FormEvent) => {
    event?.preventDefault();
    setError(null);
    if (!PROFILE_PATTERN.test(name)) {
      setError("Profile names use lowercase letters, digits and hyphens.");
      return;
    }
    const badDelay = targets.findIndex((target) => target.afterRun !== "keep" && delayMinutes(target) === null);
    if (badDelay !== -1) {
      setError(`Target ${badDelay + 1}: the wait before pausing must be a number (at most 7 days).`);
      return;
    }
    const resolved = targets.map((target) => ({
      afterRun: target.afterRun,
      pauseDelayMinutes: target.afterRun === "keep" ? 0 : (delayMinutes(target) ?? 0),
      projectId: target.projectId,
      box: target.box === "__new__" ? target.newBoxName.trim() : target.box,
      creating: target.box === "__new__",
    }));
    const incomplete = resolved.findIndex((target) => !target.projectId || !target.box);
    if (incomplete !== -1) {
      setError(`Target ${incomplete + 1}: pick a project and a box (or New box with a name).`);
      return;
    }
    const newBoxes = resolved.filter((target) => target.creating).map((target) => target.box);
    const cleanSecrets = secrets.map((secret) => secret.trim()).filter(Boolean);
    const badSecret = cleanSecrets.find((secret) => !ENV_PATTERN.test(secret));
    if (badSecret) {
      setError(`"${badSecret}" is not a valid variable name (letters, digits and _, not starting with a digit).`);
      return;
    }
    const cleanTools = tools.filter((tool) => tool.name.trim());
    if (!permissions && !checkOnly) {
      setError("Choose how permission prompts are handled during unattended runs.");
      return;
    }
    if (cron) {
      try {
        nextRuns(cron, timezone, 1);
      } catch (cause) {
        setError(`Schedule: ${message(cause)}`);
        return;
      }
    }
    const storedChannels = notifyRows.map(toStored);
    const badChannel = storedChannels.findIndex((channel) => typeof channel === "string");
    if (badChannel !== -1) {
      setError(`Notification ${badChannel + 1}: ${storedChannels[badChannel]}.`);
      return;
    }
    const notifySecrets: Record<string, string | null> = {};
    for (const row of notifyRows) {
      if (row.secret === null) notifySecrets[row.id] = null;
      else if (row.secret) notifySecrets[row.id] = row.secret;
    }
    if (cron && !prompt.trim()) {
      setError("A schedule needs a prompt for each run.");
      return;
    }
    if (
      newBoxes.length > 0 &&
      !checkOnly &&
      !window.confirm(
        `Create ${newBoxes.length === 1 ? "a new Zipbox box" : `${newBoxes.length} new Zipbox boxes`} (${newBoxes.join(", ")})? Each uses one of your Zipbox box names, which stays used even if the box is deleted later.`,
      )
    ) {
      return;
    }
    setStarting(true);
    rpc
      .call("prepare_start", {
        name,
        description: description.trim(),
        targets: resolved.map((target) => ({
          projectId: target.projectId,
          box: target.box,
          afterRun: target.afterRun,
          pauseDelayMinutes: target.pauseDelayMinutes,
        })),
        createBox: newBoxes.length > 0 && !checkOnly,
        providerId,
        ...(model ? { model } : {}),
        ...(permissions ? { permissions } : {}),
        tools: cleanTools.map((tool) => (tool.install.trim() ? `${tool.name.trim()}=${tool.install.trim()}` : tool.name.trim())),
        secrets: cleanSecrets,
        notify: storedChannels.filter((channel): channel is Exclude<(typeof storedChannels)[number], string> => typeof channel !== "string"),
        ...(Object.keys(notifySecrets).length ? { notifySecrets } : {}),
        summary: {
          enabled: summary.enabled,
          ...(summary.prompt.trim() !== DEFAULT_SUMMARY_PROMPT.trim() && summary.prompt.trim() ? { prompt: summary.prompt.trim() } : {}),
        },
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        cron: cron.trim(),
        ...(cron.trim() ? { timezone } : {}),
        checkOnly,
      })
      .then(
        ({ jobId }) => {
          // A fresh copy saved under a new name replaces the auto-named copy.
          if (!checkOnly && freshCopy && freshCopy !== name) {
            const stale = freshCopy;
            rpc.call("profile_delete", { name: stale }).then(refetch, () => undefined);
          }
          if (!checkOnly) setFreshCopy(null);
          setJob({ id: jobId, status: "running", progress: [], reports: [], ready: null, note: "", error: null });
          pollJob(jobId);
        },
        (cause) => setError(message(cause)),
      )
      .finally(() => setStarting(false));
  };

  const running = starting || job?.status === "running";
  const namedBoxes = boxes.filter((row) => row.name);
  const selectedBox = targets[0] && targets[0].box !== "__new__" ? targets[0].box : "";

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Describe what an automation needs. <strong>Prepare</strong> does everything it can on the box now (wake or adopt
        it, clone the project, install the harness and tools, pick up keys Zipbox already has) and lists only what is
        left for you. With a schedule, the automation is booked and stays paused until that list is done.
      </p>

      {profiles && profiles.length > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
          {profiles.map((profile) => (
            <li key={profile.name} className="flex items-center gap-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{profile.name}</span>
                  {profile.targets && profile.targets.length > 1 ? (
                    <span className="rounded border border-border px-1.5 text-xs text-muted-foreground">
                      {profile.targets.length} targets
                    </span>
                  ) : null}
                  {profile.automation ? (
                    <span className="rounded border border-border px-1.5 text-xs text-muted-foreground">
                      {summarizeCron(profile.automation.cron)}
                    </span>
                  ) : null}
                </div>
                <Tip
                  side="bottom"
                  label={`${(profile.targets && profile.targets.length > 0 ? profile.targets : [{ projectId: profile.projectId, box: profile.box ?? "—" }]).map((target) => `${projects.find((project) => project.id === target.projectId)?.name ?? target.projectId} on ${target.box}`).join(", ")} · ${profile.providerId}${profile.permissions ? ` · permissions: ${profile.permissions}` : " · permissions not chosen"}${profile.tools.length ? ` · tools ${profile.tools.map((tool) => tool.name).join(", ")}` : ""}${profile.secrets.length ? ` · keys ${profile.secrets.join(", ")}` : ""}${profile.automation ? ` · ${profile.automation.cron} (${profile.automation.timezone})` : " · not scheduled"}`}
                >
                  <span className={cn("block truncate text-xs", profile.description ? "text-muted-foreground" : "italic text-muted-foreground/70")}>
                    {profile.description || "No description. Edit to add one"}
                  </span>
                </Tip>
              </div>
              <Tip label={`Load ${profile.name} into the form below to check or change it`}>
                <Button size="sm" variant="outline" onClick={() => load(profile)}>
                  <Pencil className="size-3.5" aria-hidden />
                  Edit
                </Button>
              </Tip>
              <Tip label={`Copy ${profile.name} into a new profile and open it below (the automation is not copied)`}>
                <Button size="sm" variant="ghost" onClick={() => duplicate(profile)}>
                  <Copy className="size-3.5" aria-hidden />
                </Button>
              </Tip>
              <Tip label={`Delete profile ${profile.name} (its automation and box are left alone)`}>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => {
                    if (window.confirm(`Delete profile ${profile.name}? Its automation and box are left alone.`)) {
                      rpc.call("profile_delete", { name: profile.name }).then(refetch, (cause) => setError(message(cause)));
                    }
                  }}
                >
                  <Trash2 className="size-3.5" aria-hidden />
                </Button>
              </Tip>
            </li>
          ))}
        </ul>
      ) : null}

      {notice ? (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <form ref={formRef} onSubmit={start(false)} className="grid gap-4 rounded-lg border border-border p-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Field info={HELP.description} label="Description" hint="What this automation is for. Shown under its name in the list">
            <Input
              value={description}
              maxLength={500}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="e.g. Every morning, summarize new errors in the logs and open an issue for each"
            />
          </Field>
        </div>
        <Field info={HELP.profileName} label="Profile name" hint="Lowercase letters, digits and hyphens">
          <Input value={name} onChange={(event) => setName(event.target.value.toLowerCase())} placeholder="e.g. nightly-report" />
        </Field>
        <Field info={HELP.harness} label="Harness" hint="The agent that runs each turn">
          <select className={SELECT} value={providerId} onChange={(event) => { setProviderId(event.target.value); setModel(""); }}>
            {HARNESSES.map((harness) => (
              <option key={harness.id} value={harness.id}>
                {harness.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="sm:col-span-2">
          <Field
            info={HELP.targets}
            label="Targets: where it runs"
            hint="Each target is a project on a box. Every run checks and starts the job on all of them, e.g. the same update check on two servers. Projects need a git remote so they can be cloned onto the box. 'After run' is per box: pause it when the run finishes, or only if the run had to wake it"
          >
            <div className="flex flex-col gap-2">
              {targets.map((target, index) => (
                <div key={index} className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 p-2">
                  <select
                    className={cn(SELECT, "min-w-40 flex-1")}
                    value={target.projectId}
                    aria-label={`Target ${index + 1} project`}
                    onChange={(event) => setTargets(targets.map((row, i) => (i === index ? { ...row, projectId: event.target.value } : row)))}
                  >
                    <option value="" disabled>
                      Choose a project…
                    </option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id} disabled={!project.remote}>
                        {project.name}
                        {project.remote ? "" : " (no git remote)"}
                      </option>
                    ))}
                  </select>
                  <select
                    className={cn(SELECT, "min-w-40 flex-1")}
                    value={target.box}
                    aria-label={`Target ${index + 1} box`}
                    onChange={(event) => setTargets(targets.map((row, i) => (i === index ? { ...row, box: event.target.value } : row)))}
                  >
                    <option value="" disabled>
                      Choose a box…
                    </option>
                    {namedBoxes.map((row) => (
                      <option key={row.id} value={row.name ?? ""}>
                        {row.name} ({row.status}, {row.tier}){row.machine ? "" : " · not in BB yet"}
                      </option>
                    ))}
                    <option value="__new__">New box… (uses a box name)</option>
                  </select>
                  {target.box === "__new__" ? (
                    <Input
                      className="sm:flex-1"
                      value={target.newBoxName}
                      aria-label={`Target ${index + 1} new box name`}
                      onChange={(event) =>
                        setTargets(targets.map((row, i) => (i === index ? { ...row, newBoxName: event.target.value.toLowerCase() } : row)))
                      }
                      placeholder="new box name, e.g. nightly-runner"
                    />
                  ) : null}
                  <Tip label={AFTER_RUN_OPTIONS.find((option) => option.value === target.afterRun)?.tip ?? "After each run"}>
                    <div className="flex items-center gap-1 text-sm">
                    <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-muted-foreground">after run{index === 0 ? HELP.afterRun : null}</span>
                    <select
                      className={SELECT}
                      value={target.afterRun}
                      aria-label={`Target ${index + 1}: after each run`}
                      onChange={(event) =>
                        setTargets(targets.map((row, i) => (i === index ? { ...row, afterRun: event.target.value as AfterRun } : row)))
                      }
                    >
                      {AFTER_RUN_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    </div>
                  </Tip>
                  {target.afterRun !== "keep" ? (
                    <Tip label="How long to wait after the run finishes before pausing. Empty or 0 pauses right away">
                      <div className="flex items-center gap-1 text-sm">
                        <span className="whitespace-nowrap text-muted-foreground">wait</span>
                        <Input
                          className="w-16"
                          inputMode="numeric"
                          value={target.delayValue}
                          aria-label={`Target ${index + 1}: wait before pausing`}
                          onChange={(event) =>
                            setTargets(targets.map((row, i) => (i === index ? { ...row, delayValue: event.target.value.replace(/[^0-9.]/g, "") } : row)))
                          }
                          placeholder="0"
                        />
                        <select
                          className={SELECT}
                          value={target.delayUnit}
                          aria-label={`Target ${index + 1}: wait unit`}
                          onChange={(event) =>
                            setTargets(targets.map((row, i) => (i === index ? { ...row, delayUnit: event.target.value as "minutes" | "hours" } : row)))
                          }
                        >
                          <option value="minutes">min</option>
                          <option value="hours">hours</option>
                        </select>
                      </div>
                    </Tip>
                  ) : null}
                  {targets.length > 1 ? (
                    <RowRemove label={`Remove target ${index + 1}`} onClick={() => setTargets(targets.filter((_, i) => i !== index))} />
                  ) : null}
                </div>
              ))}
              <div>
                <Tip label="Run the same job on another project or box as well">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      setTargets([
                        ...targets,
                        {
                          projectId: targets[targets.length - 1]?.projectId ?? "",
                          box: "",
                          newBoxName: "",
                          afterRun: targets[targets.length - 1]?.afterRun ?? "keep",
                          delayValue: targets[targets.length - 1]?.delayValue ?? "",
                          delayUnit: targets[targets.length - 1]?.delayUnit ?? "minutes",
                        },
                      ])
                    }
                  >
                    <Plus className="size-3.5" aria-hidden />
                    Add target
                  </Button>
                </Tip>
              </div>
            </div>
          </Field>
        </div>
        <Field info={HELP.model} label="Model" hint="Leave on the harness default unless the job needs a specific model">
          <ModelPicker providerId={providerId} box={selectedBox} value={model} onChange={setModel} />
        </Field>
        <div className="sm:col-span-2">
          <Field info={HELP.schedule} label="Schedule" hint="When the automation runs. Choose No schedule to only prepare the box">
            <SchedulePicker value={cron} onChange={setCron} timezone={timezone} onTimezoneChange={setTimezone} />
          </Field>
        </div>
        <div className="sm:col-span-2">
          <Field info={HELP.tools} label="CLI tools the job uses" hint="Checked on the box; missing ones are installed. Leave the install command empty to use a built-in recipe">
            <div className="flex flex-col gap-2">
              {tools.map((tool, index) => (
                <div key={index} className="flex gap-2">
                  <Input
                    className="w-40 font-mono"
                    value={tool.name}
                    onChange={(event) => setTools(tools.map((row, i) => (i === index ? { ...row, name: event.target.value.trim() } : row)))}
                    placeholder="command, e.g. jq"
                    aria-label={`Tool ${index + 1} command`}
                  />
                  <Input
                    className="flex-1 font-mono"
                    value={tool.install}
                    onChange={(event) => setTools(tools.map((row, i) => (i === index ? { ...row, install: event.target.value } : row)))}
                    placeholder="install command (optional), e.g. apt-get install -y jq"
                    aria-label={`Tool ${index + 1} install command`}
                  />
                  <RowRemove label={`Remove ${tool.name || "this tool"}`} onClick={() => setTools(tools.filter((_, i) => i !== index))} />
                </div>
              ))}
              <div>
                <Tip label="Add a CLI tool the job needs on the box">
                  <Button type="button" size="sm" variant="outline" onClick={() => setTools([...tools, { name: "", install: "" }])}>
                    <Plus className="size-3.5" aria-hidden />
                    Add tool
                  </Button>
                </Tip>
              </div>
            </div>
          </Field>
        </div>

        <div className="sm:col-span-2">
          <Field
            info={HELP.keys}
            label="Keys (environment variables) the job reads"
            hint="Missing ones open Zipbox's own key form; values never pass through BB"
          >
            <div className="flex flex-col gap-2">
              {secrets.map((secret, index) => (
                <div key={index} className="flex gap-2">
                  <Input
                    className={cn("flex-1 font-mono", secret && !ENV_PATTERN.test(secret) && "border-destructive")}
                    value={secret}
                    onChange={(event) =>
                      setSecrets(secrets.map((row, i) => (i === index ? event.target.value.trim().toUpperCase() : row)))
                    }
                    placeholder="VARIABLE_NAME, e.g. TAVILY_API_KEY"
                    aria-label={`Key ${index + 1} name`}
                  />
                  <RowRemove label={`Remove ${secret || "this key"}`} onClick={() => setSecrets(secrets.filter((_, i) => i !== index))} />
                </div>
              ))}
              <div>
                <Tip label="Add an environment variable the job needs (its value is collected by Zipbox)">
                  <Button type="button" size="sm" variant="outline" onClick={() => setSecrets([...secrets, ""])}>
                    <Plus className="size-3.5" aria-hidden />
                    Add key
                  </Button>
                </Tip>
              </div>
            </div>
          </Field>
        </div>

        <div className="sm:col-span-2">
          <Field
            info={HELP.permissions}
            label="Permission prompts during unattended runs"
            hint="Nobody is there to approve a prompt, so a run that hits one stops. Prepare reports what is missing for the option you pick."
          >
            <div className="flex flex-col gap-2 pt-1" role="radiogroup">
              <label className="flex items-start gap-2 text-sm">
                <input type="radio" name="permissions" checked={permissions === "skip"} onChange={() => setPermissions("skip")} className="mt-1" />
                <span>
                  <span className="font-medium">Skip permissions (dangerous)</span>
                  <span className="block text-xs text-muted-foreground">
                    The agent can do anything on the box without asking. Claude Code needs a person to accept its warning once on the box
                    (<code>IS_SANDBOX=1 claude --dangerously-skip-permissions</code>); prepare checks for it.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input type="radio" name="permissions" checked={permissions === "settings"} onChange={() => setPermissions("settings")} className="mt-1" />
                <span>
                  <span className="font-medium">Only what settings allow</span>
                  <span className="block text-xs text-muted-foreground">
                    The agent may only do what its settings allow (for Claude Code: <code>permissions.allow</code> in the project's
                    .claude/settings.json or ~/.claude/settings.json). Prepare shows how many rules it found.
                  </span>
                </span>
              </label>
            </div>
          </Field>
        </div>

        <div className="sm:col-span-2">
          <Field info={HELP.prompt} label="Prompt for each run" hint={<PromptVariables prompt={prompt} secrets={secrets} />}>
            <textarea
              className={cn(TEXTAREA, "min-h-24")}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="e.g. Summarize yesterday's errors from the logs and open an issue if any are new."
            />
          </Field>
        </div>

        <div className="sm:col-span-2">
          <Field info={HELP.notify} label="Notify" hint="Messages for this profile's runs. Tokens and secrets are saved with Prepare and never shown again">
            <NotifySection rows={notifyRows} profileName={name} onChange={setNotifyRows} summary={summary} onSummaryChange={setSummary} />
          </Field>
        </div>

        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <Tip label={cron.trim() ? "Get the box ready now and book the automation (paused until ready)" : "Get the box ready now: installs and checks everything it can"}>
            <Button type="submit" disabled={running}>
              {running ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Rocket className="size-4" aria-hidden />}
              {cron.trim() ? "Prepare & schedule" : "Prepare"}
            </Button>
          </Tip>
          <span className="self-center">{HELP.prepare}</span>
          <Tip label="Only report what is missing; changes nothing on the box">
            <Button type="button" variant="outline" disabled={running} onClick={start(true)}>
              <ListChecks className="size-4" aria-hidden />
              Check only
            </Button>
          </Tip>
        </div>
      </form>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {job ? <JobView job={job} /> : null}
    </div>
  );
}
