// Agent harnesses on a box: install through ZipOS's own installer (the same
// one the dashboard's one-click "add harness" uses), fall back to BB's, and
// work out whether the harness can authenticate.
import type { Sandbox } from "@zipbox/sdk";

export interface HarnessSpec {
  /** BB provider id. */
  providerId: string;
  label: string;
  /** Executable the vendor installs. */
  command: string;
  /** `zipbox-install-agent` name; null when ZipOS ships it (Pi). */
  zipboxAgent: string | null;
  /** Files holding a login. */
  loginFiles: string[];
  /** Env vars that also authenticate (from `zipbox keys` or Zipbox metering). */
  keyEnv: string[];
  /** How the user signs in interactively on the box. */
  loginHint: string;
}

export const HARNESSES: Record<string, HarnessSpec> = {
  pi: {
    providerId: "pi",
    label: "Pi",
    command: "pi",
    zipboxAgent: null,
    loginFiles: ["/root/.pi/agent/auth.json"],
    keyEnv: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY"],
    loginHint: "Open a terminal on the box, run `pi` and use /login",
  },
  "claude-code": {
    providerId: "claude-code",
    label: "Claude Code",
    command: "claude",
    zipboxAgent: "claude",
    loginFiles: ["/root/.claude/.credentials.json"],
    keyEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    loginHint: "Open a terminal on the box, run `claude` and sign in, or add ANTHROPIC_API_KEY with `zipbox keys`",
  },
  codex: {
    providerId: "codex",
    label: "Codex",
    command: "codex",
    zipboxAgent: "codex",
    loginFiles: ["/root/.codex/auth.json"],
    keyEnv: ["OPENAI_API_KEY"],
    loginHint: "Open a terminal on the box and run `codex login --device-auth`, or add OPENAI_API_KEY with `zipbox keys`",
  },
  "acp-cursor": {
    providerId: "acp-cursor",
    label: "Cursor",
    command: "cursor-agent",
    zipboxAgent: "cursor",
    loginFiles: ["/root/.cursor/cli-config.json"],
    keyEnv: ["CURSOR_API_KEY"],
    loginHint: "Open a terminal on the box and run `cursor-agent login`, or add CURSOR_API_KEY with `zipbox keys`",
  },
};

async function sh(box: Sandbox, script: string, signal?: AbortSignal, timeoutMs = 60_000) {
  const result = await box.exec(["bash", "-lc", script], {
    timeoutMs,
    ...(signal ? { signal } : {}),
  });
  return { code: result.exitCode ?? 1, out: `${result.stdout}${result.stderr}`.trim() };
}

export async function harnessInstalled(box: Sandbox, spec: HarnessSpec, signal?: AbortSignal) {
  // `type -P`: Zipbox defines `claude` as a shell function, which `command -v` would report.
  const { code, out } = await sh(box, `type -P ${spec.command}`, signal);
  return code === 0 && out.length > 0;
}

/** Install with ZipOS's installer. Returns the installer's last lines. */
export async function installHarness(box: Sandbox, spec: HarnessSpec, signal?: AbortSignal) {
  if (spec.zipboxAgent === null) {
    throw new Error(`${spec.label} ships with ZipOS; it cannot be installed separately.`);
  }
  const { code, out } = await sh(
    box,
    `command -v zipbox-install-agent >/dev/null || { echo "zipbox-install-agent missing"; exit 3; }; zipbox-install-agent ${spec.zipboxAgent}`,
    signal,
    15 * 60_000,
  );
  return { ok: code === 0, output: out.split("\n").slice(-15).join("\n") };
}

export type HarnessAuth =
  | { status: "login"; detail: string }
  | { status: "key"; detail: string }
  | { status: "none"; detail: string };

/**
 * Whether the harness can authenticate in the environment the BB daemon gets
 * (a Zipbox login environment, see boxenv.ts). A key from Zipbox counts: on a
 * metered box Zipbox supplies provider keys billed to Zipbox credits.
 */
export async function harnessAuth(box: Sandbox, spec: HarnessSpec, signal?: AbortSignal): Promise<HarnessAuth> {
  const files = spec.loginFiles.map((file) => `[ -s ${file} ] && grep -q '[A-Za-z0-9]' ${file} && { echo login:${file}; exit 0; }`).join("\n");
  const keys = spec.keyEnv
    .map((name) => `[ -n "\${${name}:-}" ] && { if [ -n "\${ZIPBOX_KEYS_${name}+x}" ]; then echo key:${name}:zipbox; else echo key:${name}:env; fi; exit 0; }`)
    .join("\n");
  const { out } = await sh(box, `${files}\n${keys}\necho none`, signal);
  const last = out.split("\n").pop() ?? "none";
  if (last.startsWith("login:")) return { status: "login", detail: `Signed in (${last.slice(6)})` };
  if (last.startsWith("key:")) {
    const [, name, source] = last.split(":");
    return {
      status: "key",
      detail:
        source === "zipbox"
          ? `Uses ${name} from Zipbox (your key, or Zipbox-metered billed to credits)`
          : `Uses ${name} from the environment`,
    };
  }
  return { status: "none", detail: "Not signed in and no API key available" };
}

/**
 * Claude Code stops at a "use this API key?" prompt the first time it sees a
 * key. ZipOS ships the script its own launcher runs to pre-approve it.
 */
export async function approveClaudeKey(box: Sandbox, signal?: AbortSignal) {
  const { code } = await sh(
    box,
    `[ -n "\${ANTHROPIC_API_KEY:-}" ] && [ -r /opt/zipbox/libexec/claude-platform-gates.sh ] && sh /opt/zipbox/libexec/claude-platform-gates.sh "$ANTHROPIC_API_KEY" >/dev/null 2>&1`,
    signal,
  );
  return code === 0;
}
