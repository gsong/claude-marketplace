// Drives connect and browser-start, and checks which Chrome quits once no
// client uses it. connect starts quit-idle in the background for a Chrome it
// opened itself. A Chrome the user opened stays.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  alive,
  eventually,
  notificationEvent,
  scratchpad,
  settle,
  world,
} from "./helpers.mjs";

const PORT = 10082;
const SIDECAR = `{ "cdp": "${PORT}", "chromeProfile": "people-matcher" }\n`;

// The idle rule, sped up: a check every 0.2s, and 0.6s with no client counts
// as idle.
const IDLE = { BROWSER_IDLE_SECONDS: "0.6", BROWSER_IDLE_CHECK_SECONDS: "0.2" };
// Long enough for an idle Chrome to quit several times over.
const WELL_PAST_IDLE = 2000;

const pluginDir = (w) => join(w.home, ".config", "agent-browser");
const markFile = (w) => join(pluginDir(w), "idle", String(PORT));
const profileDir = (w) => join(pluginDir(w), "profiles", "people-matcher");

// The PIDs a test must stop when it ends, each with its world.
let worlds = [];
let others = [];
afterEach(() => {
  for (const w of worlds) for (const pid of chromes(w)) stop(pid);
  for (const pid of others) stop(pid);
  worlds = [];
  others = [];
});

function stop(pid) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // It exited already.
  }
}

// A repo with agent-browser.json, on a Mac where open starts a Chrome.
function repo() {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeRunsOnOpen();
  worlds.push(w);
  return w;
}

// The PIDs of the Chromes ps lists.
function chromes(w) {
  const file = join(w.state, "ps");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => Number(line.split(" ")[0]));
}

function connect(w, env = IDLE) {
  const r = w.run("connect", [scratchpad(w)], env);
  assert.equal(r.status, 0, r.stderr);
}

function startByHand(w) {
  const r = w.run("browser-start", [], IDLE);
  assert.equal(r.status, 0, r.stderr);
}

const watched = (w) => existsSync(markFile(w));

test("quits the Chrome connect opened once no client has used it for the idle time", async () => {
  const w = repo();
  connect(w);
  const [chrome] = chromes(w);
  await eventually(() => !alive(chrome), "Chrome to quit");
  await eventually(() => !watched(w), "the mark to go");
});

test("keeps that Chrome while a client is connected, and quits it once the client has left for the idle time", async () => {
  const w = repo();
  w.clientConnects(PORT);
  connect(w);
  const [chrome] = chromes(w);
  await settle(WELL_PAST_IDLE);
  assert.ok(alive(chrome), "Chrome still runs");
  w.clientLeaves(PORT);
  await eventually(() => !alive(chrome), "Chrome to quit");
});

test("leaves a Chrome the user opened, even after connect uses it", async () => {
  const w = repo();
  startByHand(w);
  connect(w);
  const [chrome] = chromes(w);
  await settle(WELL_PAST_IDLE);
  assert.ok(alive(chrome), "Chrome still runs");
});

test("leaves a Chrome connect opened once the user runs browser-start for it", async () => {
  const w = repo();
  w.clientConnects(PORT);
  connect(w);
  await eventually(() => watched(w), "the mark");
  startByHand(w);
  w.clientLeaves(PORT);
  const [chrome] = chromes(w);
  await settle(WELL_PAST_IDLE);
  assert.ok(alive(chrome), "Chrome still runs");
});

test("counts the idle time again from each connect", async () => {
  const w = repo();
  const env = { ...IDLE, BROWSER_IDLE_SECONDS: "2" };
  connect(w, env);
  const [chrome] = chromes(w);
  await settle(1200);
  connect(w, env);
  await settle(1200);
  assert.ok(alive(chrome), "Chrome still runs");
  await eventually(() => !alive(chrome), "Chrome to quit");
});

test("watches the Chrome again on the next connect when its watch was killed", async () => {
  const w = repo();
  w.clientConnects(PORT);
  connect(w);
  await eventually(() => watched(w), "the mark");
  const [, watch] = readFileSync(markFile(w), "utf8").trim().split(" ");
  process.kill(Number(watch), "SIGKILL");
  w.clientLeaves(PORT);
  const [chrome] = chromes(w);
  await settle(WELL_PAST_IDLE);
  assert.ok(alive(chrome), "nothing watches Chrome");
  connect(w);
  await eventually(() => !alive(chrome), "Chrome to quit");
});

test("never signals a process that took the PID of the Chrome connect opened", async () => {
  const w = repo();
  const other = spawn("sleep", ["30"], { stdio: "ignore" });
  others.push(other.pid);
  const user = w.chromeRuns(PORT, profileDir(w));
  await eventually(() => w.isUp(PORT), "the user's Chrome");
  mkdirSync(join(pluginDir(w), "idle"), { recursive: true });
  writeFileSync(markFile(w), `${other.pid} 99999999\n`);
  connect(w);
  await settle(WELL_PAST_IDLE);
  assert.ok(alive(other.pid), "the other process still runs");
  assert.ok(alive(user.pid), "the user's Chrome still runs");
});

test("counts the idle time again when the share watcher shares that Chrome", async () => {
  const w = repo();
  w.registryHolds(`${PORT} people-matcher`);
  w.allowlistHolds("sahaj people-matcher");
  w.rexRunsUntilStopped();
  const env = { ...IDLE, BROWSER_IDLE_SECONDS: "3" };
  connect(w, env);
  await eventually(() => watched(w), "the mark");
  const before = readFileSync(markFile(w), "utf8");
  w.hostSends(
    "sahaj",
    notificationEvent("session:1", "share-request", "people-matcher 10106"),
  );
  const watcher = w.start("share-watcher", [], env, { detached: true });
  try {
    await eventually(
      () => watched(w) && readFileSync(markFile(w), "utf8") !== before,
      "a new watch",
    );
    assert.equal(chromes(w).length, 1);
  } finally {
    process.kill(-watcher.child.pid, "SIGTERM");
    await watcher.exited;
  }
});

test("stops, and names the setting, when an idle setting is not a number above 0", () => {
  for (const name of Object.keys(IDLE)) {
    const w = repo();
    const r = w.run("connect", [scratchpad(w)], { [name]: "soon" });
    assert.equal(r.status, 6);
    assert.match(r.stderr, new RegExp(`${name} is "soon"`));
    assert.deepEqual(w.openCalls(), []);
  }
});
