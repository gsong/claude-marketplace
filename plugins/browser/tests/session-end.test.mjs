// Drives skills/chrome/scripts/session-end as a subprocess, the way the
// plugin's SessionEnd hook runs it with the hook's JSON on stdin. It closes the
// agent-browser sessions in the Claude session's namespace, stops each scratch
// Chrome the session's file names, and deletes the file. connect does the same,
// through session-end --sweep, for each session whose Claude has exited.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  alive,
  eventually,
  profileAt,
  scratchpad,
  settle,
  world,
} from "./helpers.mjs";

const ID = "aaaa1111-2222-3333-4444-555566667777";
const OTHER = "bbbb1111-2222-3333-4444-555566667777";

function scratchProfile(w, session = "session") {
  return profileAt(join(w.home, session, "scratchpad", "chrome-abc123"));
}

// Starts a fake-chrome on the port and profile, and waits until ps lists it.
async function chromeOn(w, port, profile) {
  const chrome = w.chromeRuns(port, profile);
  await eventually(() => w.isUp(port), "the fake Chrome to come up");
  return chrome;
}

// The start time ps gives the PID, as session-end compares it.
function startedAt(pid) {
  return spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  }).stdout.trimEnd();
}

// A PID whose process has exited.
function deadPid() {
  return spawnSync("true").pid;
}

// Waits until the reap of the session ID has finished: it deletes the file
// it moved aside last, so the sessions directory then holds no file of that
// session.
function reapDone(w, id) {
  const dir = join(w.home, ".config", "agent-browser", "sessions");
  return eventually(
    () => !existsSync(dir) || !readdirSync(dir).some((f) => f.startsWith(id)),
    "the reap to finish",
  );
}

function hook(w, input) {
  return w.run("session-end", [], {}, { input: JSON.stringify(input) });
}

test("on exit, closes the session's namespace from the repo root, stops its scratch Chrome, and deletes its file", async () => {
  const w = world();
  const profile = scratchProfile(w);
  const chrome = await chromeOn(w, 9300, profile);
  w.sessionHolds(ID, `root ${w.cwd}`, `profile ${profile}`);
  const r = hook(w, { session_id: ID, reason: "other" });
  assert.equal(r.status, 0, r.stderr);
  await reapDone(w, ID);
  assert.deepEqual(w.agentBrowserCalls(), [
    `${w.cwd}: --namespace ${ID} close --all`,
  ]);
  assert.equal(existsSync(profile), false);
  await eventually(() => !alive(chrome.pid), "the scratch Chrome to quit");
});

for (const reason of ["prompt_input_exit", "logout"]) {
  test(`on ${reason}, cleans up`, async () => {
    const w = world();
    w.sessionHolds(ID, `root ${w.cwd}`);
    const r = hook(w, { session_id: ID, reason });
    assert.equal(r.status, 0, r.stderr);
    await reapDone(w, ID);
    assert.equal(w.agentBrowserCalls().length, 1);
  });
}

for (const reason of ["clear", "resume"]) {
  test(`on ${reason}, leaves everything: work can go on after it`, async () => {
    const w = world();
    const profile = scratchProfile(w);
    w.sessionHolds(ID, `root ${w.cwd}`, `profile ${profile}`);
    const r = hook(w, { session_id: ID, reason });
    assert.equal(r.status, 0, r.stderr);
    await settle();
    assert.notEqual(w.sessionFile(ID), null);
    assert.deepEqual(w.agentBrowserCalls(), []);
    assert.equal(existsSync(profile), true);
  });
}

test("inside a subagent, leaves the main agent's sessions", async () => {
  const w = world();
  w.sessionHolds(ID, `root ${w.cwd}`);
  const r = hook(w, { session_id: ID, reason: "other", agent_id: "a1" });
  assert.equal(r.status, 0, r.stderr);
  await settle();
  assert.notEqual(w.sessionFile(ID), null);
  assert.deepEqual(w.agentBrowserCalls(), []);
});

