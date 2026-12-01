// Help text for the (i) buttons: what each setting does, plus good-to-knows.
import type { ReactNode } from "react";
import { InfoButton, InfoList } from "@/components/ui/info";

function Help({ title, what, lists }: { title: string; what: ReactNode; lists?: { heading: string; items: ReactNode[] }[] }) {
  return (
    <InfoButton title={title}>
      <p>{what}</p>
      {(lists ?? []).map((list) => (
        <InfoList key={list.heading} heading={list.heading} items={list.items} />
      ))}
    </InfoButton>
  );
}

export const HELP = {
  description: (
    <Help
      title="Description"
      what="A sentence about what this automation is for. It is shown under the profile's name in the list and included in notifications."
      lists={[{ heading: "Tip", items: ["Say what it does and why, e.g. “Check both VPS for Linux updates and restart the web container”."] }]}
    />
  ),
  profileName: (
    <Help
      title="Profile name"
      what="The profile's id. The CLI and the booked automation use it (bb zipper run --profile NAME)."
      lists={[
        {
          heading: "Good to know",
          items: [
            "Lowercase letters, digits and hyphens.",
            "Saving under a new name creates a new profile; the old one stays until you delete it.",
          ],
        },
      ]}
    />
  ),
  harness: (
    <Help
      title="Harness"
      what="The coding agent that runs each turn on the box."
      lists={[
        {
          heading: "Good to know",
          items: [
            "Pi ships with ZipOS. Claude Code, Codex and Cursor are installed by Prepare with ZipOS's own installer.",
            "Each box needs the harness signed in once, or an API key in Zipbox keys. Metered Zipbox boxes come with provider keys billed to your Zipbox credits.",
          ],
        },
      ]}
    />
  ),
  targets: (
    <Help
      title="Targets"
      what="Where the job runs: each target is a BB project on a Zipbox box. Every run starts the same prompt on all targets, each in its own thread."
      lists={[
        {
          heading: "How runs treat targets",
          items: [
            "Prepare checks and fixes every target. The automation is only enabled when all of them are ready.",
            "A run starts a thread on each ready target. If any target is not ready, that target is skipped, you are notified, and the run is marked failed.",
            "Harness, tools, keys, permissions, prompt and schedule are shared by all targets.",
          ],
        },
        {
          heading: "Good to know",
          items: [
            "Projects need a git remote: the box clones them.",
            "Creating a new box uses one of your Zipbox box names, even if you delete it later. Prefer existing boxes.",
          ],
        },
      ]}
    />
  ),
  afterRun: (
    <Help
      title="After run"
      what="What happens to each box when its run is done. Set per target, so one box can stay on while another pauses."
      lists={[
        {
          heading: "Options",
          items: [
            <><b>keep on</b>: nothing changes. The idle setting (default 30 min without activity) may still pause it later.</>,
            <><b>pause</b>: pause once the run's thread has finished, after the optional wait.</>,
            <><b>pause if it was off</b>: pause only if this run had to wake the box. A box you were already using stays on.</>,
          ],
        },
        {
          heading: "Before it pauses, it waits for",
          items: [
            "The run's own thread to finish, then the wait you set (checked once a minute).",
            "Any other BB thread on that box that is queued or working: one you started by hand, another automation, or an agent BB is running there.",
            "Agents running on the box outside BB: claude, codex, pi, cursor-agent, opencode and similar, started in a Zipbox terminal or over SSH.",
            "BB then lets running work finish (up to 5 minutes) before the box stops.",
          ],
        },
        {
          heading: "Good to know",
          items: [
            "If the box stays busy for 6 hours past the wait, the pause is given up rather than interrupting anyone.",
            "Other programs (servers, cron jobs, containers) are not waited for. A pause freezes them until the box resumes.",
            "Paused boxes bill nothing and wake by themselves when a thread or the next run needs them.",
          ],
        },
      ]}
    />
  ),
  model: (
    <Help
      title="Model"
      what="Which model the harness uses. The list comes from BB for the chosen harness, on the first target's box."
      lists={[{ heading: "Tip", items: ["Leave it on the harness default unless the job needs a specific model. Custom… takes any id the harness accepts."] }]}
    />
  ),
  schedule: (
    <Help
      title="Schedule"
      what="When the automation runs. Prepare books it as a BB automation that runs bb zipper run --profile NAME."
      lists={[
        {
          heading: "Good to know",
          items: [
            "Times are in the time zone shown; the preview lists the next runs.",
            "The automation stays paused until every target is ready, and turns on when you Prepare again.",
            "Choosing No schedule and preparing pauses an existing automation (it is kept).",
            "Monthly stops at the 28th so it runs every month.",
          ],
        },
      ]}
    />
  ),
  tools: (
    <Help
      title="CLI tools"
      what="Commands the job needs on the box. Prepare checks each one and installs what is missing, on every target box."
      lists={[
        {
          heading: "Good to know",
          items: [
            "Common tools (jq, rg, gh, ffmpeg, docker, playwright, uv, …) have built-in recipes: leave the install command empty.",
            "For anything else, give the install command (bash, runs as root), e.g. curl -fsSL https://example.com/install.sh | sh.",
            "Runs re-check tools, so a missing tool is reinstalled before the agent starts.",
          ],
        },
      ]}
    />
  ),
  keys: (
    <Help
      title="Keys"
      what="Environment variables the job reads, such as API tokens. Values are stored by Zipbox (zipbox keys), never in BB or in this profile."
      lists={[
        {
          heading: "Good to know",
          items: [
            "Missing keys open Zipbox's key form in your Zipbox dashboard. Fill them there, then Prepare again.",
            "Keys reach the agent's shell on the box, e.g. $TAVILY_API_KEY in a command it runs.",
            "Keys are per box: with several targets, each box needs them.",
          ],
        },
      ]}
    />
  ),
  permissions: (
    <Help
      title="Permission prompts"
      what="Unattended runs have nobody to approve a permission prompt, so a run that hits one stops."
      lists={[
        {
          heading: "Choose",
          items: [
            <><b>Skip permissions</b>: the agent can do anything on the box without asking. Simplest for automations; only use it on boxes that hold nothing you can't lose. Claude Code needs a person to accept its warning once per box.</>,
            <><b>Only what settings allow</b>: the agent may only use what its settings allow (Claude Code: permissions.allow). Safer, but list everything the job does, or runs stop.</>,
          ],
        },
      ]}
    />
  ),
  prompt: (
    <Help
      title="Prompt"
      what="The first message of every run's thread, sent to the agent exactly as written."
      lists={[
        {
          heading: "Tips",
          items: [
            "Say what done looks like and what to report, e.g. “Reply with a one-line summary”. The final reply is what notifications show.",
            "Variables like $NAME are not filled in by BB; they work when the agent runs a shell command containing them.",
          ],
        },
      ]}
    />
  ),
  notify: (
    <Help
      title="Notify"
      what="Get a message when runs start, finish, fail, are skipped, or when a box is paused after a run."
      lists={[
        {
          heading: "Channels",
          items: [
            <><b>ntfy</b>: push notifications to your phone. Install the ntfy app, subscribe to the topic, done. On ntfy.sh anyone who knows the topic can read it, so use a hard-to-guess topic (Generate) or your own server with a token.</>,
            <><b>Webhook</b>: an HTTP POST. JSON sends the full payload; Slack and Discord send their incoming-webhook format.</>,
          ],
        },
        {
          heading: "Good to know",
          items: [
            "Tokens and signing secrets are stored in the plugin, not in the profile, and are never shown again.",
            "With a signing secret, webhooks carry X-Zipper-Signature: sha256=HMAC of the body.",
            "Failed sends are logged and never block a run. Use Send test after setting up.",
            "“Run finished” carries the agent's final reply. With the AI summary on, the same agent writes a structured catch-up after the run, and that is sent instead (the payload keeps both).",
          ],
        },
      ]}
    />
  ),
  prepare: (
    <Help
      title="Prepare"
      what="Saves the profile and gets every target box ready now: wakes or adopts it, clones the project, installs the harness and tools, and picks up keys Zipbox already has. Then it lists only what is left for you."
      lists={[
        {
          heading: "Good to know",
          items: [
            "Safe to run again at any time; it only changes what is missing.",
            "It may restart the BB daemon on a box to pass on new keys or tools, but never while a thread there is running.",
            "Check only reports without changing anything or saving the profile.",
          ],
        },
      ]}
    />
  ),
  boxPause: (
    <Help
      title="Pause, resume, restart, delete"
      what="Actions on the Zipbox box itself."
      lists={[
        {
          heading: "Good to know",
          items: [
            <><b>Pause</b>: stops billing; files and installed software are kept. For a BB machine, BB first lets running threads, setup scripts and terminals finish (up to 5 minutes).</>,
            <><b>Resume</b>: a recently paused box is back in about a second. One moved to cold storage boots from it (under a minute for xs, longer for larger disks).</>,
            <><b>Restart</b>: hard reboot; files survive, running programs do not. BB's daemon is started again.</>,
            <><b>Delete</b>: Zipbox keeps a recoverable copy for 30 days, but the box name stays used and counts toward your limit.</>,
            "BB pauses idle BB machines after the idle time in plugin settings (default 30 min).",
          ],
        },
      ]}
    />
  ),
};
