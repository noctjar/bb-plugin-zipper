// Preflight: make a box ready for a workflow. Everything that needs nothing
// from the user is done here; everything else comes back as a precise list.
import type { Sandbox } from "@zipbox/sdk";
import { daemonEnvInstalled, ensureDaemonEnv, setDaemonExtraEnv } from "./boxenv";
import type { ZipboxPlugin } from "./core";
import { HARNESSES, approveClaudeKey, harnessAuth, harnessInstalled, installHarness } from "./harness";
import { linkZipboxGitCredentials } from "./readiness";
import { installTool, missingTools, recipeFor, type ToolRequirement } from "./tools";
import { boxOsUrl, describeError, type Tier } from "./zipbox";

export type StepStatus = "ok" | "done" | "needed" | "warn" | "skipped";

export interface PreflightStep {
  id: string;
  label: string;
  status: StepStatus;
  detail: string;
  /** For "needed": what the user does, and a one-click action when there is one. */
  todo?: string;
  /** The box in the Zipbox web UI, for steps the user finishes there. */
  url?: string;
  action?: { kind: "terminal"; hostId: string; command: string } | { kind: "zipbox-keys"; names: string[] };
}

export interface PreflightReport {
  ready: boolean;
  box: string | null;
  hostId: string | null;
  /** Zipbox box id and its web UI link, once the box exists. */
  boxId: string | null;
  boxUrl: string | null;
  steps: PreflightStep[];
}

export interface PreflightRequest {
  /** Box name; required (new-box-per-run profiles are checked at run time). */
  box: string;
  tier?: Tier | undefined;
  projectId?: string | undefined;
  providerId?: string | undefined;
  tools?: ToolRequirement[] | undefined;
  secrets?: string[] | undefined;
  /** Apply fixes that need nothing from the user. */
  fix: boolean;
  /**
   * May create a box that does not exist. Off unless the user asked: every box
   * name counts toward the Zipbox account limit, even after the box is deleted.
   */
  allowCreate?: boolean | undefined;
  /**
   * How the harness handles permission prompts in unattended runs: "skip"
   * (dangerously skip permissions; full access) or "settings" (only what the
   * harness's settings allow). Undefined asks the user to choose.
   */
  permissions?: "skip" | "settings" | undefined;
  /** Open Zipbox's key form for missing secrets (prepare: yes; automation runs: no). */
  requestSecrets: boolean;
  signal?: AbortSignal | undefined;
  onProgress?: ((text: string) => void) | undefined;
}

async function sh(box: Sandbox, script: string, signal?: AbortSignal, timeoutMs = 60_000) {
  const result = await box.exec(["bash", "-lc", script], { timeoutMs, ...(signal ? { signal } : {}) });
  return { code: result.exitCode ?? 1, out: `${result.stdout}${result.stderr}`.trim() };
}