test("for a session that never ran connect, runs nothing", async () => {
  const w = world();
  const r = hook(w, { session_id: ID, reason: "other" });
  assert.equal(r.status, 0, r.stderr);
  await settle();
  assert.deepEqual(w.agentBrowserCalls(), []);
});

test("refuses a session ID that could leave the sessions directory", async () => {
  const w = world();
  w.sessionHolds(ID, `root ${w.cwd}`);
  const r = hook(w, { session_id: `../sessions/${ID}`, reason: "other" });
  assert.equal(r.status, 0, r.stderr);
  await settle();
  assert.notEqual(w.sessionFile(ID), null);
  assert.deepEqual(w.agentBrowserCalls(), []);
});

test("never deletes a persistent profile the file names", async () => {
  const w = world();
  const persistent = profileAt(
    join(w.home, ".config", "agent-browser", "profiles", "people-matcher"),
  );
  w.sessionHolds(ID, `root ${w.cwd}`, `profile ${persistent}`);
  hook(w, { session_id: ID, reason: "other" });
  await reapDone(w, ID);
  assert.equal(existsSync(join(persistent, "Cookies")), true);
});

test("connect cleans up after a session whose Claude has exited", async () => {
  const w = world();
  const profile = scratchProfile(w, "other");
  const chrome = await chromeOn(w, 9300, profile);
  w.sessionHolds(
    OTHER,
    `claude ${deadPid()} Thu Dec 17 09:00:00 2026`,
    `root ${w.cwd}`,
    `profile ${profile}`,
  );
  w.chromeStartsOnOpen();
  const pad = scratchpad(w);
  const r = w.run("connect", [pad], { CLAUDE_CODE_SESSION_ID: ID });
  assert.equal(r.status, 0, r.stderr);
  await reapDone(w, OTHER);
  assert.deepEqual(w.agentBrowserCalls(), [
    `${w.cwd}: --namespace ${OTHER} close --all`,
  ]);
  assert.equal(existsSync(profile), false);
  await eventually(() => !alive(chrome.pid), "the scratch Chrome to quit");
});

test("connect cleans up after a session whose PID now runs another process", async () => {
  const w = world();
  w.sessionHolds(
    OTHER,
    `claude ${process.pid} Thu Jan  1 00:00:00 2026`,
    `root ${w.cwd}`,
  );
  w.chromeStartsOnOpen();
  const pad = scratchpad(w);
  w.run("connect", [pad], { CLAUDE_CODE_SESSION_ID: ID });
  await reapDone(w, OTHER);
});

test("connect leaves a session whose Claude still runs", async () => {
  const w = world();
  const profile = scratchProfile(w, "other");
  w.sessionHolds(
    OTHER,
    `claude ${process.pid} ${startedAt(process.pid)}`,
    `root ${w.cwd}`,
    `profile ${profile}`,
  );
  w.chromeStartsOnOpen();
  const pad = scratchpad(w);
  w.run("connect", [pad], { CLAUDE_CODE_SESSION_ID: ID });
  await settle();
  assert.notEqual(w.sessionFile(OTHER), null);
  assert.equal(existsSync(profile), true);
  assert.deepEqual(w.agentBrowserCalls(), []);
});

test("connect leaves a session whose file names no Claude", async () => {
  const w = world();
  w.sessionHolds(OTHER, `root ${w.cwd}`);
  w.chromeStartsOnOpen();
  const pad = scratchpad(w);
  w.run("connect", [pad], { CLAUDE_CODE_SESSION_ID: ID });
  await settle();
  assert.notEqual(w.sessionFile(OTHER), null);
});

