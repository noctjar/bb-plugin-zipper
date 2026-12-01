// Zipper frontend: the Zipper page in the sidebar and the inputs
// control shown when a Zipbox machine is created (new box or existing box).
import { useCallback, useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type PluginMachineProviderInputsProps,
} from "@get-bb/plugin-sdk/app";
import type { BoxRowDto, rpcContract } from "./server";
import { AutomationsSection } from "./src/app-automations";
import { Button } from "@/components/ui/button";
import { ExternalLink, Pause, Play, Plus, RotateCw, Trash2 } from "lucide-react";
import { Tip } from "@/components/ui/tip";
import { HELP } from "./src/help";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const TIERS = ["xs", "s", "m", "l", "xl", "xxl"] as const;
const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
type Action = "pause" | "resume" | "restart" | "wake" | "delete";

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function useBoxes() {
  const rpc = useRpc<typeof rpcContract>();
  const [boxes, setBoxes] = useState<BoxRowDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("boxes_list").then(
      (result) => {
        setBoxes(result.boxes);
        setError(null);
      },
      (cause) => setError(message(cause)),
    );
  }, [rpc]);
  useEffect(() => {
    refetch();
    const timer = setInterval(refetch, 15_000);
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime("boxes-changed", refetch);
  return { rpc, boxes, error, setError, refetch };
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function StatusDot({ status }: { status: string }) {
  const tone =
    status === "running"
      ? "bg-emerald-500"
      : status === "paused"
        ? "bg-muted-foreground"
        : "bg-amber-500";
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", tone)} aria-hidden />;
}

function BoxRow({
  box,
  busy,
  onAction,
  onAdopt,
}: {
  box: BoxRowDto;
  busy: boolean;
  onAction: (action: Action) => void;
  onAdopt: () => void;
}) {
  const label = box.name ?? box.id;
  const running = box.status === "running";
  const paused = box.status === "paused";
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 text-sm">
      <StatusDot status={box.status} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium">{label}</span>
          <span className="rounded border border-border px-1.5 text-xs text-muted-foreground">
            {box.tier ?? "?"}
          </span>
        </div>
        <div className="mt-0.5 truncate text-xs text-muted-foreground">
          {box.phase ?? box.status}
          {running && box.cpuPct !== null
            ? ` · cpu ${Math.round(box.cpuPct)}% · mem ${Math.round(box.memPct ?? 0)}%`
            : ""}
          {" · "}
          {box.machine
            ? `BB machine ${box.machine.phase === "active" ? box.machine.status : box.machine.phase}${box.machine.adopted ? " (adopted)" : ""}`
            : "not in BB"}
        </div>
      </div>
      <div className="flex items-center gap-1">
        {box.machine === null ? (
          <Tip label="Make this box a BB machine: installs the BB daemon so threads can run on it">
            <Button size="sm" variant="outline" disabled={busy} onClick={onAdopt}>
              <Plus className="size-3.5" aria-hidden />
              Use in BB
            </Button>
          </Tip>
        ) : null}
        {paused || box.status === "stopping" ? (
          <Tip label="Resume the box (billing restarts)">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction("resume")}>
              <Play className="size-3.5" aria-hidden />
              Resume
            </Button>
          </Tip>
        ) : (
          <Tip label="Pause the box: stops billing; files are kept. For a BB machine, BB first lets running threads, setup scripts and terminals finish (up to 5 min)">
            <Button size="sm" variant="outline" disabled={busy || !running} onClick={() => onAction("pause")}>
              <Pause className="size-3.5" aria-hidden />
              Pause
            </Button>
          </Tip>
        )}
        <Tip label={`Open ${label} in Zipbox (new tab)`}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => window.open(`https://zipbox.ai/os/${encodeURIComponent(box.id)}`, "_blank", "noopener")}
          >
            <ExternalLink className="size-3.5" aria-hidden />
          </Button>
        </Tip>
        <Tip label={running ? `Restart ${label}: hard reboot, files are kept` : "Restart (only while running)"}>
          <Button size="sm" variant="ghost" disabled={busy || !running} onClick={() => onAction("restart")}>
            <RotateCw className="size-3.5" aria-hidden />
          </Button>
        </Tip>
        <Tip label={`Delete ${label} (recoverable for 30 days; its name stays used)`}>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            className="text-muted-foreground hover:text-destructive"
            onClick={() => onAction("delete")}
          >
            <Trash2 className="size-3.5" aria-hidden />
          </Button>
        </Tip>
      </div>
    </li>
  );
}

