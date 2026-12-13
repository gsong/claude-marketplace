// Drives skills/chrome/scripts/browser-start as a subprocess, the way a
// human's mise task or the chrome skill runs it, from a repo directory that
// holds agent-browser.json.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { CHROME, world } from "./helpers.mjs";

const SIDECAR =
  '{\n  "cdp": "10082",\n  "chromeProfile": "people-matcher"\n}\n';

test("refuses to run anywhere but macOS, and opens nothing", () => {
  const w = world();
  w.sidecar(SIDECAR);
  const r = w.run("browser-start", [], { STUB_UNAME: "Linux" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Mac/);
  assert.deepEqual(w.openCalls(), []);
});

test("refuses to run on the Mac when AGENT_BROWSER_CDP is set, and opens nothing", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("browser-start", [], {
    AGENT_BROWSER_CDP: "http://host.docker.internal:10082",
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /AGENT_BROWSER_CDP/);
  assert.deepEqual(w.openCalls(), []);
});

test("opens Chrome on the sidecar's port and profile, then waits for it", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.openCalls(), [
    [
      "-na",
      "Google Chrome",
      "--args",
      "--remote-debugging-port=10082",
      `--user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
      "--no-first-run",
      "about:blank",
    ],
  ]);
  assert.match(r.stdout, /10082/);
});

test("fails when Chrome does not answer within the wait", () => {
  const w = world();
  w.sidecar(SIDECAR);
  const r = w.run("browser-start", [], { CHROME_WAIT_SECONDS: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /did not answer on port 10082/);
});

test("opens nothing when Chrome with this profile already answers", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
  );
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already open/);
  assert.deepEqual(w.openCalls(), []);
  // Only Chrome's DevTools endpoint counts as Chrome answering.
  assert.deepEqual(w.curlCalls(), [
    "-sf --max-time 10 http://127.0.0.1:10082/json/version",
  ]);
});

test('finds its profile when the profile path contains " --"', () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  // The profile name holds no space, so the home directory carries the " --".
  const home = join(w.home, "Chrome --profiles");
  mkdirSync(home);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${home}/.config/agent-browser/profiles/people-matcher --no-first-run`,
  );
  const r = w.run("browser-start", [], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already open/);
  assert.deepEqual(w.openCalls(), []);
});

test("names both profiles when another profile holds the port", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/givingpath`,
    // A renderer of that Chrome carries the flags too. Only the browser
    // process says which profile holds the port.
    `${CHROME} Helper (Renderer) --type=renderer --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
  );
  const r = w.run("browser-start");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /profiles\/givingpath/);
  assert.match(r.stderr, /profiles\/people-matcher/);
  assert.deepEqual(w.openCalls(), []);
});

test("does not mistake port 100820 for port 10082", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=100820 --user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
  );
  const r = w.run("browser-start");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no Chrome/);
  assert.deepEqual(w.openCalls(), []);
});

test("stops when the repo has no agent-browser.json", () => {
  const w = world();
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /agent-browser\.json/);
  assert.deepEqual(w.openCalls(), []);
});

for (const [what, json, key] of [
  ["no cdp port", '{ "chromeProfile": "people-matcher" }', /cdp/],
  ["no chromeProfile", '{ "cdp": "10082" }', /chromeProfile/],
  [
    "a profile path",
    '{ "cdp": 10082, "chromeProfile": "../x" }',
    /chromeProfile/,
  ],
  [
    "a nested profile",
    '{ "cdp": 10082, "chromeProfile": "a/b" }',
    /chromeProfile/,
  ],
  [
    "a profile name with a space",
    '{ "cdp": 10082, "chromeProfile": "people matcher" }',
    /chromeProfile/,
  ],
  [
    "a profile name with capitals",
    '{ "cdp": 10082, "chromeProfile": "People-Matcher" }',
    /chromeProfile/,
  ],
  [
    "text that is not JSON",
    "cdp: 10082\nchromeProfile: people-matcher\n",
    /JSON/,
  ],
]) {
  test(`stops when agent-browser.json has ${what}`, () => {
    const w = world();
    w.sidecar(json);
    w.chromeStartsOnOpen();
    const r = w.run("browser-start");
    assert.equal(r.status, 1);
    assert.match(r.stderr, key);
    assert.deepEqual(w.openCalls(), []);
  });
}

test("reads agent-browser.json written on one line", () => {
  const w = world();
  w.sidecar(
    '{"cdp":"10082","contentBoundary":true,"chromeProfile":"people-matcher"}',
  );
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(w.isUp(10082));
  assert.deepEqual(w.registry(), ["10082 people-matcher"]);
});

test("stops when jq is missing, and opens nothing", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("browser-start", [], { PATH: w.pathWithout("jq") });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /jq/);
  assert.deepEqual(w.openCalls(), []);
});

test("reads a cdp port written as a number", () => {
  const w = world();
  w.sidecar('{ "cdp": 10082, "chromeProfile": "people-matcher" }');
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(w.isUp(10082));
});

test("says so when the Chrome on the port runs the default profile", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists(`${CHROME} --remote-debugging-port=10082 --no-first-run`);
  const r = w.run("browser-start");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /default profile/);
  assert.doesNotMatch(r.stderr, /Applications/);
});

test("records its port and profile in the registry", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.registryHolds("10100 givingpath");
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.registry(), ["10100 givingpath", "10082 people-matcher"]);
});

test("records once, however often it runs", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.registryHolds("10082 people-matcher");
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
  );
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.registry(), ["10082 people-matcher"]);
});

test("moves the profile's registry line when the repo changes its port", () => {
  const w = world();
  w.sidecar('{ "cdp": "10101", "chromeProfile": "people-matcher" }');
  w.registryHolds("10082 people-matcher", "10100 givingpath");
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(w.registry(), ["10100 givingpath", "10101 people-matcher"]);
});

test("warns but still opens Chrome when the registry gives the port to another profile", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.registryHolds("10082 givingpath");
  w.chromeStartsOnOpen();
  const r = w.run("browser-start");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /givingpath/);
  assert.match(r.stderr, /agent-browser\.json/);
  assert.ok(w.isUp(10082));
  assert.deepEqual(w.registry(), ["10082 givingpath"]);
});
