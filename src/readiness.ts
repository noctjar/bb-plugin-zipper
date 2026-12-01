// Box readiness: check what a box already has before a workflow runs on it,
// fix what can be fixed without the user (reusing credentials already on the
// box), and report precisely what is still needed.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Sandbox } from "@zipbox/sdk";

export type CheckStatus = "ok" | "fixed" | "needed" | "warn";

export interface ReadinessCheck {
  id: "daemon" | "git" | "agent-cli" | "agent-auth" | "project-source";
  label: string;
  status: CheckStatus;
  detail: string;
  /** What the user must supply when status is "needed". */
  need?: { kind: "secret"; names: string[]; hint: string } | { kind: "action"; hint: string };
}

export interface ReadinessReport {
  ready: boolean;
  checks: ReadinessCheck[];
}

/** Zipbox's built-in GitHub credential helper (reads /var/lib/zipbox/github.env itself). */
const ZIPBOX_GITCONFIG = "/opt/zipbox/runtime/etc/gitconfig";

/**
 * Run a script the way the BB daemon would see the box: without the
 * variables Zipbox injects into its own exec sessions.
 */
const DAEMON_ENV = "env -u GIT_CONFIG_SYSTEM -u GH_TOKEN GIT_TERMINAL_PROMPT=0";

async function sh(box: Sandbox, script: string, signal?: AbortSignal, timeoutMs = 60_000) {
  const result = await box.exec(["bash", "-c", script], {
    timeoutMs,
    ...(signal ? { signal } : {}),
  });
  return {
    code: result.exitCode ?? 1,
    out: `${result.stdout}${result.stderr}`.trim(),
  };
}

function quote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Make Zipbox's GitHub credential helper visible to every process, including
 * the BB daemon, by including Zipbox's git config from ~/.gitconfig. Copies no
 * token. Returns true when the include was added now.
 */
export async function linkZipboxGitCredentials(box: Sandbox, signal?: AbortSignal) {
  const { code, out } = await sh(
    box,
    [
      `[ -r ${ZIPBOX_GITCONFIG} ] || { echo absent; exit 0; }`,
      `if git config --global --get-all include.path | grep -qxF ${ZIPBOX_GITCONFIG}; then echo present; exit 0; fi`,
      `git config --global --add include.path ${ZIPBOX_GITCONFIG} && echo added`,
    ].join("\n"),
    signal,
  );
  return code === 0 && out.endsWith("added");
}

async function canReach(box: Sandbox, remoteUrl: string, signal?: AbortSignal) {
  const { code, out } = await sh(
    box,
    `${DAEMON_ENV} timeout 30 git ls-remote --heads ${quote(remoteUrl)} >/dev/null 2>/tmp/bb-zipbox-ls-remote.err; c=$?; tail -c 400 /tmp/bb-zipbox-ls-remote.err; exit $c`,
    signal,
  );
  return { ok: code === 0, error: out };
}

/** Where each agent keeps its sign-in on the box, and env vars that also count. */
const AGENT_AUTH: Record<string, { files: string[]; env: string[]; login: string }> = {
  pi: {
    files: ["$HOME/.pi/agent/auth.json"],
    env: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"],
    login: "run `pi` in a terminal on the box and use /login",
  },
  "claude-code": {
    files: ["$HOME/.claude/.credentials.json"],
    env: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    login: "run `claude` in a terminal on the box and sign in, or provide ANTHROPIC_API_KEY",
  },
  codex: {
    files: ["$HOME/.codex/auth.json"],
    env: ["OPENAI_API_KEY"],
    login: "run `codex login --device-auth` in a terminal on the box, or provide OPENAI_API_KEY",
  },
};

async function agentSignedIn(box: Sandbox, providerId: string, signal?: AbortSignal) {
  const spec = AGENT_AUTH[providerId];
  if (spec === undefined) return null;
  const fileTests = spec.files
    .map((file) => `[ -s "${file}" ] && grep -q '[a-zA-Z]' "${file}" && { echo file; exit 0; }`)
    .join("\n");
  const envTests = spec.env.map((name) => `[ -n "\${${name}:-}" ] && { echo env:${name}; exit 0; }`).join("\n");
  const { out } = await sh(box, `${fileTests}\n${envTests}\necho none`, signal);
  return { signedIn: !out.endsWith("none"), via: out.split("\n").pop() ?? "", login: spec.login };
}

export interface ReadinessOptions {
  hostId: string | null;
  /** Git remote the workflow needs to clone, when any. */
  remoteUrl?: string | null;
  /** Agent provider the workflow will run, when known. */
  providerId?: string | null;
  /** Apply fixes that need nothing from the user. */
  fix: boolean;
  signal?: AbortSignal;
}

