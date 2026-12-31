// Shared by the script suites. Not a test file: CI runs *.test.mjs only.
//
// Each test runs a script as a subprocess with stand-ins for the commands
// that touch the Mac: uname, curl, ps, lsof and open, plus mise, rex and
// agent-browser. The stand-ins read and write a state directory, so a test
// decides which ports answer and which Chrome processes ps lists, then reads
// back what open was asked to start.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "skills",
  "chrome",
  "scripts",
);

export const CHROME =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const STUBS = {
  uname: `echo "\${STUB_UNAME:-Darwin}"`,
  // Logs its arguments, one call per line. Knows two probes: Chrome's
  // DevTools endpoint, /json/version, and the bare port, /. Answers as the
  // test, or the open stand-in, set the port: up, or timed out (exit 28). A
  // port with no state refuses the connection (exit 7). Each call first waits
  // as long as the test set. From the container, it also knows the probe of
  // the Mac's Chrome at $AGENT_BROWSER_CDP, which answers when the test says.
  curl: `
echo "$*" >>"$STUB_STATE/curl.log"
[ ! -e "$STUB_STATE/curl-delay" ] || sleep "$(cat "$STUB_STATE/curl-delay")"
if [ -n "\${AGENT_BROWSER_CDP:-}" ] && [ "$*" = "-sf --max-time 10 $AGENT_BROWSER_CDP/json/version" ]; then
  [ -e "$STUB_STATE/mac-chrome" ] || exit 7
  echo '{"Browser": "Chrome"}'
  exit 0
fi
url='http://127\\.0\\.0\\.1:([0-9]+)'
devtools="^-sf --max-time 10 $url/json/version\\$"
bare="^-s --max-time 1 $url/\\$"
if [[ $* =~ $devtools ]]; then
  reply='{"Browser": "Chrome"}'
elif [[ $* =~ $bare ]]; then
  reply=
else
  unexpected "$@"
fi
case $(cat "$STUB_STATE/port-\${BASH_REMATCH[1]}" 2>/dev/null) in
  up) [ -z "$reply" ] || echo "$reply" ;;
  timeout) exit 28 ;;
  *) exit 7 ;;
esac`,
  // Lists the processes the test set up, when asked for the columns the test
  // wrote them in. A list with no processes looks the same in any columns.
  // Asked for one PID's command line, it asks the real ps: the PIDs a test
  // hands a script belong to real processes the test started. A list of
  // fake-chrome processes answers in both column sets, as real ps does.
  ps: `
if [ $# -eq 5 ] && [ "$1 $2 $3 $4" = "-ww -o command= -p" ]; then
  exec /bin/ps "$@"
fi
# One column of one PID, such as its parent or start time, the same way.
if [ $# -eq 4 ] && [ "$1" = -o ] && [ "$3" = -p ]; then
  exec /bin/ps "$@"
fi
[ $# -eq 2 ] && [ "$1" = -axo ] || unexpected "$@"
[ -e "$STUB_STATE/ps" ] || exit 0
columns=$(cat "$STUB_STATE/ps-columns")
if [ "$2" = command= ] && [ -e "$STUB_STATE/ps-real" ]; then
  cut -d' ' -f2- "$STUB_STATE/ps"
  exit 0
fi
[ "$2" = "$columns" ] || unexpected "$@"
cat "$STUB_STATE/ps"`,
  // Stands in for a Chrome browser process on the port and profile
  // directory: ps lists it with its PID, and its port answers. TERM quits it,
  // as it quits Chrome, and takes it off the list and the port down.
  "fake-chrome": `
port=$1 profile=$2
echo "$$ ${CHROME} --remote-debugging-port=$port --user-data-dir=$profile" >>"$STUB_STATE/ps"
echo pid=,command= >"$STUB_STATE/ps-columns"
touch "$STUB_STATE/ps-real"
echo up >"$STUB_STATE/port-$port"
quit() {
  grep -v "^$$ " "$STUB_STATE/ps" >"$STUB_STATE/ps.$$" || true
  mv -f "$STUB_STATE/ps.$$" "$STUB_STATE/ps"
  rm -f "$STUB_STATE/port-$port"
  kill "$sleeper"
  exit 0
}
trap quit TERM
sleep 600 &
sleeper=$!
wait "$sleeper"`,
  // Logs each call as "<working directory>: <arguments>", one per line.
  "agent-browser": `
echo "$PWD: $*" >>"$STUB_STATE/agent-browser.log"`,
  // Knows one call: the question setup asks about the browser:start task. It
  // answers with the task the test set, fails with the message the test set,
  // or, by default, finds no task, as real mise does.
  mise: `
[ "$*" = "tasks info browser:start --json" ] || unexpected "$@"
if [ -e "$STUB_STATE/mise-error" ]; then
  cat "$STUB_STATE/mise-error" >&2
  exit 1
fi
if [ -e "$STUB_STATE/mise-task" ]; then
  cat "$STUB_STATE/mise-task"
  exit 0
fi
echo "mise ERROR Task not found: browser:start, use \\\`mise tasks ls --all --hidden\\\` to list all tasks" >&2
exit 1`,
  // Logs its arguments, one call per line. A forward runs until interrupted,
  // so the stand-in returns at once, as if the user closed it. When the test
  // set an error, rex prints it and fails, as it does when it cannot listen.
  // When the test lets rex open blocks, rex run runs the command after --,
  // as a block would, and keeps what it printed. When the test plays a
  // watcher that grants, the granted port then comes up, after the
  // watcher's delay. rex events replays the lines the test wrote for the
  // host once, then keeps the stream open, unless the test ends streams.
  rex: `
echo "$*" >>"$STUB_STATE/rex.log"
if [[ " $* " == *" events "* ]]; then
  host=
  for ((i = 1; i < $#; i++)); do
    [ "\${!i}" != -S ] || { j=$((i + 1)) && host=\${!j}; }
  done
  if [ -e "$STUB_STATE/events-$host" ]; then
    cat "$STUB_STATE/events-$host"
    mv "$STUB_STATE/events-$host" "$STUB_STATE/events-$host.sent"
  fi
  [ ! -e "$STUB_STATE/streams-end" ] || exit 0
  trap 'exit 0' TERM
  sleep 30 &
  wait
  exit 0
fi
if [ "\${1:-}" = run ] && [ -e "$STUB_STATE/rex-blocks" ]; then
  while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
  shift
  "$@" >>"$STUB_STATE/block-output"
  if [ -e "$STUB_STATE/watcher-grants" ]; then
    port=$(cat "$STUB_STATE/watcher-grants")
    delay=$(cat "$STUB_STATE/watcher-delay" 2>/dev/null || echo 0)
    (sleep "$delay" && echo up >"$STUB_STATE/port-$port") </dev/null >/dev/null 2>&1 &
  fi
  exit 0
fi
if [ -e "$STUB_STATE/rex-runs" ]; then
  # A forward says where it listens, once it listens, unless the test
  # makes it hang.
  [[ " $* " != *" forward "* ]] || [ -e "$STUB_STATE/forward-hangs" ] ||
    echo "127.0.0.1:0"
  stopped() {
    echo "stopped by $1" >>"$STUB_STATE/rex.log"
    kill "$sleeper"
    exit 1
  }
  for sig in HUP INT TERM; do trap "stopped $sig" "$sig"; done
  # A trapped signal ends wait, so ignore TERM outright.
  [ ! -e "$STUB_STATE/rex-ignores-term" ] || trap '' TERM
  sleep 30 &
  sleeper=$!
  wait "$sleeper"
  exit 0
fi
[ -e "$STUB_STATE/rex-error" ] || exit 0
cat "$STUB_STATE/rex-error" >&2
exit 1`,
  // Knows one question: which processes hold a TCP connection to the port.
  // Lists one PID when the test connected a client to the port, and fails
  // with no output otherwise, as lsof does when it finds nothing.
  lsof: `
args='^-nP -t -iTCP:([0-9]+) -sTCP:ESTABLISHED$'
[[ $* =~ $args ]] || unexpected "$@"
[ -e "$STUB_STATE/client-\${BASH_REMATCH[1]}" ] || exit 1
echo 4242`,
  // Logs the message of each notification, one per line. The message is
  // the last argument, as share-watcher passes it.
  osascript: `
echo "\${!#}" >>"$STUB_STATE/notifications"`,
  // Logs its arguments, one per line, with a blank line after each call.
  // When the test allows it, Chrome comes up on the port it was given. When
  // the test asks for a Chrome process, a fake-chrome runs on that port and
  // profile directory instead.
  open: `
printf '%s\\n' "$@" >>"$STUB_STATE/open.log"
echo >>"$STUB_STATE/open.log"
if [ -e "$STUB_STATE/open-runs-chrome" ]; then
  for arg; do
    case $arg in
      --remote-debugging-port=*) port=\${arg#*=} ;;
      --user-data-dir=*) profile=\${arg#*=} ;;
    esac
  done
  fake-chrome "$port" "$profile" </dev/null >/dev/null 2>&1 &
  exit 0
fi
[ -e "$STUB_STATE/open-starts" ] || exit 0
for arg; do
  case $arg in --remote-debugging-port=*) echo up >"$STUB_STATE/port-\${arg#*=}" ;; esac
done`,
};

