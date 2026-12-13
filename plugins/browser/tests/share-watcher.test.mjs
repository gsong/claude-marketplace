// Drives skills/chrome/scripts/share-watcher as a subprocess, the way a
// launchd agent runs it on silver. It streams each allowed host's Rex
// events, and answers each share-request notification by opening the
// profile's Chrome and forwarding it to the requested port on that host.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { CHROME, eventually, notificationEvent, world } from "./helpers.mjs";

const SESSION = "session:01a267ee-2dc6-72c3-80fd-2b5c50870932";

const request = (body, session = SESSION) =>
  notificationEvent(session, "share-request", body);

// Each test starts one watcher. It runs until stopped, so the test stops it,
// and everything it started, when the test ends.
let running = [];
afterEach(async () => {
  for (const { child, exited } of running) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // It exited already.
    }
    await exited;
  }
  running = [];
});

function watch(w, env = {}) {
  const watcher = w.start(
    "share-watcher",
    [],
    { SHARE_WATCHER_RETRY_SECONDS: "0.2", ...env },
    { detached: true },
  );
  running.push(watcher);
  return watcher;
}

const forwards = (w) => w.rexCalls().filter((c) => c.includes(" forward "));

test("shares an allowed profile: opens its Chrome and forwards it to the requested port, in the requesting session", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  w.hostSends("sahaj", request("sahaj 10106"));
  watch(w);
  await eventually(() => forwards(w).length > 0, "the forward");
  assert.deepEqual(forwards(w), [
    `--timeout 30s -S sahaj forward share -s ${SESSION} --port 10106 10100`,
  ]);
  const [open] = w.openCalls();
  assert.ok(open.includes("--remote-debugging-port=10100"), open.join(" "));
  assert.ok(
    open.includes(
      `--user-data-dir=${w.home}/.config/agent-browser/profiles/sahaj`,
    ),
    open.join(" "),
  );
  assert.ok(w.registry().includes("10100 sahaj"));
  await eventually(() => w.notifications().length > 0, "the notification");
  assert.match(w.notifications()[0], /sahaj/);
});

test("refuses a profile the requesting host may not have, even when another host may", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj", "grey costmine");
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  w.hostSends("sahaj", request("costmine 10081"));
  watch(w);
  await eventually(() => w.notifications().length > 0, "the notification");
  assert.match(w.notifications()[0], /refused/i);
  assert.match(w.notifications()[0], /sahaj/);
  assert.match(w.notifications()[0], /costmine/);
  assert.match(w.notifications()[0], /allowlist/);
  assert.deepEqual(w.openCalls(), []);
  assert.deepEqual(forwards(w), []);
});

for (const [what, body] of [
  ["a name with a slash", "../personal 10106"],
  ["extra words", "sahaj 10106 --headless"],
  ["a port that is not a number", "sahaj 10106x"],
  ["no port", "sahaj"],
  ["a port with a leading zero", "sahaj 010106"],
]) {
  test(`refuses a request with ${what}, even when the allowlist names it`, async () => {
    const w = world();
    w.allowlistHolds("sahaj sahaj", "sahaj ../personal");
    w.chromeStartsOnOpen();
    w.rexRunsUntilStopped();
    w.hostSends("sahaj", request(body));
    watch(w);
    await eventually(() => w.notifications().length > 0, "the notification");
    assert.match(w.notifications()[0], /refused/i);
    assert.match(w.notifications()[0], /sahaj/);
    assert.match(w.notifications()[0], /not a share request/);
    assert.deepEqual(w.openCalls(), []);
    assert.deepEqual(forwards(w), []);
  });
}

test("answers a repeated request for a shared profile without a second Chrome or forward", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  w.hostSends("sahaj", request("sahaj 10106"), request("sahaj 10106"));
  watch(w);
  await eventually(() => w.notifications().length === 2, "two notifications");
  assert.match(w.notifications()[1], /already shared/i);
  assert.equal(w.openCalls().length, 1);
  assert.equal(forwards(w).length, 1);
});

test("records each share, and that the watcher started its Chrome", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  w.hostSends("sahaj", request("sahaj 10106"));
  watch(w);
  await eventually(() => w.shares().length > 0, "the record");
  assert.match(w.shares()[0], /^sahaj sahaj 10106 10100 \d+ yes$/);
});