export async function checkReadiness(
  bb: BbPluginApi,
  box: Sandbox,
  options: ReadinessOptions,
): Promise<ReadinessReport> {
  const checks: ReadinessCheck[] = [];
  const { signal } = options;

  if (options.hostId !== null) {
    const host = await bb.sdk.hosts.get({ hostId: options.hostId });
    checks.push({
      id: "daemon",
      label: "BB daemon",
      status: host.status === "connected" ? "ok" : "needed",
      detail: `${host.lifecycle.phase}, ${host.status}`,
      ...(host.status === "connected"
        ? {}
        : { need: { kind: "action" as const, hint: "Run `bb zipper wake <box>`." } }),
    });
  } else {
    checks.push({
      id: "daemon",
      label: "BB daemon",
      status: "needed",
      detail: "The box is not a BB machine yet",
      need: { kind: "action", hint: "Run `bb zipper adopt <box>` (bb zipper run does this for you)." },
    });
  }

  if (options.remoteUrl) {
    let reach = await canReach(box, options.remoteUrl, signal);
    let status: CheckStatus = reach.ok ? "ok" : "needed";
    let detail = reach.ok ? "The daemon can clone the project" : reach.error || "Clone access denied";
    if (!reach.ok && options.fix && (await linkZipboxGitCredentials(box, signal))) {
      reach = await canReach(box, options.remoteUrl, signal);
      if (reach.ok) {
        status = "fixed";
        detail = "Linked Zipbox's GitHub credentials into ~/.gitconfig (no token copied)";
      }
    }
    const github = /github\.com/i.test(options.remoteUrl);
    checks.push({
      id: "git",
      label: "Git access to the project",
      status,
      detail,
      ...(status === "needed"
        ? {
            need: github
              ? {
                  kind: "secret" as const,
                  names: ["GITHUB_TOKEN"],
                  hint: "Connect GitHub to the box in the Zipbox dashboard, or provide a fine-grained token with read access and run `bb zipper github-login <box> --env-file <file>`.",
                }
              : {
                  kind: "action" as const,
                  hint: `Give the box credentials for ${options.remoteUrl}.`,
                },
          }
        : {}),
    });
  }

  if (options.providerId && options.hostId !== null) {
    const providerId = options.providerId;
    let installed = false;
    try {
      const status = (await bb.sdk.hosts.providerCliStatus({ hostId: options.hostId })) as Record<
        string,
        { installed?: boolean; currentVersion?: string | null } | undefined
      >;
      const entry = status[providerId];
      installed = entry === undefined ? true : entry.installed === true;
      if (!installed && options.fix) {
        await bb.sdk.hosts.installProviderCli({
          hostId: options.hostId,
          provider: providerId,
          actionKind: "install",
          ...(signal ? { signal } : {}),
        });
        checks.push({ id: "agent-cli", label: `${providerId} CLI`, status: "fixed", detail: "Installed by BB" });
        installed = true;
      } else {
        checks.push({
          id: "agent-cli",
          label: `${providerId} CLI`,
          status: installed ? "ok" : "needed",
          detail: installed ? `Installed${entry?.currentVersion ? ` (${entry.currentVersion})` : ""}` : "Not installed",
          ...(installed
            ? {}
            : { need: { kind: "action" as const, hint: `Run \`bb machine provider-cli install ${options.hostId} ${providerId}\`.` } }),
        });
      }
    } catch (error) {
      checks.push({
        id: "agent-cli",
        label: `${providerId} CLI`,
        status: "warn",
        detail: `Could not check: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    if (installed) {
      const auth = await agentSignedIn(box, providerId, signal);
      if (auth === null) {
        checks.push({
          id: "agent-auth",
          label: `${providerId} sign-in`,
          status: "warn",
          detail: "Unknown provider: sign-in not checked",
        });
      } else {
        checks.push({
          id: "agent-auth",
          label: `${providerId} sign-in`,
          status: auth.signedIn ? "ok" : "needed",
          detail: auth.signedIn ? `Signed in (${auth.via})` : "Not signed in",
          ...(auth.signedIn ? {} : { need: { kind: "action" as const, hint: auth.login } }),
        });
      }
    }
  }

  return { ready: checks.every((check) => check.status !== "needed"), checks };
}

export function formatReport(report: ReadinessReport): string {
  const mark: Record<CheckStatus, string> = { ok: "ok   ", fixed: "fixed", needed: "NEED ", warn: "warn " };
  const lines = report.checks.map((check) => {
    const need = check.need ? `\n        → ${check.need.hint}` : "";
    return `[${mark[check.status]}] ${check.label}: ${check.detail}${need}`;
  });
  lines.push(report.ready ? "Ready." : "Not ready: supply what is marked NEED.");
  return lines.join("\n");
}