// A fresh world: a home directory, a working directory, and the stand-ins.
export function world() {
  // The physical path: macOS reaches the temp directory through a symlink.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "browser-test-")));
  const dirs = { home: "home", cwd: "repo", bin: "bin", state: "state" };
  for (const [key, name] of Object.entries(dirs)) {
    dirs[key] = join(root, name);
    mkdirSync(dirs[key]);
  }
  for (const [name, body] of Object.entries(STUBS)) {
    const path = join(dirs.bin, name);
    // A call no test set up goes to a log that run() turns into a failure.
    // The script under test may ignore the stand-in's exit status, so the
    // exit status, 99, only stops the stand-in.
    const unexpected = `unexpected() { echo "${name} $*" >>"$STUB_STATE/unexpected"; exit 99; }`;
    writeFileSync(path, `#!/usr/bin/env bash\n${unexpected}\n${body}\n`);
    chmodSync(path, 0o755);
  }
  // The plugin's own folder, where the registry and its lock live.
  const pluginDir = join(dirs.home, ".config", "agent-browser");
  return {
    ...dirs,
    sidecar(json) {
      writeFileSync(join(dirs.cwd, "agent-browser.json"), json);
    },
    portUp(port) {
      writeFileSync(join(dirs.state, `port-${port}`), "up");
    },
    // A program holds the port but never replies.
    portTimesOut(port) {
      writeFileSync(join(dirs.state, `port-${port}`), "timeout");
    },
    // The Chrome a human runs on the Mac answers at $AGENT_BROWSER_CDP.
    macChromeAnswers() {
      writeFileSync(join(dirs.state, "mac-chrome"), "");
    },
    // Each curl probe takes this long, so runs started together stay
    // together while they probe.
    probesTake(seconds) {
      writeFileSync(join(dirs.state, "curl-delay"), String(seconds));
    },
    isUp(port) {
      const file = join(dirs.state, `port-${port}`);
      return existsSync(file) && readFileSync(file, "utf8").trim() === "up";
    },
    chromeStartsOnOpen() {
      writeFileSync(join(dirs.state, "open-starts"), "");
    },
    // open starts a fake-chrome: a real process that ps lists as Chrome, on
    // the port and profile directory open was given.
    chromeRunsOnOpen() {
      writeFileSync(join(dirs.state, "open-runs-chrome"), "");
    },
    // Starts a fake-chrome on the port and profile directory, as when the
    // user opens Chrome there. Returns the child at once: ps lists it, and
    // its port answers, a moment later.
    chromeRuns(port, profileDir) {
      const child = spawn(join(dirs.bin, "fake-chrome"), [port, profileDir], {
        ...spawnOptions(dirs, {}),
        detached: true,
        stdio: "ignore",
      });
      return child;
    },
    // mise finds a browser:start task, defined in the file at source. A
    // file task is a script of its own; any other task sits in a config
    // file. mise gives a file task's path as file too, and null otherwise.
    miseHasTask(source, { fileTask = false } = {}) {
      writeFileSync(
        join(dirs.state, "mise-task"),
        JSON.stringify({
          name: "browser:start",
          source,
          file: fileTask ? source : null,
        }),
      );
    },
    // mise fails with this message, as it does for an untrusted mise.toml.
    miseFails(message) {
      writeFileSync(join(dirs.state, "mise-error"), `${message}\n`);
    },
    // rex runs until a signal stops it, as a live forward does, and logs
    // "stopped by <signal>" when one does.
    rexRunsUntilStopped() {
      writeFileSync(join(dirs.state, "rex-runs"), "");
    },
    // rex run opens a block that runs its command, as on a Mac whose Rex
    // server runs.
    rexOpensBlocks() {
      writeFileSync(join(dirs.state, "rex-blocks"), "");
    },
    // A watcher on the other Mac answers each request by bringing the port
    // up, as its forward does. With a delay, the port comes up that many
    // seconds after rex run returns, as a real forward takes a moment.
    watcherGrants(port, { delaySeconds = 0 } = {}) {
      writeFileSync(join(dirs.state, "watcher-grants"), String(port));
      writeFileSync(join(dirs.state, "watcher-delay"), String(delaySeconds));
    },
    // What the blocks that rex run opened printed, all together.
    blockOutput() {
      const file = join(dirs.state, "block-output");
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    },
    // The share allowlist: one "<host> <profile>" line per grant.
    allowlistHolds(...lines) {
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, "share-allowlist"),
        lines.map((l) => `${l}\n`).join(""),
      );
    },
    // rex events on the host prints these events, as JSON lines.
    hostSends(host, ...events) {
      writeFileSync(
        join(dirs.state, `events-${host}`),
        events.map((e) => `${JSON.stringify(e)}\n`).join(""),
      );
    },
    // rex events ends once it has replayed its lines, as when the host
    // drops off the network.
    streamsEnd() {
      writeFileSync(join(dirs.state, "streams-end"), "");
    },
    // The message of each notification shown, in order.
    notifications() {
      const file = join(dirs.state, "notifications");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").split("\n").filter(Boolean);
    },
    // The record of shares, ~/.config/agent-browser/shares, one string per
    // line.
    shares() {
      const file = join(pluginDir, "shares");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").split("\n").filter(Boolean);
    },
    // A client connects to the port, as an agent's connection through a
    // forward does.
    clientConnects(port) {
      writeFileSync(join(dirs.state, `client-${port}`), "");
    },
    clientLeaves(port) {
      rmSync(join(dirs.state, `client-${port}`), { force: true });
    },
    // rex ignores TERM, so only KILL stops it.
    rexIgnoresTerm() {
      writeFileSync(join(dirs.state, "rex-ignores-term"), "");
    },
    // rex forward keeps running but never says where it listens.
    forwardHangs() {
      writeFileSync(join(dirs.state, "forward-hangs"), "");
    },
    // rex prints this message and fails.
    rexFails(message) {
      writeFileSync(join(dirs.state, "rex-error"), `${message}\n`);
    },
    // A PATH on which the command is missing, stand-in and real one alike.
    // Each PATH directory that holds the command becomes a copy, made of
    // links to everything else in it.
    pathWithout(command) {
      const path = [dirs.bin, ...process.env.PATH.split(":")];
      return path
        .map((dir, i) => {
          if (!existsSync(join(dir, command))) return dir;
          const copy = join(root, `path-${i}`);
          mkdirSync(copy, { recursive: true });
          for (const name of readdirSync(dir)) {
            if (name !== command)
              symlinkSync(join(dir, name), join(copy, name));
          }
          return copy;
        })
        .join(":");
    },
    // The command lines ps -axo command= lists.
    psLists(...lines) {
      psShows(dirs.state, "command=", lines);
    },
    // The "<pid> <command line>" lines ps -axo pid=,command= lists.
    psListsWithPids(...lines) {
      psShows(dirs.state, "pid=,command=", lines);
    },
    // The port registry, ~/.config/agent-browser/ports: one "<port> <profile>" line
    // per repo.
    registryHolds(...lines) {
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, "ports"),
        lines.map((l) => `${l}\n`).join(""),
      );
    },
    // The lock file a ports run holds while it reads and writes the registry.
    lockFile: join(pluginDir, "ports.lock"),
    // A lock left behind by a ports run that was killed.
    leftOverLock() {
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(this.lockFile, "");
    },
    registry() {
      const file = join(pluginDir, "ports");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").split("\n").filter(Boolean);
    },
    // The argument lists open was called with, one array per call.
    openCalls() {
      const log = join(dirs.state, "open.log");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .split("\n\n")
        .filter((call) => call.trim())
        .map((call) => call.split("\n").filter(Boolean));
    },
    // The argument lists curl was called with, one string per call.
    curlCalls() {
      const log = join(dirs.state, "curl.log");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    },
    // The file connect keeps for the Claude session, as lines, or null when
    // there is none.
    sessionFile(id) {
      const file = join(pluginDir, "sessions", id);
      if (!existsSync(file)) return null;
      return readFileSync(file, "utf8").split("\n").filter(Boolean);
    },
    // Writes the file for the Claude session, as connect would.
    sessionHolds(id, ...lines) {
      mkdirSync(join(pluginDir, "sessions"), { recursive: true });
      writeFileSync(
        join(pluginDir, "sessions", id),
        lines.map((l) => `${l}\n`).join(""),
      );
    },
    // The calls agent-browser got, as "<working directory>: <arguments>".
    agentBrowserCalls() {
      const log = join(dirs.state, "agent-browser.log");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    },
    // The argument lists rex was called with, one string per call.
    rexCalls() {
      const log = join(dirs.state, "rex.log");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    },
    // Runs a script by its name in the scripts directory, or by its full
    // path. Fails the test when the script called a stand-in in a way the
    // test did not set up.
    // Runs from the test's repo directory, or from opts.cwd.
    run(script, args = [], env = {}, opts = {}) {
      const result = spawnSync(resolve(SCRIPTS, script), args, {
        ...spawnOptions(dirs, env),
        ...opts,
        encoding: "utf8",
      });
      failOnUnexpectedCalls(dirs.state);
      return result;
    },
    // Starts a script as run() would, without waiting for it. Resolves the
    // child and a promise of its result, in the shape run() returns.
    // With opts.detached, the child leads its own process group, so the
    // test can stop it and everything it started at once.
    start(script, args = [], env = {}, opts = {}) {
      const child = spawn(resolve(SCRIPTS, script), args, {
        ...spawnOptions(dirs, env),
        ...opts,
      });
      return { child, exited: exited(child) };
    },
    // Starts each [script, args, env] call at once, as run() would, and
    // resolves to their results in the same order.
    async runTogether(...calls) {
      const results = await Promise.all(
        calls.map(([script, args = [], env = {}]) =>
          exited(
            spawn(resolve(SCRIPTS, script), args, spawnOptions(dirs, env)),
          ),
        ),
      );
      failOnUnexpectedCalls(dirs.state);
      return results;
    },
  };
}