function quote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function preflight(zipbox: ZipboxPlugin, request: PreflightRequest): Promise<PreflightReport> {
  const { bb } = zipbox;
  const { signal } = request;
  const progress = request.onProgress ?? (() => undefined);
  const steps: PreflightStep[] = [];
  const add = (step: PreflightStep) => {
    steps.push(step);
    progress(`${step.status.padEnd(7)} ${step.label}: ${step.detail}`);
  };
  let boxUrl: string | null = null;
  let boxId: string | null = null;
  const finish = (hostId: string | null): PreflightReport => ({
    ready: steps.every((step) => step.status !== "needed"),
    box: request.box,
    hostId,
    boxId,
    boxUrl,
    steps,
  });
  /** Steps the user finishes in the Zipbox UI carry the box's link. */
  const inUi = (todo: string) => (boxUrl ? { todo: `${todo} (open the box: ${boxUrl})`, url: boxUrl } : { todo });

  // 1. Box exists, is a BB machine, and is running with the daemon connected.
  const zb = await zipbox.client();
  let resolved = await zipbox.resolveTarget(request.box, signal).catch(() => null);
  let hostId = resolved?.hostId ?? null;
  if (resolved?.box) {
    boxId = resolved.box.id;
    boxUrl = boxOsUrl(boxId);
  }
  if (hostId === null && !resolved?.box && !(request.fix && request.allowCreate)) {
    add({
      id: "box",
      label: "Box",
      status: "needed",
      detail: `${request.box} does not exist on Zipbox`,
      todo: `Creating it uses one of your Zipbox box names (they stay used even after a delete). Re-run with --create-box to create ${request.box}, or pick an existing box with --box`,
    });
    return finish(null);
  }
  if (hostId === null) {
    if (!request.fix) {
      add({
        id: "box",
        label: "Box",
        status: "needed",
        detail: resolved?.box ? "Exists, but is not a BB machine yet" : "Does not exist yet",
        todo: `Run prepare without --check-only, or \`bb zipper adopt ${request.box}\``,
      });
      return finish(null);
    }
    progress(resolved?.box ? `Adopting ${request.box}…` : `Creating ${request.box}…`);
    const host = await zipbox.createMachine({
      box: request.box,
      ...(request.tier ? { tier: request.tier } : {}),
      wait: true,
      ...(signal ? { signal } : {}),
    });
    hostId = host.hostId;
    add({ id: "box", label: "Box", status: "done", detail: resolved?.box ? "Adopted as a BB machine" : "Created and added to BB" });
  } else {
    const host = await bb.sdk.hosts.get({ hostId });
    if (host.lifecycle.phase === "active" && host.status === "connected") {
      add({ id: "box", label: "Box", status: "ok", detail: "BB machine, running and connected" });
    } else if (request.fix) {
      progress(`Waking ${request.box}…`);
      await zipbox.wake(hostId, signal);
      add({ id: "box", label: "Box", status: "done", detail: "Woken and reconnected" });
    } else {
      add({
        id: "box",
        label: "Box",
        status: "needed",
        detail: `${host.lifecycle.phase}, ${host.status}`,
        todo: `bb zipper wake ${request.box}`,
      });
      return finish(hostId);
    }
  }
  resolved = await zipbox.resolveTarget(hostId, signal);
  if (resolved.box === null) throw new Error(`Box ${request.box} not found on Zipbox.`);
  const box = await zb.sandboxes.get(resolved.box.id, signal ? { signal } : {});
  boxId = resolved.box.id;
  boxUrl = boxOsUrl(boxId);

  // 2. The daemon runs with the box's Zipbox environment (git, keys, PATH).
  try {
    if (request.fix) {
      const env = await ensureDaemonEnv(box, { restart: false, ...(signal ? { signal } : {}) });
      add({
        id: "daemon-env",
        label: "Daemon environment",
        status: env.installed ? "done" : "ok",
        detail: env.installed
          ? "BB daemon now gets the box's Zipbox environment (git credentials, keys, PATH)"
          : "BB daemon gets the box's Zipbox environment",
      });
    } else {
      const present = await daemonEnvInstalled(box, signal);
      add({
        id: "daemon-env",
        label: "Daemon environment",
        status: present ? "ok" : "needed",
        detail: present ? "BB daemon gets the box's Zipbox environment" : "BB daemon does not see Zipbox keys, git credentials or PATH yet",
        ...(present ? {} : { todo: "Run prepare without --check-only" }),
      });
    }
  } catch (error) {
    add({ id: "daemon-env", label: "Daemon environment", status: "warn", detail: describeError(error) });
  }

  // 3. Project: git access and a checkout on this machine.
  if (request.projectId) {
    const project = await bb.sdk.projects.get({ projectId: request.projectId });
    const hasSource = project.sources.some((source) => source.hostId === hostId);
    if (hasSource) {
      add({ id: "project", label: `Project ${project.name}`, status: "ok", detail: "Checked out on the box" });
    } else if (project.gitRemoteUrl === null) {
      add({
        id: "project",
        label: `Project ${project.name}`,
        status: "needed",
        detail: "Has no git remote, so it cannot be cloned onto a box",
        todo: "Push the project to a git remote (e.g. GitHub) and re-run prepare",
      });
    } else {
      const remote = project.gitRemoteUrl;
      const reach = async () =>
        (await sh(box, `GIT_TERMINAL_PROMPT=0 timeout 30 git ls-remote --heads ${quote(remote)} >/dev/null 2>&1`, signal)).code === 0;
      let ok = await reach();
      if (!ok && request.fix && (await linkZipboxGitCredentials(box, signal))) ok = await reach();
      if (!ok) {
        add({
          id: "project",
          label: `Project ${project.name}`,
          status: "needed",
          detail: `The box cannot read ${remote}`,
          ...(/github\.com/i.test(remote)
            ? inUi("Connect GitHub to this box in Zipbox (it gives the box a token for your repos), or run `bb zipper github-login`")
            : { todo: `Give the box credentials for ${remote}` }),
        });
      } else if (request.fix) {
        progress(`Cloning ${project.name} onto the box…`);
        await bb.sdk.projects.sources.add({ projectId: project.id, type: "clone", hostId });
        add({ id: "project", label: `Project ${project.name}`, status: "done", detail: "Cloned onto the box" });
      } else {
        add({
          id: "project",
          label: `Project ${project.name}`,
          status: "needed",
          detail: "Not checked out on the box yet (git access works)",
          todo: "Run prepare without --check-only",
        });
      }
    }
  }

  /** Unattended runs cannot answer permission prompts: make the choice explicit and enforce it. */
  const checkPermissions = async (providerId: string, label: string) => {
    if (request.permissions === undefined) {
      add({
        id: "permissions",
        label: `${label} permissions`,
        status: "needed",
        detail: "Not chosen. An unattended run stops when the agent hits a permission prompt",
        todo:
          "Choose --permissions skip (dangerously skip permissions: full access, nothing stops a run; Claude Code needs a one-time acceptance on the box) or --permissions settings (only what the agent's settings allow; add allow rules for everything the job does)",
      });
      return;
    }
    if (providerId !== "claude-code") {
      add({
        id: "permissions",
        label: `${label} permissions`,
        status: "ok",
        detail: request.permissions === "skip" ? "Runs with full permissions" : "Runs with BB's default permission mode",
      });
      return;
    }
    if (request.permissions === "skip") {
      // Claude Code refuses --dangerously-skip-permissions as root unless IS_SANDBOX=1.
      if (request.fix) await setDaemonExtraEnv(box, { IS_SANDBOX: "1" }, signal);
      const { out } = await sh(
        box,
        `node -e 'try{const s=require("/root/.claude/settings.json");process.stdout.write(String(s.skipDangerousModePermissionPrompt===true))}catch{process.stdout.write("false")}'`,
        signal,
      );
      const accepted = out.trim().endsWith("true");
      add({
        id: "permissions",
        label: "Claude Code permissions",
        status: accepted ? "ok" : "needed",
        detail: accepted
          ? "Skip permissions: accepted on this box; the daemon runs Claude Code with IS_SANDBOX=1"
          : "Skip permissions chosen, but nobody has accepted Claude Code's one-time warning on this box",
        ...(accepted
          ? {}
          : {
              ...inUi("A human must accept it once: run `IS_SANDBOX=1 claude --dangerously-skip-permissions` in a terminal on the box and accept, then re-run prepare"),
              action: { kind: "terminal" as const, hostId, command: "IS_SANDBOX=1 claude --dangerously-skip-permissions" },
            }),
      });
      return;
    }
    // "settings": report what Claude Code will allow on its own.
    if (request.fix) await setDaemonExtraEnv(box, { IS_SANDBOX: null }, signal);
    const project = request.projectId ? await bb.sdk.projects.get({ projectId: request.projectId }) : null;
    const checkout = project?.sources.find((source) => source.hostId === hostId)?.path ?? null;
    const files = ["/root/.claude/settings.json", ...(checkout ? [`${checkout}/.claude/settings.json`, `${checkout}/.claude/settings.local.json`] : [])];
    const { out } = await sh(
      box,
      `node -e '
        let allow = 0, mode = null;
        for (const f of ${JSON.stringify(files)}) {
          try { const p = require(f).permissions || {}; allow += (p.allow || []).length; if (p.defaultMode) mode = p.defaultMode; } catch {}
        }
        process.stdout.write(JSON.stringify({ allow, mode }));'`,
      signal,
    );
    let summary = { allow: 0, mode: null as string | null };
    try {
      summary = JSON.parse(out.split("\n").pop() ?? "{}");
    } catch {
      // keep defaults
    }
    const open = summary.mode === "bypassPermissions" || summary.mode === "auto" || summary.allow > 0;
    add({
      id: "permissions",
      label: "Claude Code permissions",
      status: open ? "ok" : "warn",
      detail: `From settings: ${summary.allow} allow rule(s)${summary.mode ? `, defaultMode ${summary.mode}` : ""} (${files.join(", ")})`,
      ...(open
        ? {}
        : {
            todo: "No allow rules: a run stops at the first tool that needs approval. Add permissions.allow rules to the project's .claude/settings.json (or ~/.claude/settings.json on the box), or choose --permissions skip",
          }),
    });
  };

  // 4. Harness: installed and able to authenticate.
  if (request.providerId) {
    const spec = HARNESSES[request.providerId];
    if (spec === undefined) {
      add({ id: "harness", label: request.providerId, status: "warn", detail: "Unknown harness: not checked" });
    } else {
      let installed = await harnessInstalled(box, spec, signal);
      if (!installed && request.fix && spec.zipboxAgent !== null) {
        progress(`Installing ${spec.label} with ZipOS's installer…`);
        const result = await installHarness(box, spec, signal);
        installed = result.ok && (await harnessInstalled(box, spec, signal));
        if (!installed) {
          // Fall back to BB's own installer.
          try {
            await bb.sdk.hosts.installProviderCli({ hostId, provider: spec.providerId, actionKind: "install", ...(signal ? { signal } : {}) });
            installed = await harnessInstalled(box, spec, signal);
          } catch {
            // reported below
          }
        }
        add({
          id: "harness",
          label: spec.label,
          status: installed ? "done" : "needed",
          detail: installed ? "Installed" : `Install failed: ${result.output.slice(-300)}`,
          ...(installed ? {} : inUi(`Install ${spec.label} on the box from Zipbox (harness picker), then re-run prepare`)),
        });
      } else {
        add({
          id: "harness",
          label: spec.label,
          status: installed ? "ok" : "needed",
          detail: installed ? "Installed" : "Not installed",
          ...(installed ? {} : { todo: "Run prepare without --check-only" }),
        });
      }
      if (installed) {
        const auth = await harnessAuth(box, spec, signal);
        if (auth.status === "key" && spec.providerId === "claude-code" && request.fix) {
          await approveClaudeKey(box, signal);
        }
        add({
          id: "harness-auth",
          label: `${spec.label} sign-in`,
          status: auth.status === "none" ? "needed" : "ok",
          detail: auth.detail,
          ...(auth.status === "none"
            ? {
                ...inUi(`${spec.loginHint}, then re-run prepare`),
                action: { kind: "terminal" as const, hostId, command: spec.command },
              }
            : {}),
        });
        await checkPermissions(spec.providerId, spec.label);
      }
    }
  }

  // 5. CLI tools the job uses.
  const tools = request.tools ?? [];
  if (tools.length > 0) {
    const missing = await missingTools(box, tools, signal);
    for (const tool of tools) {
      if (!missing.some((candidate) => candidate.name === tool.name)) {
        add({ id: `tool:${tool.name}`, label: `Tool ${tool.name}`, status: "ok", detail: "On PATH" });
        continue;
      }
      if (!request.fix || recipeFor(tool) === null) {
        add({
          id: `tool:${tool.name}`,
          label: `Tool ${tool.name}`,
          status: "needed",
          detail: recipeFor(tool) === null ? "Missing, and no known way to install it" : "Missing",
          todo:
            recipeFor(tool) === null
              ? `Give an install command: --tool '${tool.name}=<install command>'`
              : "Run prepare without --check-only",
        });
        continue;
      }
      progress(`Installing ${tool.name}…`);
      const result = await installTool(box, tool, signal);
      add({
        id: `tool:${tool.name}`,
        label: `Tool ${tool.name}`,
        status: result.ok ? "done" : "needed",
        detail: result.ok ? `Installed (${recipeFor(tool)})` : `Install failed: ${result.output.slice(-300)}`,
        ...(result.ok ? {} : { todo: `Fix the install command: --tool '${tool.name}=<install command>'` }),
      });
    }
  }

  // 6. Secrets the job reads, from Zipbox keys (values never pass through BB).
  const secrets = request.secrets ?? [];
  if (secrets.length > 0) {
    const { out } = await sh(
      box,
      secrets.map((name) => `[ -n "\${${name}:-}" ] || echo ${name}`).join("\n") + "\ntrue",
      signal,
    );
    const missingOnBox = out.split("\n").map((line) => line.trim()).filter((line) => secrets.includes(line));
    // BB global/project variables (Settings → Machines → Environment) reach every
    // session BB starts on the box (agent threads, terminals), so they count too.
    const bbNames = new Set<string>();
    try {
      if (request.projectId) {
        const env = await bb.sdk.projects.machineEnvironment({ projectId: request.projectId });
        for (const variable of [...env.inheritedVariables, ...env.variables]) bbNames.add(variable.name);
      } else {
        const env = await bb.sdk.system.machineEnvironment();
        for (const variable of env.variables) bbNames.add(variable.name);
      }
    } catch {
      // Not available: rely on the box check alone.
    }
    const missing = missingOnBox.filter((name) => !bbNames.has(name));
    for (const name of secrets.filter((secret) => !missing.includes(secret))) {
      add({
        id: `secret:${name}`,
        label: `Secret ${name}`,
        status: "ok",
        detail: missingOnBox.includes(name)
          ? "From BB variables: available to agents BB runs on the box (not to shells outside BB)"
          : "Available on the box (Zipbox keys)",
      });
    }
    if (missing.length > 0) {
      let opened = false;
      if (request.requestSecrets) {
        const keysJson = JSON.stringify({
          keys: missing.map((name) => ({ name, kind: "kv", rows: [{ left: name }] })),
        });
        const result = await sh(
          box,
          `f=$(mktemp); printf %s ${quote(keysJson)} > "$f"; zipbox keys request --from "$f"; rc=$?; rm -f "$f"; exit $rc`,
          signal,
        );
        opened = result.code === 0;
        progress(opened ? "Opened a form for the missing keys in your Zipbox dashboard" : `Could not open the key form: ${result.out}`);
      }
      for (const name of missing) {
        add({
          id: `secret:${name}`,
          label: `Secret ${name}`,
          status: "needed",
          detail: "Not set on the box",
          ...inUi(
            opened
              ? "Fill it in the key form that just opened in Zipbox, then re-run prepare"
              : `Add it in Zipbox (API keys), or run \`zipbox keys put ${name}\` on the box`,
          ),
          action: { kind: "zipbox-keys", names: missing },
        });
      }
    }
  }

  // 7. Refresh the daemon's environment so new keys/tools/PATH reach agents.
  if (request.fix) {
    try {
      // Restarting the daemon interrupts running turns: only do it when none are.
      const threads = await bb.sdk.threads.list({ hostId, archived: false, limit: 200 });
      const running = threads.filter((thread) => thread.status === "starting" || thread.status === "active");
      const env = await ensureDaemonEnv(box, { restart: running.length === 0, ...(signal ? { signal } : {}) });
      if (env.restarted) {
        progress("Restarted the BB daemon with the current environment; waiting for it to reconnect…");
        await waitForReconnect(zipbox, hostId, signal);
        add({ id: "daemon-refresh", label: "Daemon refresh", status: "done", detail: "Restarted the BB daemon so agents get the current keys, tools and PATH" });
      } else if (env.stale) {
        add({
          id: "daemon-refresh",
          label: "Daemon refresh",
          status: "warn",
          detail: `Deferred: ${running.length} thread(s) running on this box. Agents get the new environment after the next restart (next prepare or run when idle)`,
        });
      }
    } catch (error) {
      add({ id: "daemon-refresh", label: "Daemon refresh", status: "warn", detail: describeError(error) });
    }
  }

  return finish(hostId);
}

