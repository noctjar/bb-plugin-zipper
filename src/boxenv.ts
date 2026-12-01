// Give the BB daemon the same environment a Zipbox shell has.
//
// BB installs its daemon as a systemd service, so it never runs Zipbox's login
// profile: no GitHub credential helper, no GH_TOKEN, no keys from `zipbox keys`
// or Zipbox's metered provider keys, no PATH entries vendor installers added.
// A drop-in adds an ExecStartPre that dumps the login environment into a
// root-only file under /run, which systemd then loads for ExecStart. BB's own
// ExecStart is left untouched, so daemon updates keep working.
import { createHash } from "node:crypto";
import type { Sandbox } from "@zipbox/sdk";

const HELPER = "/usr/local/lib/bb-zipbox/daemon-env.sh";
const ENV_FILE = "/run/bb-zipbox/daemon.env";
const DROPIN_NAME = "50-zipbox-env.conf";
const EXTRA_FILE = "/etc/bb-zipbox/daemon-extra.env";

/** Variables that describe a shell, not the machine; never forwarded. */
const SKIP = [
  "_", "PWD", "OLDPWD", "SHLVL", "PS1", "PS2", "PS4", "PROMPT_COMMAND", "TERM", "COLUMNS",
  "LINES", "HOSTNAME", "SHELL", "USER", "LOGNAME", "HOME", "MAIL", "INVOCATION_ID",
  "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "BB_APP_NPM_PREFIX", "BB_DATA_DIR",
];

const HELPER_SCRIPT = `#!/bin/bash
# Written by the BB Zipbox plugin. Dumps a Zipbox login environment for the
# BB daemon (systemd EnvironmentFile format). Values never leave this machine.
set -u
umask 077
mkdir -p /run/bb-zipbox
tmp="$(mktemp /run/bb-zipbox/daemon.env.XXXXXX)"
env -i HOME=/root USER=root LOGNAME=root LANG=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /bin/bash -lc 'env -0' 2>/dev/null | /usr/local/bin/node -e '
  const skip = new Set(${JSON.stringify(SKIP)});
  let data = "";
  process.stdin.on("data", (c) => (data += c));
  process.stdin.on("end", () => {
    const lines = [];
    for (const entry of data.split("\\0")) {
      const i = entry.indexOf("=");
      if (i <= 0) continue;
      const name = entry.slice(0, i);
      const value = entry.slice(i + 1);
      if (skip.has(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      if (name.startsWith("BASH_FUNC_") || value.includes("\\n")) continue;
      lines.push(name + "=\\"" + value.replace(/\\\\/g, "\\\\\\\\").replace(/"/g, "\\\\\\"") + "\\"");
    }
    process.stdout.write(lines.join("\\n") + "\\n");
  });
' > "$tmp" || { rm -f "$tmp"; exit 0; }
# Plugin-managed additions (e.g. IS_SANDBOX=1 for Claude Code's skip-permissions mode as root).
[ -r ${EXTRA_FILE} ] && cat ${EXTRA_FILE} >> "$tmp"
# Fingerprint of this environment; the daemon carries it, so a stale daemon is detectable.
echo "BB_ZIPBOX_ENV=\"$(sha256sum "$tmp" | cut -c1-16)\"" >> "$tmp"
mv -f "$tmp" ${ENV_FILE}
exit 0
`;

const DROPIN = `# Written by the Zipper BB plugin: run the BB daemon with the box's Zipbox
# login environment (git credentials, zipbox keys, PATH).
[Service]
ExecStartPre=-${HELPER}
EnvironmentFile=-${ENV_FILE}
`;

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

async function sh(box: Sandbox, script: string, signal?: AbortSignal) {
  const result = await box.exec(["bash", "-c", script], {
    timeoutMs: 120_000,
    ...(signal ? { signal } : {}),
  });
  return { code: result.exitCode ?? 1, out: `${result.stdout}${result.stderr}`.trim() };
}

export interface DaemonEnvResult {
  /** The drop-in or helper was installed or changed now. */
  installed: boolean;
  /** The daemon was restarted to pick up a new environment. */
  restarted: boolean;
  /** The running daemon does not have the current environment (before any restart). */
  stale: boolean;
  units: string[];
}

/** Whether the drop-in and helper are in place for every daemon unit (changes nothing). */
export async function daemonEnvInstalled(box: Sandbox, signal?: AbortSignal): Promise<boolean> {
  const { out } = await sh(
    box,
    `units="$(systemctl list-unit-files --no-legend 'bb-host-daemon-*.service' 2>/dev/null | awk '{print $1}')"
[ -n "$units" ] || { echo missing; exit 0; }
[ "$(sha256sum ${HELPER} 2>/dev/null | cut -c1-16)" = "${digest(HELPER_SCRIPT)}" ] || { echo missing; exit 0; }
for u in $units; do [ "$(sha256sum /etc/systemd/system/$u.d/${DROPIN_NAME} 2>/dev/null | cut -c1-16)" = "${digest(DROPIN)}" ] || { echo missing; exit 0; }; done
echo present`,
    signal,
  );
  return out.endsWith("present");
}

