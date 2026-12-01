// Thin helpers over @zipbox/sdk: client construction, box lookup, the
// MachineExecutor BB's bootstrap drives, and tailnet joining.
import { createHash } from "node:crypto";
import type { MachineExecutor } from "@get-bb/plugin-sdk";
import type { PluginMachineProviderProgress } from "@get-bb/plugin-sdk/machine-provider";
import { Zipbox, ZipboxError, type Sandbox, type SandboxInfo } from "@zipbox/sdk";

/** The box in the Zipbox web UI (ZipOS): where the user signs in, adds keys, connects GitHub. */
export function boxOsUrl(boxId: string): string {
  return `https://zipbox.ai/os/${encodeURIComponent(boxId)}`;
}

export const TIERS = ["xs", "s", "m", "l", "xl", "xxl"] as const;
export type Tier = (typeof TIERS)[number];

/** A box name is its permanent subdomain (<name>.zbox.sh). */
export const BOX_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ZipboxConfig {
  apiKey: string | undefined;
  apiUrl: string | undefined;
}

export class NotConfiguredError extends Error {
  constructor() {
    super(
      "Zipbox is not configured. Add an API key (zb_…) in Settings → Plugins → Zipper, or run `bb plugin config zipper set apiKey <key>`.",
    );
    this.name = "NeedsConfigurationError";
  }
}

export function createClient(config: ZipboxConfig): Zipbox {
  if (config.apiKey === undefined || config.apiKey.trim() === "") {
    throw new NotConfiguredError();
  }
  return new Zipbox({
    apiKey: config.apiKey.trim(),
    ...(config.apiUrl ? { baseUrl: config.apiUrl.trim() } : {}),
  });
}

export function isZipboxError(error: unknown, ...codes: string[]): error is ZipboxError {
  return (
    error instanceof ZipboxError && (codes.length === 0 || codes.includes(error.code))
  );
}