function TierSelect({
  value,
  onChange,
  id,
}: {
  value: string;
  onChange: (tier: string) => void;
  id?: string;
}) {
  return (
    <select
      id={id}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-label="Tier"
      className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
    >
      {TIERS.map((tier) => (
        <option key={tier} value={tier}>
          {tier}
        </option>
      ))}
    </select>
  );
}

function BoxesSection() {
  const { rpc, boxes, error, setError, refetch } = useBoxes();
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [tier, setTier] = useState("s");

  useEffect(() => {
    rpc.call("status").then((status) => {
      setConfigured(status.configured);
      setTier(status.defaultTier);
      if (status.error) setError(status.error);
    }, (cause) => setError(message(cause)));
  }, [rpc, setError]);

  const run = async (key: string, work: () => Promise<string>) => {
    setBusy(key);
    setNotice(null);
    try {
      setNotice(await work());
      setError(null);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(null);
      refetch();
    }
  };

  const act = (box: BoxRowDto, action: Action) => {
    const label = box.name ?? box.id;
    if (
      action === "delete" &&
      !window.confirm(
        `Delete box ${label}${box.machine ? " and remove its BB machine" : ""}? Zipbox keeps a recoverable copy for 30 days.`,
      )
    ) {
      return;
    }
    void run(box.id, async () => (await rpc.call("box_action", { target: box.id, action })).message);
  };

  const adopt = (box: BoxRowDto) => {
    if (box.name === null) return;
    void run(box.id, async () => {
      const host = await rpc.call("machine_create", { box: box.name ?? undefined });
      return `Adding ${box.name} to BB as ${host.name}. Follow progress in Settings → Machines.`;
    });
  };

  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed !== "" && !NAME_PATTERN.test(trimmed)) {
      setError("Box names use lowercase letters, digits and hyphens (max 63).");
      return;
    }
    const existing = trimmed !== "" && (boxes ?? []).some((box) => box.name === trimmed);
    if (
      !existing &&
      !window.confirm(
        `Create a new Zipbox box${trimmed ? ` "${trimmed}"` : ""}? It uses one of your Zipbox box names, which stays used even if the box is deleted later.`,
      )
    ) {
      return;
    }
    void run("create", async () => {
      const host = await rpc.call("machine_create", {
        ...(trimmed ? { box: trimmed } : {}),
        tier: tier as (typeof TIERS)[number],
      });
      setName("");
      return `Creating ${host.name}. It appears in the environment picker once the BB daemon connects.`;
    });
  };

  return (
    <>
        <p className="flex items-start gap-1 text-sm text-muted-foreground">
          <span className="mt-0.5 shrink-0">{HELP.boxPause}</span>
          Zipbox boxes are long-lived VMs. Attach one to BB to run threads on it; BB pauses
          idle boxes and wakes them when a thread or automation needs them.
        </p>
        {configured === false ? (
          <p role="alert" className="mt-3 text-sm text-destructive">
            Add your Zipbox API key in Settings → Plugins → Zipper.
          </p>
        ) : null}
        <form onSubmit={create} className="mt-4 flex flex-wrap items-center gap-2">
          <Input
            value={name}
            onChange={(event) => setName(event.target.value.toLowerCase())}
            placeholder="New box name (optional)"
            aria-label="New box name"
            className="min-w-48 flex-1"
          />
          <TierSelect value={tier} onChange={setTier} />
          <Button type="submit" disabled={busy !== null || configured === false}>
            <Plus className="size-4" aria-hidden />
            New box
          </Button>
        </form>
        {error === null ? null : (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        {notice === null ? null : (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            {notice}
          </p>
        )}
        <div className="mt-4">
          {boxes === null ? (
            <EmptyState>Loading boxes…</EmptyState>
          ) : boxes.length === 0 ? (
            <EmptyState>No boxes yet. Create one above.</EmptyState>
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
              {boxes.map((box) => (
                <BoxRow
                  key={box.id}
                  box={box}
                  busy={busy !== null}
                  onAction={(action) => act(box, action)}
                  onAdopt={() => adopt(box)}
                />
              ))}
            </ul>
          )}
        </div>
    </>
  );
}

/** Machine inputs: a new box (optional name + tier) or an existing box. */
function MachineInputs({ value, onChange }: PluginMachineProviderInputsProps) {
  const rpc = useRpc<typeof rpcContract>();
  const initial = (value ?? {}) as { box?: string; tier?: string };
  const [mode, setMode] = useState<"new" | "existing">(initial.box ? "existing" : "new");
  const [box, setBox] = useState(initial.box ?? "");
  const [tier, setTier] = useState(initial.tier ?? "s");
  const [available, setAvailable] = useState<BoxRowDto[]>([]);

  useEffect(() => {
    rpc.call("boxes_list").then(
      (result) => setAvailable(result.boxes.filter((row) => row.machine === null && row.name)),
      () => setAvailable([]),
    );
  }, [rpc]);

  useEffect(() => {
    if (mode === "existing") {
      if (box === "") onChange({ status: "blocked", reason: "Pick a box" });
      else onChange({ status: "ready", value: { box } });
      return;
    }
    const trimmed = box.trim();
    if (trimmed !== "" && !NAME_PATTERN.test(trimmed)) {
      onChange({ status: "blocked", reason: "Invalid box name" });
      return;
    }
    onChange({ status: "ready", value: trimmed ? { box: trimmed, tier } : { tier } });
    // onChange identity is not stable across renders; inputs drive this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, box, tier]);

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <select
        value={mode}
        onChange={(event) => {
          setMode(event.target.value as "new" | "existing");
          setBox("");
        }}
        aria-label="Box"
        className="h-9 rounded-md border border-input bg-transparent px-2"
      >
        <option value="new">New box</option>
        <option value="existing" disabled={available.length === 0}>
          Existing box{available.length === 0 ? " (none free)" : ""}
        </option>
      </select>
      {mode === "existing" ? (
        <select
          value={box}
          onChange={(event) => setBox(event.target.value)}
          aria-label="Existing box"
          className="h-9 min-w-40 rounded-md border border-input bg-transparent px-2"
        >
          <option value="">Choose…</option>
          {available.map((row) => (
            <option key={row.id} value={row.name ?? ""}>
              {row.name} ({row.status}, {row.tier})
            </option>
          ))}
        </select>
      ) : (
        <>
          <Input
            value={box}
            onChange={(event) => setBox(event.target.value.toLowerCase())}
            placeholder="Name (optional)"
            aria-label="New box name"
            className="w-44"
          />
          <TierSelect value={tier} onChange={setTier} />
        </>
      )}
    </div>
  );
}

function ZipboxPage() {
  const [tab, setTab] = useState<"boxes" | "automations">("boxes");
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <div role="tablist" className="mb-4 flex gap-1 border-b border-border">
          {(["boxes", "automations"] as const).map((id) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-sm",
                tab === id ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {id === "boxes" ? "Boxes" : "Automation profiles"}
            </button>
          ))}
        </div>
        {tab === "boxes" ? <BoxesSection /> : <AutomationsSection />}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "boxes",
    title: "Zipper",
    icon: "zipper/zipper",
    path: "boxes",
    component: ZipboxPage,
  });
  app.slots.experimental_machineProviderInputs({
    machineProviderId: "zipbox",
    component: MachineInputs,
  });
});