/**
 * Install the drop-in for every BB daemon unit on the box and, when the
 * environment the daemon would get differs from what it has, refresh it.
 * `restart: false` installs and refreshes the file but leaves a running
 * daemon alone (use when threads may be mid-turn).
 */
export async function ensureDaemonEnv(
  box: Sandbox,
  options: { restart: boolean; signal?: AbortSignal },
): Promise<DaemonEnvResult> {
  const helperB64 = Buffer.from(HELPER_SCRIPT).toString("base64");
  const dropinB64 = Buffer.from(DROPIN).toString("base64");
  const script = `
set -eu
units="$(systemctl list-unit-files --no-legend 'bb-host-daemon-*.service' 2>/dev/null | awk '{print $1}')"
[ -n "$units" ] || { echo "units:"; exit 0; }
installed=0
mkdir -p "$(dirname ${HELPER})"
if [ "$(sha256sum ${HELPER} 2>/dev/null | cut -c1-16)" != "${digest(HELPER_SCRIPT)}" ]; then
  echo ${helperB64} | base64 -d > ${HELPER}; chmod 700 ${HELPER}; installed=1
fi
for u in $units; do
  d="/etc/systemd/system/$u.d"; mkdir -p "$d"
  if [ "$(sha256sum "$d/${DROPIN_NAME}" 2>/dev/null | cut -c1-16)" != "${digest(DROPIN)}" ]; then
    echo ${dropinB64} | base64 -d > "$d/${DROPIN_NAME}"; installed=1
  fi
done
[ "$installed" = 1 ] && systemctl daemon-reload
${HELPER}
want="$(grep '^BB_ZIPBOX_ENV=' ${ENV_FILE} 2>/dev/null | tr -d '"' | cut -d= -f2)"
[ -n "$want" ] || want="missing"
restarted=0
stale=0
for u in $units; do
  pid="$(systemctl show -p MainPID --value "$u" 2>/dev/null)"
  have=""
  [ -n "$pid" ] && [ "$pid" != 0 ] && have="$(tr '\\0' '\\n' < /proc/$pid/environ 2>/dev/null | grep '^BB_ZIPBOX_ENV=' | tr -d '"' | cut -d= -f2)"
  [ "$have" = "$want" ] || stale=1
done
if [ "${options.restart ? 1 : 0}" = 1 ] && [ "$stale" = 1 ]; then
  for u in $units; do systemctl restart "$u"; done
  restarted=1
fi
echo "stale:$stale"
echo "installed:$installed"
echo "restarted:$restarted"
echo "units:$(echo $units | tr ' ' ',')"
`;
  const { code, out } = await sh(box, script, options.signal);
  if (code !== 0) throw new Error(`Could not set up the BB daemon environment: ${out.slice(-500)}`);
  const field = (name: string) => out.match(new RegExp(`^${name}:(.*)$`, "m"))?.[1] ?? "";
  return {
    installed: field("installed") === "1",
    restarted: field("restarted") === "1",
    stale: field("stale") === "1",
    units: field("units").split(",").filter(Boolean),
  };
}

/**
 * Set or clear plugin-managed variables for the daemon (applied at the next
 * ensureDaemonEnv refresh). Returns true when the file changed.
 */
export async function setDaemonExtraEnv(
  box: Sandbox,
  vars: Record<string, string | null>,
  signal?: AbortSignal,
): Promise<boolean> {
  const ops = Object.entries(vars)
    .map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid variable name ${name}`);
      const drop = `grep -v '^${name}=' "$f" > "$f.tmp" || true; mv -f "$f.tmp" "$f"`;
      return value === null ? drop : `${drop}; printf '%s="%s"\\n' ${name} '${value.replace(/'/g, "")}' >> "$f"`;
    })
    .join("\n");
  const { code, out } = await sh(
    box,
    `set -e
mkdir -p /etc/bb-zipbox; f=${EXTRA_FILE}; touch "$f"; chmod 600 "$f"
before="$(sha256sum "$f" | cut -c1-64)"
${ops}
after="$(sha256sum "$f" | cut -c1-64)"
[ "$before" = "$after" ] && echo same || echo changed`,
    signal,
  );
  if (code !== 0) throw new Error(`Could not update the daemon environment: ${out.slice(-300)}`);
  return out.endsWith("changed");
}