test("shares a Chrome already open on the profile, without opening another, and records that it did not start it", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.registryHolds("10100 sahaj");
  w.portUp(10100);
  w.psLists(
    `${CHROME} --remote-debugging-port=10100 --user-data-dir=${w.home}/.config/agent-browser/profiles/sahaj`,
  );
  w.rexRunsUntilStopped();
  w.hostSends("sahaj", request("sahaj 10106"));
  watch(w);
  await eventually(() => w.shares().length > 0, "the record");
  assert.deepEqual(w.openCalls(), []);
  assert.match(w.shares()[0], /^sahaj sahaj 10106 10100 \d+ no$/);
  assert.equal(forwards(w).length, 1);
});

test("does not share when another profile's Chrome holds the profile's port", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.registryHolds("10100 sahaj");
  w.portUp(10100);
  w.psLists(
    `${CHROME} --remote-debugging-port=10100 --user-data-dir=${w.home}/.config/agent-browser/profiles/personal`,
  );
  w.rexRunsUntilStopped();
  w.hostSends("sahaj", request("sahaj 10106"));
  watch(w);
  await eventually(() => w.notifications().length > 0, "the notification");
  assert.match(w.notifications()[0], /could not share/i);
  assert.match(w.notifications()[0], /personal/);
  assert.deepEqual(w.openCalls(), []);
  assert.deepEqual(forwards(w), []);
});

test("streams each host the allowlist names, and streams it again after the stream ends", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj", "grey costmine", "grey people-matcher");
  w.streamsEnd();
  watch(w);
  const streams = (host) =>
    w
      .rexCalls()
      .filter((c) => c === `--timeout 30s -S ${host} events --all --json`)
      .length;
  await eventually(() => streams("sahaj") >= 2, "sahaj's second stream");
  await eventually(() => streams("grey") >= 2, "grey's second stream");
});

// What rex printed on silver on 2026-12-05 when grey's port was taken.
const PORT_TAKEN =
  'Error: creating the block for -R 127.0.0.1:10106:localhost:10100: stream response "control-6" failed: creating "com.superlogical.tunnel.listen": conflict: streamrelay: listen tcp 127.0.0.1:10106: bind: address already in use (status=409 code=conflict)';

test("says the share failed, with rex's reason, when the forward cannot listen on the host", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.chromeStartsOnOpen();
  w.rexFails(PORT_TAKEN);
  w.hostSends("sahaj", request("sahaj 10106"));
  watch(w);
  await eventually(() => w.notifications().length > 0, "the notification");
  assert.match(w.notifications()[0], /could not share/i);
  assert.match(w.notifications()[0], /address already in use/);
  assert.deepEqual(w.shares(), []);
});

test("stops a forward that never says where it listens, and says the share failed", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  w.forwardHangs();
  w.hostSends("sahaj", request("sahaj 10106"));
  watch(w, { SHARE_WATCHER_FORWARD_WAIT_SECONDS: "0.4" });
  await eventually(() => w.notifications().length > 0, "the notification");
  assert.match(w.notifications()[0], /could not share/i);
  assert.match(w.notifications()[0], /within 0.4 seconds/);
  await eventually(
    () => w.rexCalls().includes("stopped by TERM"),
    "the forward to stop",
  );
  assert.deepEqual(w.shares(), []);
});

test("acts only on share-request notifications", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  w.hostSends(
    "sahaj",
    notificationEvent(SESSION, "build done", "sahaj 10107"),
    notificationEvent(SESSION, "", "sahaj 10108"),
    request("sahaj 10106"),
  );
  watch(w);
  await eventually(() => w.shares().length > 0, "the record");
  assert.equal(forwards(w).length, 1);
  assert.match(forwards(w)[0], /--port 10106 /);
});

test("stops, and names the allowlist, when the allowlist is missing or grants nothing", () => {
  for (const setUp of [() => {}, (w) => w.allowlistHolds("# no grants")]) {
    const w = world();
    setUp(w);
    const r = w.run("share-watcher");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\.config\/agent-browser\/share-allowlist/);
    assert.match(r.stderr, /<host> <chromeProfile>/);
    assert.deepEqual(w.rexCalls(), []);
  }
});

test("forgets the shares of an earlier run, whose forwards ended with it", async () => {
  const w = world();
  w.allowlistHolds("sahaj sahaj");
  // No process has PID 99999999. This test's own process stands in for a
  // forward that still runs.
  const live = `grey costmine 10081 10081 ${process.pid} no`;
  mkdirSync(join(w.home, ".config", "agent-browser"), { recursive: true });
  writeFileSync(
    join(w.home, ".config", "agent-browser", "shares"),
    `sahaj sahaj 10106 10100 99999999 yes\n${live}\n`,
  );
  watch(w);
  await eventually(() => w.shares().length === 1, "the record to shrink");
  assert.deepEqual(w.shares(), [live]);
});
