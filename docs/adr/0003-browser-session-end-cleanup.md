# Browser plugin cleans up on SessionEnd, keyed by session ID

The browser plugin used to rely on the agent to clean up when its task was done. The agent ran `agent-browser close`, and in scratch mode `scratch-chrome stop`. A session that ended any other way left its agent-browser helpers attached to Chrome. We thought agent-browser's 1-hour idle timeout ended them. It does not apply to a Chrome agent-browser attaches to, so they stayed attached for good. The share watcher's 30-minute count never started, and a dead session kept a Shared Chrome up. A scratch Chrome stayed up until someone quit it.

We now clean up from the Claude session's ID, `CLAUDE_CODE_SESSION_ID`:

- `connect` adds `--namespace <session id>` to the prefix it prints. Every agent-browser session that the main agent or its subagents open lands in that namespace.
- `connect` writes `~/.config/agent-browser/sessions/<session id>`. It holds the PID and start time of the Claude that ran it, the repo root, and each scratch profile it started.
- A plugin SessionEnd hook runs `agent-browser --namespace <id> close --all`, then `scratch-chrome stop` for each recorded profile, then deletes the file. It skips the `clear` and `resume` reasons, and any input that carries an `agent_id`.
- Each `connect` also does the same for every other session file whose Claude has exited: its PID is gone, or its start time changed because macOS reused the PID.
- `connect` and the cleanup take a per-session lock before they write or clean up a session file. Without it, two subagents that ran `connect` at once could each rewrite the file, and one scratch profile would go unrecorded. A cleanup that the sweep started checks again, under the lock, that the Claude has exited. A resumed session keeps its ID, and its `connect` may have rewritten the file since the sweep read it.
- `connect` adds `--idle-timeout 15m` to the prefix. This catches what the rest misses: a Claude killed with SIGKILL, and `/clear` and `/resume`.

`close` detaches from a Chrome that agent-browser did not launch, and never quits it. So the hook never quits a persistent, remote or shared Chrome. `scratch-chrome stop` keeps its own check, which refuses every path but a `chrome-*` directory in a scratchpad.

## Facts this rests on

Checked on 2026-12-17:

- Closing a Rex pane that runs Claude fires SessionEnd at once, with reason `other`. A detached child of the hook kept running after Claude exited. The docs give SessionEnd hooks a shared 1.5-second budget that a plugin cannot raise, so the hook starts the cleanup detached and returns.
- `CLAUDE_CODE_SESSION_ID` is set in Bash tool calls and matches the hook's `session_id` (Claude Code env-var docs).
- `agent-browser --namespace A close --all` closed both sessions in namespace A in 59 ms. It left namespace B's session running, and Chrome up.
- agent-browser exempts "user-attached browsers" from its 1-hour default idle timeout, and `--cdp` attaches. A session with no timeout set was still attached after 10 seconds idle. One with `--idle-timeout 4s` was gone. So before this change, a dead session's helper never exited, and it kept a Shared Chrome up for good.
- After a helper timed out, the next command started a new one. Both a `--pin-tab` subagent session and the main session came back on their own tabs. This was one run.
- `agent-browser session id --scope worktree` hashes the worktree path. Two Claude sessions in one repo get the same name, so the hook cannot close "this repo's session" without the namespace.

## Considered options

- **Record each agent-browser session name in the state file.** Rejected: the main agent invents its subagents' names after `connect` runs, so their sessions would be missed.
- **Act on `/clear` and `/resume` too.** Rejected: work can go on after them, and the hook would close sessions still in use. After those, the helpers wait for the idle timeout. A scratch Chrome waits for the first `connect` after that Claude exits, because `/clear` gives the session a new ID, and the hook then looks for a file under the new ID.
- **Sweep scratch Chromes that are old and have no CDP client.** Rejected: a live session that paused past the idle timeout looks the same, and the sweep would quit a Chrome it still needs. Whether the Claude that started it is alive is the signal that tells them apart.

## Consequences

- A Claude killed with SIGKILL leaves its helpers for up to 15 idle minutes, and its scratch Chrome until the next `connect` on that machine.
- A live session that waits more than 15 minutes between browser commands loses its helper. The next command starts a new one.
- `connect` run by hand, with no `CLAUDE_CODE_SESSION_ID`, prints no namespace and writes no file, as before.
- A session file that never found its Claude ancestor holds no PID, so no sweep removes it. The hook still does.
  This happens when Claude does not run as the native `claude` binary, such as an npm install, which `ps` lists as `node`. It also happens in a container image that has no `ps`.
- The sweep compares the recorded PIDs with the processes on its own machine. If a container ever shares the Mac's `~/.config/agent-browser`, a `connect` in the container would treat live Mac sessions as exited. The plugin does not share that directory today.
- A resumed session that has not run `connect` yet still names its old, exited Claude. A sweep in that gap closes its namespace, and its helpers start again on the next command.