// The scripts read AGENT_BROWSER_CDP to tell the container from the Mac,
// AGENT_BROWSER_SHARED_FROM to look for Shared Chrome, and
// CLAUDE_CODE_SESSION_ID to name the session's file. A test sets each one or
// leaves it unset, whatever the shell running the tests has.
function spawnOptions(dirs, env) {
  const {
    AGENT_BROWSER_CDP: _cdp,
    AGENT_BROWSER_SHARED_FROM: _sharedFrom,
    CLAUDE_CODE_SESSION_ID: _sessionId,
    ...inherited
  } = process.env;
  return {
    cwd: dirs.cwd,
    env: {
      ...inherited,
      HOME: dirs.home,
      PATH: `${dirs.bin}:${process.env.PATH}`,
      STUB_STATE: dirs.state,
      ...env,
    },
  };
}

function failOnUnexpectedCalls(state) {
  const log = join(state, "unexpected");
  if (existsSync(log)) {
    assert.fail(`unexpected call: ${readFileSync(log, "utf8").trim()}`);
  }
}

// Resolves to the child's exit status and output, in the shape spawnSync
// returns.
function exited(child) {
  return new Promise((done, failed) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", failed);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

// Sets what ps -axo <columns> lists. The ps stand-in refuses other columns.
function psShows(state, columns, lines) {
  writeFileSync(join(state, "ps-columns"), columns);
  writeFileSync(join(state, "ps"), lines.map((l) => `${l}\n`).join(""));
}

// The event rex events --all --json prints when a block on the host prints
// a terminal notification, in the shape silver's stream showed on
// 2026-12-12.
export function notificationEvent(session, title, body) {
  return {
    type: "session_event",
    payload: {
      session_id: session,
      event: {
        type: "block_event",
        payload: {
          block_id: "block:0000",
          creator_name: "com.superlogical.terminal",
          name: "desktop_notification",
          payload: { title, body },
        },
      },
    },
  };
}

// The session scratchpad that connect and scratch-chrome take, made empty.
export function scratchpad(w) {
  const dir = join(w.home, "session", "scratchpad");
  mkdirSync(dir, { recursive: true });
  return dir;
}

// A directory with a file in it, standing in for a profile full of logins.
export function profileAt(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Cookies"), "logins");
  return dir;
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Gives a background run time to act, for a test that checks it did nothing.
export function settle(ms = 300) {
  return new Promise((done) => setTimeout(done, ms));
}

// Polls until check() returns true, or fails after the timeout.
export async function eventually(check, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
