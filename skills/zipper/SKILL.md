---
name: zipper
description: Create, adopt, pause, resume, restart and delete Zipbox VMs as BB machines, start threads on them, and wake them from automations with `bb zipper`.
---

# Zipbox machines

The Zipbox plugin turns Zipbox boxes (long-lived Linux VMs, `<name>.zbox.sh`)
into BB machines. Each BB machine with kind "Zipbox" is backed by exactly one box.

Setup: the plugin needs a Zipbox account key (`zb_…`). Never print it. Set it with
`bb plugin config zipper set apiKey <key>` or in Settings → Plugins → Zipper.
`bb zipper account` checks the connection. The box must be able to reach this BB
server (Settings → Machines → server access). If the server is only on Tailscale,
set the `tailscaleAuthKey` setting so new boxes join the tailnet first.

## Commands

```sh
bb zipper boxes [--json]                     # every box, its status, and its BB machine (if any)
bb zipper create [--name N] [--tier s] [--no-wait]   # new box + BB machine
bb zipper adopt BOX [--no-wait]              # make an existing box a BB machine (never deleted by BB)
bb zipper pause TARGET                       # BB drains work, then pauses the box (no billing)
bb zipper resume TARGET                      # resume and wait for the BB daemon
bb zipper wake TARGET                        # idempotent: make sure it is running and connected
bb zipper restart TARGET                     # hard reboot; the BB daemon is restarted
bb zipper delete TARGET --yes                # remove the BB machine and delete the box (30-day recovery)
bb zipper run --project P --prompt "…" [--box N] [--tier m] [--title T] [--provider ID] [--model ID]
bb zipper doctor TARGET [--project P] [--provider ID] [--check-only]   # readiness: fixes what it can, lists what is needed
bb zipper exec TARGET [--timeout 2m] -- CMD ARGS…                      # run a command on a running box
bb zipper github-login TARGET --env-file FILE                          # GITHUB_TOKEN from a dotenv file → box (stdin only)
bb zipper setup --env-file FILE                                         # ZIPBOX_API_KEY / TAILSCALE_AUTH_KEY → secret settings
```

## Never create a box without asking

Every box name counts toward the user's Zipbox limit (250), even after the box is deleted.
Ask the user before anything that creates a box. In the CLI, creation only happens with
`--create-box` (prepare, run, doctor) or `bb zipper create`; automations never create boxes,
and recreating a box deleted outside BB is off unless the user enables `recreateMissing`.
Adopting, waking and pausing existing boxes needs no confirmation.

## Preparing an automation (do what we can, list what the user must do)

```sh
bb zipper prepare --profile NAME --description "what it is for" --box BOX --project P --provider claude-code \
  --tool jq --tool 'mytool=<install command>' --secret TAVILY_API_KEY \
  --permissions skip|settings --prompt "…" --cron "0 6 * * *" [--timezone America/Chicago] \
  [--create-box] [--check-only]
bb zipper profiles
bb zipper run --profile NAME            # what the booked automation runs
bb zipper profile duplicate NAME [NEW_NAME]  # copy without its automation
bb zipper profile delete NAME
```

Targets: a profile can run the same job on several project+box pairs, e.g.
`--target proj_a=server-1 --target proj_b=server-2` (repeat `--target`; it replaces the list;
`--project/--box` still set a single target). Harness, tools, keys, permissions, prompt and
schedule apply to every target. Prepare runs the full preflight on each target and enables the
automation only when all are ready. Each run checks every target, starts one thread per ready
target, and fails (naming the targets) if any is not ready. The booked automation lives in the
first target's project.