/** Secret-free, user-facing text for any error. */
export function describeError(error: unknown): string {
  if (error instanceof ZipboxError) {
    const hint =
      error.code === "insufficient_credits"
        ? " Top up your Zipbox credits and retry."
        : error.code === "unauthorized"
          ? " Check the Zipbox API key in plugin settings."
          : error.code === "machine_limit_reached"
            ? " Reuse an existing box name instead of creating a new one."
            : "";
    return `Zipbox ${error.code}: ${error.message}.${hint}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Deterministic default name for a BB machine key, so a retried create reuses the same box. */
export function defaultBoxName(prefix: string, key: string): string {
  const safePrefix =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "bb";
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `${safePrefix}-${digest}`;
}

export async function findBoxByName(
  zb: Zipbox,
  name: string,
  signal?: AbortSignal,
): Promise<SandboxInfo | null> {
  const boxes = await zb.sandboxes.list({ signal });
  return (
    boxes.find(
      (box) => box.name === name && box.status !== "destroyed" && box.status !== "deleting",
    ) ?? null
  );
}

/** Read a box, or null when Zipbox no longer has it. */
export async function getBoxOrNull(
  zb: Zipbox,
  boxId: string,
  signal?: AbortSignal,
): Promise<Sandbox | null> {
  try {
    const box = await zb.sandboxes.get(boxId, { signal });
    if (box.status === "destroyed" || box.status === "deleting") return null;
    return box;
  } catch (error) {
    if (isZipboxError(error, "not_found")) return null;
    throw error;
  }
}

/**
 * Bring a box to ready: resume it when paused (or still pausing), otherwise
 * wait for it. Returns the ready box.
 */
export async function ensureRunning(
  zb: Zipbox,
  box: Sandbox,
  signal?: AbortSignal,
): Promise<Sandbox> {
  const status = box.status;
  if (status === "paused" || status === "stopping") {
    return zb.sandboxes.resume(box.id, { signal });
  }
  await box.waitReady({ signal });
  return box;
}

/**
 * Run BB bootstrap commands on a box. Every command runs as a background
 * command so stdin can be piped privately and output streams as it arrives.
 */
export function boxExecutor(box: Sandbox): MachineExecutor {
  const run = execOnBox(box);
  return {
    async exec(request) {
      try {
        return await run(request);
      } catch (error) {
        request.signal.throwIfAborted();
        // Report the reason as output: BB shows the last lines of a failed
        // bootstrap command, but only "command failed" when the executor throws.
        request.onOutput(`zipper: running the command on the box failed: ${describeError(error)}\n`);
        return { exitCode: 1 };
      }
    },
  };
}

function execOnBox(box: Sandbox) {
  return async ({ command, stdin, timeoutMs, signal, onOutput }: Parameters<MachineExecutor["exec"]>[0]) => {
      const hasStdin = stdin.length > 0;
      // A command fed its own script on stdin (BB's `sh -s` installer) can close
      // stdin before the whole payload arrives, and the next write then fails
      // with "stdin is not open". So read all of stdin into a private temp file
      // first, then run the command from that file and delete it.
      const argv = hasStdin
        ? [
            "sh",
            "-c",
            'umask 077; f=$(mktemp) || exit 1; cat > "$f"; "$@" < "$f"; rc=$?; rm -f "$f"; exit $rc',
            "zipper-stdin",
            ...command,
          ]
        : command;
      const handle = await box.execBackground(argv, {
        stdin: hasStdin,
        timeoutMs,
        signal,
      });
      const kill = () => {
        void handle.signal("KILL").catch(() => undefined);
      };
      signal.addEventListener("abort", kill, { once: true });
      try {
        if (hasStdin) {
          // Right after the start, Zipbox may not have opened the command's
          // stdin yet ("stdin is not open"): retry briefly instead of failing.
          for (let attempt = 0; ; attempt++) {
            try {
              await handle.stdin(stdin, { signal });
              break;
            } catch (error) {
              const notOpen = isZipboxError(error, "conflict") && /stdin is not open/i.test(error.message);
              if (!notOpen || attempt >= 20) throw error;
              await sleep(250, signal);
            }
          }
          await handle.closeStdin({ signal });
        }
        for await (const event of handle.events({ signal })) {
          if (event.type === "stdout" || event.type === "stderr") {
            onOutput(event.data);
          } else if (event.type === "gap") {
            onOutput(`[${event.message}]\n`);
          } else if (event.type === "exit") {
            return { exitCode: event.exitCode ?? (event.timedOut ? 124 : 137) };
          }
        }
        const record = await handle.get({ signal });
        return { exitCode: record.exitCode ?? 1 };
      } finally {
        signal.removeEventListener("abort", kill);
      }
  };
}

const TAILNET_JOIN_TIMEOUT_MS = 3 * 60_000;

/**
 * Join the box to the user's tailnet when an auth key is configured, so it can
 * reach a BB server that is only exposed on Tailscale. No-op without a key or
 * when the box is already connected.
 */
export async function joinTailnet(
  box: Sandbox,
  authKey: string | undefined,
  report: PluginMachineProviderProgress,
  signal: AbortSignal,
): Promise<void> {
  if (authKey === undefined || authKey.trim() === "") return;
  const current = await box.tailscale.status({ signal });
  if (current?.state === "connected") return;
  report.step("Joining your tailnet");
  await box.tailscale.connect(authKey.trim(), { signal });
  const deadline = Date.now() + TAILNET_JOIN_TIMEOUT_MS;
  let lastState: string | null | undefined = null;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const status = await box.tailscale.status({ signal });
    if (status?.state === "connected") {
      report.log(`Tailnet connected as ${status.dnsName ?? status.ipv4 ?? "box"}\n`);
      return;
    }
    if (status?.state !== lastState) {
      lastState = status?.state;
      report.log(`Tailscale: ${lastState ?? "pending"}\n`);
    }
    if (status?.state === "needsLogin" || status?.state === "failed") {
      throw new Error(
        `The box could not join the tailnet (${status.state}). Check the Tailscale auth key in plugin settings.`,
      );
    }
    await sleep(3_000, signal);
  }
  throw new Error(
    `The box did not join the tailnet within ${TAILNET_JOIN_TIMEOUT_MS / 60_000} minutes (last state: ${lastState ?? "unknown"}). A tailnet admin may need to approve the device.`,
  );
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
