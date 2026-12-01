// The default follow-up that asks the run's own agent for a catch-up summary.
// Shared by the server (sends it) and the page (shows and lets you edit it).
export const DEFAULT_SUMMARY_PROMPT = `The run is finished. Write a short catch-up for someone who was not watching. It goes into a phone notification, so keep it scannable.

Use exactly this structure, as plain text (no code blocks, no tables), at most about 15 lines:

Outcome: <one line: succeeded, partly done or failed, and the result>
What happened:
- <the key steps or findings, most important first>
Changes made:
- <files, commits, packages, containers or services changed, with names and versions; or "none">
Needs attention:
- <errors, warnings, decisions or follow-ups for a person; or "nothing">
Next time: <anything the next run should know; leave this line out if nothing>

Rules:
- Be specific: names, versions, counts, paths.
- Say plainly if something did not work or was skipped.
- Do not repeat the original task.
- Do not run any more commands or change anything; only summarize what already happened.`;
