// CLI tools an automation needs on its box: check with the login PATH, install
// missing ones with a known recipe or the user's own command, verify after.
import type { Sandbox } from "@zipbox/sdk";

export interface ToolRequirement {
  /** Command that must be on PATH. */
  name: string;
  /** Custom install command (bash). Overrides the built-in recipe. */
  install?: string;
}

/** Built-in recipes. apt runs non-interactively; npm/uv go to their global prefix. */
const RECIPES: Record<string, string> = {
  jq: "apt-get install -y jq",
  rg: "apt-get install -y ripgrep",
  fd: "apt-get install -y fd-find && ln -sf $(command -v fdfind) /usr/local/bin/fd",
  gh: "apt-get install -y gh",
  git: "apt-get install -y git",
  ffmpeg: "apt-get install -y ffmpeg",
  sqlite3: "apt-get install -y sqlite3",
  psql: "apt-get install -y postgresql-client",
  redis_cli: "apt-get install -y redis-tools",
  zip: "apt-get install -y zip",
  unzip: "apt-get install -y unzip",
  make: "apt-get install -y build-essential",
  gcc: "apt-get install -y build-essential",
  python3: "apt-get install -y python3 python3-pip python3-venv",
  pip3: "apt-get install -y python3-pip",
  uv: "curl -LsSf https://astral.sh/uv/install.sh | sh",
  pnpm: "npm install -g pnpm",
  yarn: "npm install -g yarn",
  bun: "curl -fsSL https://bun.sh/install | bash",
  deno: "curl -fsSL https://deno.land/install.sh | sh -s -- -y",
  playwright: "npm install -g playwright && playwright install --with-deps chromium",
  docker: "curl -fsSL https://get.docker.com | sh",
  aws: "apt-get install -y awscli",
  gcloud: "apt-get install -y google-cloud-cli",
  terraform: "apt-get install -y terraform",
  yq: "apt-get install -y yq",
  httpie: "apt-get install -y httpie",
  http: "apt-get install -y httpie",
  pandoc: "apt-get install -y pandoc",
  imagemagick: "apt-get install -y imagemagick",
  convert: "apt-get install -y imagemagick",
};

export function recipeFor(tool: ToolRequirement): string | null {
  return tool.install ?? RECIPES[tool.name] ?? null;
}

export function parseToolSpec(spec: string): ToolRequirement {
  const i = spec.indexOf("=");
  if (i <= 0) return { name: spec.trim() };
  return { name: spec.slice(0, i).trim(), install: spec.slice(i + 1).trim() };
}

async function sh(box: Sandbox, script: string, signal?: AbortSignal, timeoutMs = 60_000) {
  const result = await box.exec(["bash", "-lc", script], {
    timeoutMs,
    ...(signal ? { signal } : {}),
  });
  return { code: result.exitCode ?? 1, out: `${result.stdout}${result.stderr}`.trim() };
}

function quote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Which of the tools are missing (one round trip). */
export async function missingTools(box: Sandbox, tools: ToolRequirement[], signal?: AbortSignal) {
  if (tools.length === 0) return [];
  const names = tools.map((tool) => quote(tool.name)).join(" ");
  const { out } = await sh(box, `for t in ${names}; do type -P "$t" >/dev/null 2>&1 || echo "$t"; done`, signal);
  const missing = new Set(out.split("\n").map((line) => line.trim()).filter(Boolean));
  return tools.filter((tool) => missing.has(tool.name));
}

export async function installTool(box: Sandbox, tool: ToolRequirement, signal?: AbortSignal) {
  const recipe = recipeFor(tool);
  if (recipe === null) return { ok: false, output: "No known way to install it" };
  const usesApt = /\bapt-get install\b/.test(recipe);
  const script = [
    "set -e",
    "export DEBIAN_FRONTEND=noninteractive",
    // apt lists are often absent on a fresh box; refresh at most once an hour.
    usesApt
      ? 'if [ -z "$(find /var/lib/apt/lists -maxdepth 1 -name "*_Packages*" -mmin -60 2>/dev/null | head -1)" ]; then apt-get update -qq; fi'
      : ":",
    recipe,
    "hash -r 2>/dev/null || true",
    `type -P ${quote(tool.name)} >/dev/null || { echo "Installed, but ${tool.name} is still not on PATH"; exit 4; }`,
  ].join("\n");
  const { code, out } = await sh(box, script, signal, 20 * 60_000);
  return { ok: code === 0, output: out.split("\n").slice(-12).join("\n") };
}