export function formatPreflight(report: PreflightReport): string {
  const mark: Record<StepStatus, string> = { ok: "ok    ", done: "done  ", needed: "NEEDED", warn: "warn  ", skipped: "skip  " };
  const done = report.steps.filter((step) => step.status !== "needed");
  const needed = report.steps.filter((step) => step.status === "needed");
  const lines = [
    `Box ${report.box ?? "(new per run)"}${report.hostId ? ` (${report.hostId})` : ""}${report.boxUrl ? `: ${report.boxUrl}` : ""}`,
  ];
  for (const step of done) lines.push(`  [${mark[step.status]}] ${step.label}: ${step.detail}`);
  if (needed.length > 0) {
    lines.push("", "Before this can run, you need to:");
    needed.forEach((step, index) => lines.push(`  ${index + 1}. ${step.label}: ${step.todo ?? step.detail}`));
  } else {
    lines.push("", "Ready.");
  }
  return lines.join("\n");
}

/** After a daemon restart: wait for BB to see it again (it reconnects by itself). */
async function waitForReconnect(zipbox: ZipboxPlugin, hostId: string, signal?: AbortSignal) {
  const deadline = Date.now() + 120_000;
  // Give the old session time to drop so "connected" is not the stale one.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const host = await zipbox.bb.sdk.hosts.get({ hostId });
    if (host.status === "connected") return;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("The BB daemon did not reconnect within 2 minutes of its restart");
}
