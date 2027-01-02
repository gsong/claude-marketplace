# browser

`/browser:chrome` drives a real Google Chrome with [agent-browser](https://github.com/vercel-labs/agent-browser). agent-browser attaches to Chrome over CDP, Chrome's remote debugging port. Google sign-ins accept a Chrome started this way. They reject a Chrome that agent-browser launches by itself, because that one reports `navigator.webdriver=true`.

## Skills

| Skill             | Trigger                                    | Description                                                          |
| ----------------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `/browser:chrome` | "use the browser", a page WebFetch refuses | Start or reach Chrome, then read and act on pages with agent-browser |
| `/browser:setup`  | "set this repo up for the browser"         | Write a repo's browser config, with a CDP port no other repo uses    |

## Modes

`/browser:chrome` runs the `connect` script, which picks a mode from two facts, plus a third on a Mac that borrows Shared Chrome:

- **Where the session runs.** It counts as the container when `AGENT_BROWSER_CDP` is set or the OS is not macOS. Otherwise it runs on the Mac. So a Mac session with `AGENT_BROWSER_CDP` set counts as the container, and `browser-start`, `scratch-chrome` and `ports claim` refuse to run there.
- **Whether the repo has `agent-browser.json`.** `connect` looks in the current directory and each one above it, and the nearest file wins. So a session inside a nested clone uses its workspace's file.

| Where     | `agent-browser.json` | Mode                                                                                                                         |
| --------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Mac       | yes                  | Persistent: runs `browser-start`, then drives the repo's persistent profile                                                  |
| Mac       | no                   | Scratch: starts Chrome on a throwaway profile in the session scratchpad, and deletes it when done                            |
| Container | yes                  | Remote: reaches the Mac's Chrome at `$AGENT_BROWSER_CDP`. If it is down, asks you to run `mise run browser:start` on the Mac |
| Container | no                   | Stops, and asks you to run `/browser:setup` in a session on the Mac                                                          |

### Shared Chrome

A Mac you sit at can share a repo's Chrome, with its sign-ins, with another Mac you reach through Rex. On the Mac with the sign-ins, set `AGENT_BROWSER_SHARE_TO` to the other Mac's Rex host label, then run `browser-share` from the repo root. It opens the repo's Chrome, then forwards its `cdp` port to the same port on that host. The forward runs in the foreground over the connection your Mac already holds, so the other Mac never connects back. Interrupt it to end the share. When that host has several Rex sessions, set `AGENT_BROWSER_SHARE_SESSION` to the label of the one that should keep the forward; `rex -S <host> ls` lists them. When that host's copy of the port is taken, usually by its own Chrome for the repo, `browser-share` stops and says so. It never quits a Chrome, so you quit that one on the host, then share again.

On the other Mac, set `AGENT_BROWSER_SHARED_FROM` to the sharing Mac's name. When the repo's port answers there and no Chrome on that Mac holds it, `connect` prints the mode `shared` and drives the forwarded Chrome. Otherwise it stops with exit 8 and asks which Chrome to use: the sharing Mac's, or this Mac's own. That Mac's own Chrome starts only with `connect --local`. `/browser:chrome` passes it only after the user picks it, and only for that session.

For the sharing Mac's Chrome, `connect --request` asks for it without you touching that Mac. It opens a short Rex block on this Mac that prints a terminal notification titled `share-request`, with the body `<chromeProfile> <cdp port>` from `agent-browser.json`. A watcher on the sharing Mac reads the notification from this Mac's Rex events, over the connection the sharing Mac already holds, and forwards its Chrome. `connect` waits about 30 seconds for the port to answer. If it never does, `connect` stops with exit 9: check the sharing Mac's notification, or run `browser-share` there by hand. When no Rex server runs on this Mac to carry the request, it stops with exit 10.

The watcher is `share-watcher`, and it runs on the sharing Mac. It answers only what `~/.config/agent-browser/share-allowlist` grants: one `<host> <chromeProfile>` line per grant, where the host is its Rex label as `rex hosts` lists it. It streams each named host's Rex events, and streams a host again 10 seconds after its stream ends, such as after the Mac sleeps. For each allowed request it opens the profile's Chrome on a port from the registry, or reuses the one already running, and forwards it to the requested port in the session the request came from. It shows a macOS notification for each share, refusal and failure. It appends each share to `~/.config/agent-browser/shares`, with the PID of the Chrome it started, or `-` for a Chrome that already ran.

The watcher closes a share that nobody uses. Every minute, it asks `lsof` whether any client holds a connection to each shared Chrome's port on the sharing Mac. Each agent session holds one through its forward while it lives. A request it answers for that Chrome starts the count again. Once a port has had no client for 30 minutes, the watcher stops that port's forwards and drops their lines. It also quits the Chrome, but only one it started, and only while `ps` still shows that PID as the Chrome on that port and profile. A Chrome you opened yourself keeps running. The watcher still quits a Chrome it started after that Chrome's forward ends, or after the watcher restarts. Tabs do not count, so a tab left open does not keep the Chrome alive; sign-ins survive, because they live in the profile. The next request starts Chrome again. A session that ends without cleaning up holds its connection until its helper process exits: at once when the session-end cleanup runs, or after 15 idle minutes otherwise (see [Session cleanup](#session-cleanup)). Set `SHARE_WATCHER_IDLE_SECONDS` and `SHARE_WATCHER_IDLE_CHECK_SECONDS` in the watcher's environment to change the 30 minutes and the minute.

`connect` prints the mode and the exact `agent-browser` command for it. That command uses `pnpm exec agent-browser` when the repo's `package.json` lists `agent-browser` in `dependencies` or `devDependencies`, and the global `agent-browser` otherwise.

## Set up a repo

Run `/browser:setup` in a Claude session on the Mac. It runs the `setup` script, which checks everything before it writes anything. It writes three files at the repo root, and merges into a file that already exists:

- `agent-browser.json` names the port Chrome listens on (`cdp`) and the profile directory (`chromeProfile`). Chrome keeps the profile's cookies in `~/.config/agent-browser/profiles/<chromeProfile>`, so the logins outlive each session. A profile name holds only lowercase letters, digits, `.`, `_` and `-`. Setup leaves an existing `agent-browser.json` as it is.
- `mise.toml` gets a `browser:start` task, so you can start Chrome from a terminal on the Mac.
- `.claude/settings.json` gets the marketplace and enables the plugin, so teammates get it when they trust the repo.

Commit the three files. Setup checks that git does not ignore `agent-browser.json`, and asks before it changes an ignore rule. In the container, setup stops and asks for the Mac, because it cannot see the Mac's port registry or Chrome processes.

Some repos have browser-only jobs, such as a consent screen or a menu item no API reaches. Put those in a `browser-notes` skill under `.claude/skills/`. Its body starts by loading `/browser:chrome`. In turn, `/browser:chrome` loads it once Chrome is up.

### Ports

Each repo needs its own port. Two repos on one port drive the same Chrome, so one repo's session acts with the other repo's logins.

The port registry, `~/.config/agent-browser/ports`, holds one `<port> <profile>` line per repo. Setup picks the first port in 10100-10199 that the registry does not list, no running Chrome holds, and nothing answers on. `browser-start` records its port each time it runs, so a repo set up by hand joins the registry on its next start. When the registry gives that port to another profile, `browser-start` warns and opens Chrome anyway.

Each `ports` run holds the lock file `~/.config/agent-browser/ports.lock` while it reads and writes the registry, so two runs at once cannot pick one port. A run killed outright can leave the file behind. The next run then waits 10 seconds and fails with the `rm` command that removes it. Until then, each `browser-start` waits those 10 seconds before it opens Chrome.

A throwaway Chrome from `scratch-chrome` takes the first port in 9300-9399 where no Chrome answers. The registry does not track these ports, so keep repo ports out of that range.

## Session cleanup

The agent cleans up when its task is done: it runs `agent-browser close`, and in scratch mode `scratch-chrome stop`. When a session ends before that, the plugin cleans up for it. `docs/adr/0003-browser-session-end-cleanup.md` at the marketplace root records why.

- Inside a Claude session, `connect` adds `--namespace <session id>` to the prefix. Every agent-browser session that the agent or its subagents open lands in that namespace, apart from other Claude sessions.
- `connect` writes `~/.config/agent-browser/sessions/<session id>`. It names the Claude that ran it, with its start time, the repo root, and each scratch profile it started.
- When the session ends, the plugin's SessionEnd hook runs `session-end`. It closes every agent-browser session in the namespace, stops each recorded scratch Chrome, and deletes the file. It runs in the background, since Claude Code gives SessionEnd hooks 1.5 seconds. Closing the terminal pane counts as ending the session. The hook skips `/clear` and `/resume`, since work can go on after them.
- Each `connect` also cleans up after every other session whose Claude has exited, such as one killed outright. It checks again just before it cleans up, so a session resumed under the same ID keeps its file once its own `connect` has run.
- `connect` and `session-end` take a lock on the session's file, `<session id>.lock`, before they write or clean up the file. So two subagents that start scratch Chromes at once both get recorded. A run killed outright can leave the lock behind. The next run waits 10 seconds, then names the `rm` command that removes it.
- `connect` adds `--idle-timeout 15m` to the prefix. agent-browser exempts a Chrome it attaches to from its own default timeout, so without it a helper that nothing cleaned up stays attached for good. A helper that times out in a live session starts again on the next command.

`close` detaches from Chrome and never quits it, so cleanup leaves a persistent, remote or shared Chrome running. It quits only a scratch Chrome, through `scratch-chrome stop`.

### Idle persistent Chrome

While a Chrome runs with its debugging port open, any program on that Mac can drive it and use its sign-ins. So a persistent Chrome that `connect` opened quits once it is idle, on every Mac. `docs/adr/0004-idle-persistent-chrome-quits.md` records why.

- `connect` runs `browser-start --quit-when-idle`. When that opens Chrome, it starts `quit-idle` in the background. No launchd agent is needed.
- Every minute, `quit-idle` asks `lsof` whether any client holds a connection to the port. After 30 minutes with none, it quits that Chrome. Open tabs do not count. The sign-ins stay in the profile.
- Each `connect`, and each request the share watcher answers for that Chrome, starts the count again.
- A Chrome you opened with `mise run browser:start` or `browser-share` stays open. Running either one while `connect`'s Chrome is up also keeps that Chrome open.
- `~/.config/agent-browser/idle/<port>` marks each watched Chrome, with its PID and the PID of its `quit-idle`.

Set `BROWSER_IDLE_SECONDS` and `BROWSER_IDLE_CHECK_SECONDS` where `connect` runs to change the 30 minutes and the minute.

## Profile safety

Losing a persistent profile means signing in to every service again. The plugin guards it four ways:

- Nothing in the plugin deletes, moves, renames, or resets anything under `~/.config/agent-browser/profiles/`.
- `quit-idle` and the share watcher quit only a Chrome the plugin opened, after `ps` confirms its PID, port and profile.
- `browser-start` never kills Chrome. When a Chrome on another profile holds the port, it exits 1 and names both profiles.
- `scratch-chrome stop` deletes only a `chrome-*` directory inside a directory named `scratchpad`. It resolves symlinks and `..` first, and it refuses every other path.

The tests in `tests/` check the last two, against stand-ins for `ps`, `curl`, and `open`.

## Prerequisites

- macOS with Google Chrome.
- agent-browser 0.38 or later, installed globally or pinned in the repo's `package.json`. Older versions may spawn their own headless Chrome when nothing answers on the port.
- `curl`.
- `git`, for `/browser:setup`, which finds the repo root and checks the ignore rules.
- Node.js, optional. Without it `connect` cannot tell whether the repo pins agent-browser, so it uses the global one.
- `jq`. macOS 15 and later ship it as `/usr/bin/jq`.
- [mise](https://mise.jdx.dev), for `/browser:setup` and the `browser:start` task.
- Rex, for `browser-share` only.

## Installation

```
/plugin marketplace add gsong/claude-marketplace
/plugin install browser@gsong-marketplace
```