test("connect records the Claude it runs under, with its start time", () => {
  const w = world();
  // ps names a process by the file it runs, so a bash run through a link
  // named claude stands in for Claude.
  const claude = join(w.bin, "claude");
  symlinkSync("/bin/bash", claude);
  w.chromeStartsOnOpen();
  const pad = scratchpad(w);
  const connect = join(
    import.meta.dirname,
    "..",
    "skills",
    "chrome",
    "scripts",
    "connect",
  );
  // The trailing command keeps bash from replacing itself with connect.
  const r = w.run(
    claude,
    ["-c", `"${connect}" "$1"; echo "pid=$$"`, "_", pad],
    {
      CLAUDE_CODE_SESSION_ID: ID,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const pid = r.stdout.match(/^pid=(\d+)$/m)[1];
  const lines = w.sessionFile(ID);
  assert.equal(lines[0].startsWith(`claude ${pid} `), true, lines[0]);
  assert.match(
    lines[0],
    /^claude \d+ \w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/,
  );
});

test("connect leaves this session's own file, and keeps its profiles", async () => {
  const w = world();
  const profile = scratchProfile(w, "earlier");
  w.sessionHolds(
    ID,
    `claude ${deadPid()} Thu Dec 17 09:00:00 2026`,
    `root ${w.cwd}`,
    `profile ${profile}`,
  );
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], { CLAUDE_CODE_SESSION_ID: ID });
  assert.equal(r.status, 0, r.stderr);
  await settle();
  assert.deepEqual(w.agentBrowserCalls(), []);
  assert.equal(existsSync(profile), true);
  assert.equal(w.sessionFile(ID).includes(`profile ${profile}`), true);
});

// The lock connect and session-end take before they write or reap the file.
function sessionLock(w, id) {
  return join(w.home, ".config", "agent-browser", "sessions", `${id}.lock`);
}

function holdSessionLock(w, id) {
  mkdirSync(dirname(sessionLock(w, id)), { recursive: true });
  writeFileSync(sessionLock(w, id), "");
}

test("connect waits for the session's lock before it writes the file", async () => {
  const w = world();
  holdSessionLock(w, ID);
  w.chromeStartsOnOpen();
  const run = w.start("connect", [scratchpad(w)], {
    CLAUDE_CODE_SESSION_ID: ID,
  });
  await eventually(() => w.openCalls().length > 0, "connect to start Chrome");
  await settle(1000);
  assert.equal(run.child.exitCode, null, "connect ran past the lock");
  assert.equal(w.sessionFile(ID), null);
  rmSync(sessionLock(w, ID));
  const r = await run.exited;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    w.sessionFile(ID).some((l) => l.startsWith("profile ")),
    true,
  );
});

test("two connects in one session both record their scratch profiles", async () => {
  const w = world();
  w.chromeStartsOnOpen();
  const pad = scratchpad(w);
  const env = { CLAUDE_CODE_SESSION_ID: ID };
  const results = await w.runTogether(
    ["connect", [pad], env],
    ["connect", [pad], env],
  );
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  const profiles = w.sessionFile(ID).filter((l) => l.startsWith("profile "));
  assert.equal(new Set(profiles).size, 2, profiles.join("\n"));
});

test("a reap waits for the session's lock", async () => {
  const w = world();
  w.sessionHolds(ID, `root ${w.cwd}`);
  holdSessionLock(w, ID);
  const run = w.start("session-end", ["--reap", ID]);
  await settle();
  assert.notEqual(w.sessionFile(ID), null);
  assert.deepEqual(w.agentBrowserCalls(), []);
  rmSync(sessionLock(w, ID));
  const r = await run.exited;
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.sessionFile(ID), null);
  assert.equal(w.agentBrowserCalls().length, 1);
});

test("a sweep's reap leaves a session whose Claude runs again, as after a resume", () => {
  const w = world();
  w.sessionHolds(
    OTHER,
    `claude ${process.pid} ${startedAt(process.pid)}`,
    `root ${w.cwd}`,
  );
  const r = w.run("session-end", ["--reap-if-exited", OTHER]);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(w.sessionFile(OTHER), null);
  assert.deepEqual(w.agentBrowserCalls(), []);
});
