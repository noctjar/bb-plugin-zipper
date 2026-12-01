# Zipper

Run [BB](https://getbb.app) threads and automations on [Zipbox](https://zipbox.ai) VMs.
A box keeps its files, tools and checkouts between runs. A paused box costs nothing.

> Zipper is an independent community plugin. It is not affiliated with, endorsed by, or supported by Zipbox (zipbox.ai).

![Boxes](screenshots/1-boxes.jpg)

## Features

### Boxes as BB machines

- Create a new box, or adopt a box you already have.
- Open a BB project on a box like any other BB machine.
- Pause, resume, restart and delete boxes from the **Zipper** page or `bb zipper`.
- Idle boxes pause after a time you set.
- A thread or automation that needs a paused box wakes it first.
- No SSH: Zipper installs the BB daemon through the Zipbox command API.
- Optional Tailscale auth key: new boxes join your tailnet so they can reach your BB server.

### Automation profiles

A profile is one scheduled job.

- **Targets:** one or more projects on boxes. The same job runs on each.
- **After run, per target:** keep the box on, pause it (now or after a delay), or pause it only if the run woke it. A pause waits for other BB threads and for agents that run on the box outside BB.
- **Harness and model:** Claude Code, Codex, Pi or Cursor.
- **Schedule:** every few minutes or hours, daily, specific days (Mon/Wed/Fri presets), monthly or cron, with the next run times shown.
- **Tools and keys:** CLI tools the job needs, and keys it reads as environment variables.
- **Permissions:** skip permission prompts, or allow only what the harness settings allow.
- Duplicate a profile to start a new one.

![Profile](screenshots/2-profile.jpg)

### Prepare

**Prepare** checks every target before the first run and fixes what it can:

1. Wake or adopt the box.
2. Give the BB daemon the box's Zipbox environment (git helper, saved keys).
3. Clone the project.
4. Install the harness and check its sign-in.
5. Install missing tools.
6. Open Zipbox's key form for missing keys.

It uses what is already on the box. When a step needs you, it gives you a link to the box desktop. Each run checks again and stops with a clear list instead of starting a broken thread.

![Prepare](screenshots/3-prepare.jpg)

### Notifications

- ntfy, or a webhook in JSON, Slack or Discord format. Webhooks can be HMAC-signed.
- Events: run started, run finished, run failed, box not ready, box paused.
- Optional AI summary: the run's own agent writes a short catch-up for the "Run finished" message.
- Tokens can come from a BB global variable. The value never passes through the plugin.

![Notify](screenshots/5-notify.jpg)

### Safe by default

Zipper never creates a box unless you allow it (`--create-box`, or a confirmation on the page). Box names count toward your Zipbox limit, even after you delete the box.

## Setup

```sh
npm install --include=dev
bb plugin install .
bb zipper setup --env-file ./zipbox.env   # ZIPBOX_API_KEY, optional TAILSCALE_AUTH_KEY
bb zipper account
```

Boxes must reach your BB server (Settings → Machines). If the server is only on your tailnet, set the Tailscale auth key.

## CLI

`bb zipper --help` lists all commands:

- Boxes: `boxes`, `create`, `adopt`, `pause`, `resume`, `wake`, `restart`, `delete`, `exec`, `doctor`
- Automations: `profiles`, `prepare`, `run`, `profile duplicate|delete`, `notify test`
- Account: `setup`, `account`, `github-login`

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `apiKey` (secret) | — | Zipbox account key |
| `apiUrl` | Zipbox default | Control-plane URL override |
| `defaultTier` | `s` | Tier for new boxes |
| `namePrefix` | `bb` | Prefix for generated box names |
| `idlePauseMinutes` | `30` | Pause idle BB machines; 0 = off |
| `onRemove` | `delete` | What removing a BB-created machine does to its box (`delete`, `pause`, `keep`). Adopted boxes are never deleted |
| `recreateMissing` | `false` | Create a new box when a machine's box was deleted outside BB |
| `linkBaseUrl` | — | Base URL for thread links in notifications |
| `tailscaleAuthKey` (secret) | — | Join new boxes to your tailnet |

## Read before you use it

- The BB daemon on each box runs agents with full access to that box.
- **Skip permissions** lets an unattended agent do anything on the box without asking.
- Zipper adds a systemd drop-in to the BB daemon on the box. It gives the daemon the Zipbox git helper and the keys you saved in Zipbox.

## License

MIT
