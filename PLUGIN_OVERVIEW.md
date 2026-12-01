Zipper runs your BB threads on Zipbox VMs (https://zipbox.ai). A box keeps its files, tools and checkouts between runs. A paused box costs nothing.

## What it does

- Creates a new box, or adopts a box you already have.
- Opens a BB project on a box as a normal BB machine.
- Pauses, resumes, restarts and deletes boxes from the **Zipper** page or the `bb zipper` CLI.
- Pauses idle boxes after a time you set.
- Wakes the box when an automation starts. It can also pause the box when the run ends.

## Automation profiles

A profile is one scheduled job. It holds:

- One or more targets: a project on a box. Each target has its own after-run choice: keep on, or pause after a delay.
- The harness (Claude Code, Codex, Pi or Cursor), the model and the prompt.
- A schedule: every few minutes or hours, daily, specific days, monthly or cron.
- The CLI tools and keys that the job needs.
- Notifications to ntfy or a webhook (JSON, Slack or Discord). An optional AI summary replaces the final reply in the "Run finished" message.

**Prepare** checks each box before the first run. It finds what is missing and fixes it: the BB daemon, the project checkout, the harness, its sign-in, tools and keys. It uses what is already on the box. When a step needs you, it gives you a link to the box desktop.

Zipper never creates a box unless you allow it in the profile.

## Requirements

- A Zipbox account and API key. Zipper keeps the key in BB secret settings.
- The box must reach your BB server. A Tailscale auth key joins new boxes to your tailnet.
- Projects need a git remote, so Zipper can clone them onto the box.

## Read before you use it

- The BB daemon on each box runs agents with full access to that box.
- **Skip permissions** lets an unattended agent do anything on the box without asking. The other choice allows only what the harness settings allow.
- Zipper adds a systemd drop-in to the BB daemon on the box. It gives the daemon the Zipbox git helper and the keys you saved in Zipbox.
- Keys stay in Zipbox. BB global variables stay in BB. Their values never pass through this plugin.

## Disclaimer

Zipper is an independent community plugin. It is not affiliated with, endorsed by, or supported by Zipbox (zipbox.ai).