After each run, per target (so each box can differ): `keep` (default) leaves the box on;
`pause` pauses it once that run's thread finishes; `restore` pauses only if the run had to wake
it. An optional wait delays the pause: `--target proj=box:pause:30m` (or `:2h`, `:1h30m`), or
`--after-run pause --pause-delay 30m` for every target (`bb zipper run` accepts both as one-off
overrides). Before pausing it waits for: the run's thread, the wait, any other BB thread on that machine
that is pending/starting/active/stopping (a person's, another automation's, another agent's),
and agent harness processes on the box that BB did not start (claude, codex, pi, cursor-agent,
opencode… in a Zipbox terminal or SSH). Other programs (servers, cron, containers) are not waited
for; a pause freezes them. BB then drains its own work (up to 5 min). Busy for 6 h past the wait:
the pause is given up. Checked once a minute.

Notifications (`notify` on the profile): ntfy (`--ntfy TOPIC` or `--ntfy https://server/TOPIC`) and
webhooks (`--webhook URL --webhook-format json|slack|discord`), for events
started, finished, failed, not_ready, paused (`--notify-on`, default finished,failed,not_ready;
`--no-notify` removes all). Tokens/signing secrets are set on the Zipper page (write-only) and
stored outside the profile; signed webhooks carry `X-Zipper-Signature: sha256=<HMAC of body>`.
JSON payload: version, event, title, message (final reply / error / what is missing), occurredAt,
profile{name,description}, target{projectId,projectName,box,boxUrl,hostId}, thread{id,url,title},
run{startedAt,finishedAt,durationSeconds,status}, automation{id,cron,timezone}, needs[]. Links use
the `linkBaseUrl` setting, else BB's app URL, else BB_EXTERNAL_URL. BB global variables (Settings → Machines → Environment, plus project overrides) reach every
session BB starts on a box (agent threads, BB terminals), so jobs can use them (e.g. $NTFY_API_KEY)
without adding them to Zipbox; the Keys preflight counts them. BB never shows their values to
plugins, so a notification token from a BB variable (`--ntfy-token-var NTFY_API_KEY`, or the
"Access token" choice on the page; webhooks: "Authorization from a BB variable") is sent from a
short BB terminal on the run's box, or the BB server's machine when the box is off.
`bb zipper notify test PROFILE`
sends a sample to every channel. `--summary on`: after a run's turn ends, the same thread gets a
follow-up asking for a structured catch-up (Outcome / What happened / Changes made / Needs
attention / Next time; editable on the Zipper page); the "finished" notification then carries it
as `message` and `summary`, with the run's own last message in `finalReply`. An after-run pause
waits for it. If the summary turn fails, the final reply is sent instead. Notification failures are logged and never block a run.

Prepare saves the profile and runs the preflight. It does everything that needs no user input:
adopts/wakes the box, gives the BB daemon the box's Zipbox login environment (git credentials,
`zipbox keys`, Zipbox-metered provider keys, PATH; via a systemd drop-in), clones the project,
installs the harness with ZipOS's `zipbox-install-agent` (BB's installer as fallback), installs
missing tools (built-in apt/npm/uv recipes or the given command), and opens Zipbox's own key
form in the user's dashboard for missing secrets (values never pass through BB or chat). It
then prints "Before this can run, you need to: …" with only what is left (typically: sign the
harness in, fill a key). With `--cron` it books a script automation; it stays paused until
the list is clear, and re-running `bb zipper prepare --profile NAME` enables it once ready.
Each run re-checks and repairs drift, and fails at once with the list instead of starting a
thread that cannot work. The Zipbox page has the same flow under "Automation profiles",
with "Open terminal" for sign-ins.

Permissions: unattended runs cannot answer permission prompts, so every profile must choose.
Ask the user; never pick `skip` for them. `skip` runs threads with full permissions; for Claude
Code the daemon gets IS_SANDBOX=1 (it runs as root) and a human must accept the warning once on
the box (`IS_SANDBOX=1 claude --dangerously-skip-permissions`; detected through
`skipDangerousModePermissionPrompt` in ~/.claude/settings.json). `settings` means only what the
agent's settings allow; prepare reports the allow rules it finds (project .claude/settings.json,
~/.claude/settings.json) and warns when there are none.

When a step needs the Zipbox web UI (harness sign-in, keys, GitHub connection), give the user the
box link `https://zipbox.ai/os/<box id>`: prepare/doctor print it on every such step and in the
header, and `bb zipper boxes` lists each box's link.

Pi ships with ZipOS. On metered boxes Zipbox supplies provider keys billed to Zipbox credits,
which count as signed in.

## Only collect what is missing

Before asking the user for any credential, run `bb zipper doctor BOX --project P --provider ID`
(or prepare `--check-only`). It reuses what the box already has and lists only what is missing.
For a GitHub token, collect it with `bb secret request … --write-env FILE`, pass the file to
`bb zipper github-login BOX --env-file FILE`, then delete the file. For job secrets prefer
Zipbox keys (prepare opens the form).

TARGET is a box name, box id, or BB machine id (`host_…`). Tiers: xs, s, m, l, xl, xxl.
Every command accepts `--json` and `--help`.

## Projects on a box

- New box with the project: `bb thread spawn --project P --environment-provider zipbox --prompt "…"`,
  or pick "New Zipbox" in the environment picker. Core clones the project onto the box.
- Existing box: adopt it (`bb zipper adopt BOX`), then choose that machine in the
  environment picker, or use `bb zipper run --project P --box BOX --prompt "…"`.

## Automations

Core wakes a paused Zipbox machine by itself when a thread on it gets a message, so an
agent automation that targets an existing environment or thread on a Zipbox machine
just works: the box resumes, the daemon reconnects, then the turn runs. A box paused
or deleted on zipbox.ai (outside BB) is detected and woken (or recreated, when the
`recreateMissing` setting is on) before the message is dispatched.

For "use this box, or create it if it does not exist", use a script automation:

```sh
bb automation create --project P --name "Nightly on build-box" --cron "0 3 * * *" \
  --script 'bb zipper run --project P --box build-box --prompt "Run the nightly checks"'
```

`bb zipper run --box` wakes the box if it is paused, adopts it if it is not a BB machine
yet, creates it if it does not exist, then starts the thread on it. Without `--box` it
creates a new box per run (remember `onRemove` decides what happens when that machine is
removed). To only make sure a box is up before other steps, run `bb zipper wake BOX`.

## Lifecycle rules

- Idle pause: BB pauses a Zipbox machine after `idlePauseMinutes` (default 30) with
  no thread or terminal activity. 0 turns it off. Paused boxes bill nothing.
- Removing a BB machine follows `onRemove` (`delete` by default, recoverable for 30
  days; `pause`; or `keep`). Adopted boxes are never deleted.
- A recreated box (after an outside delete) has no project checkout; start a new
  thread to clone the project again.
- Creating boxes and running them uses Zipbox credits. Get the user's go-ahead before
  creating boxes during testing.
