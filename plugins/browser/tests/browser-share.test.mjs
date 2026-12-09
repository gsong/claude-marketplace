// Drives skills/chrome/scripts/browser-share as a subprocess, the way the
// browser:share mise task runs it from a repo root on silver. It opens the
// repo's Chrome, then forwards its port to the same port on the Rex host that
// AGENT_BROWSER_SHARE_TO names.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { world } from "./helpers.mjs";

const SIDECAR =
  '{\n  "cdp": "10082",\n  "chromeProfile": "people-matcher"\n}\n';

const SILVER = { AGENT_BROWSER_SHARE_TO: "grey" };

test("opens the repo's Chrome and forwards its port to the same port on the share host", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("browser-share", [], SILVER);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(w.isUp(10082));
  assert.deepEqual(w.rexCalls(), [
    "--timeout 30s -S grey forward share --port 10082 10082",
  ]);
});

test("stops before opening Chrome when no share host is set", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("browser-share", [], { AGENT_BROWSER_SHARE_TO: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /AGENT_BROWSER_SHARE_TO/);
  assert.match(r.stderr, /Rex host label/);
  assert.deepEqual(w.openCalls(), []);
  assert.deepEqual(w.rexCalls(), []);
});

// What rex printed on silver on 2026-12-05 when grey's port was taken.
const PORT_TAKEN =
  'Error: creating the block for -R 127.0.0.1:10082:localhost:10082: stream response "control-6" failed: creating "com.superlogical.tunnel.listen": conflict: streamrelay: listen tcp 127.0.0.1:10082: bind: address already in use (status=409 code=conflict)';

test("says the share host's port is taken, and how to free it, when rex cannot listen there", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  w.rexFails(PORT_TAKEN);
  const r = w.run("browser-share", [], SILVER);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /port 10082 on grey is taken/);
  assert.match(r.stderr, /quit/i);
  assert.ok(w.isUp(10082), "the repo's Chrome on this machine stays open");
});

test("passes rex's own error through when rex fails for another reason", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  w.rexFails('Error: unknown host "grey"');
  const r = w.run("browser-share", [], SILVER);
  assert.notEqual(r.status, 0);
  assert.equal(
    r.stderr.trim().split("\n").at(-1),
    'Error: unknown host "grey"',
  );
  assert.doesNotMatch(r.stderr, /is taken/);
});

test("stops the forward when the script itself is told to stop", async () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  w.rexRunsUntilStopped();
  const { child, exited } = w.start("browser-share", [], SILVER);
  while (w.rexCalls().length === 0) await sleep(50);
  child.kill("SIGTERM");
  const r = await exited;
  assert.notEqual(r.status, 0);
  await sleep(200);
  assert.deepEqual(w.rexCalls(), [
    "--timeout 30s -S grey forward share --port 10082 10082",
    "stopped by TERM",
  ]);
});

test("keeps the forward's block in the session AGENT_BROWSER_SHARE_SESSION names", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("browser-share", [], {
    ...SILVER,
    AGENT_BROWSER_SHARE_SESSION: "ava",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.rexCalls(), [
    "--timeout 30s -S grey forward share -s ava --port 10082 10082",
  ]);
});

// What rex printed on silver on 2026-12-06 when grey had two sessions.
const SESSION_AMBIGUOUS =
  "Error: session target default is ambiguous: multiple sessions are available\n  HA   …063e83\n  ava  …1a8c94";

test("says how to pick a session when the share host has several", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  w.rexFails(SESSION_AMBIGUOUS);
  const r = w.run("browser-share", [], SILVER);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /AGENT_BROWSER_SHARE_SESSION/);
  assert.match(r.stderr, /rex -S grey ls/);
});
