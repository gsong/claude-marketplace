// Drives skills/chrome/scripts/connect as a subprocess, the way the chrome
// skill runs it with the session scratchpad. connect picks the mode, starts or
// reaches Chrome, and prints key=value lines: mode=, root=, prefix=, and in
// scratch mode port= and profile=.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { CHROME, world } from "./helpers.mjs";

const SIDECAR =
  '{\n  "cdp": "10082",\n  "chromeProfile": "people-matcher"\n}\n';

function scratchpad(w) {
  const dir = join(w.home, "session", "scratchpad");
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Makes the directory, and its parents.
function dir(...parts) {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

function gitInit(path) {
  spawnSync("git", ["init", "-q", path]);
}

// The key=value lines connect printed, as an object.
function output(r) {
  return Object.fromEntries(
    r.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
}

test("on the Mac with agent-browser.json, starts the repo's persistent Chrome", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(output(r), {
    mode: "persistent",
    root: w.cwd,
    prefix: `agent-browser --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
  });
  assert.ok(w.isUp(10082));
});

test("on the Mac without agent-browser.json, starts a scratch Chrome", () => {
  const w = world();
  const pad = scratchpad(w);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [pad]);
  assert.equal(r.status, 0, r.stderr);
  const out = output(r);
  assert.match(out.profile, new RegExp(`^${RegExp.escape(pad)}/chrome-`));
  assert.deepEqual(out, {
    mode: "scratch",
    root: w.cwd,
    prefix: "agent-browser --idle-timeout 15m --cdp 9300",
    port: "9300",
    profile: out.profile,
  });
  assert.ok(w.isUp(9300));
});

test("finds agent-browser.json above a nested clone's git root", () => {
  const w = world();
  w.sidecar(SIDECAR);
  const clone = dir(w.cwd, "clones", "api");
  gitInit(clone);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], {}, { cwd: dir(clone, "src") });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(output(r).mode, "persistent");
  assert.equal(output(r).root, w.cwd);
});

test("without agent-browser.json, takes the git root as the repo root", () => {
  const w = world();
  gitInit(w.cwd);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], {}, { cwd: dir(w.cwd, "src") });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(output(r).mode, "scratch");
  assert.equal(output(r).root, w.cwd);
});

for (const [what, packageJson, binary] of [
  [
    "dependencies",
    { dependencies: { "agent-browser": "0.39.0" } },
    "pnpm exec agent-browser",
  ],
  [
    "devDependencies",
    { devDependencies: { "agent-browser": "^0.39.0" } },
    "pnpm exec agent-browser",
  ],
  [
    "only peerDependencies",
    { peerDependencies: { "agent-browser": "*" } },
    "agent-browser",
  ],
  [
    "only a script of that name",
    { scripts: { "agent-browser": "agent-browser open" } },
    "agent-browser",
  ],
  ["no agent-browser", { dependencies: { react: "19.0.0" } }, "agent-browser"],
]) {
  test(`runs ${binary} when package.json lists ${what}`, () => {
    const w = world();
    w.sidecar(SIDECAR);
    writeFileSync(join(w.cwd, "package.json"), JSON.stringify(packageJson));
    w.chromeStartsOnOpen();
    const r = w.run("connect", [scratchpad(w)]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      output(r).prefix,
      `${binary} --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
    );
  });
}

// The two ways a session counts as the container.
const CONTAINERS = [
  ["in the container", { STUB_UNAME: "Linux" }],
  [
    "on the Mac with AGENT_BROWSER_CDP set",
    { AGENT_BROWSER_CDP: "http://host.docker.internal:10082" },
  ],
];

for (const [where, env] of CONTAINERS) {
  test(`${where} without agent-browser.json, stops and asks for /browser:setup on the Mac`, () => {
    const w = world();
    w.chromeStartsOnOpen();
    const r = w.run("connect", [scratchpad(w)], env);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /\/browser:setup/);
    assert.match(r.stderr, /Mac/);
    assert.equal(r.stdout, "");
    assert.deepEqual(w.openCalls(), []);
  });
}

for (const [where, env] of CONTAINERS) {
  test(`${where} with agent-browser.json, reaches the Mac's Chrome`, () => {
    const w = world();
    w.sidecar(SIDECAR);
    w.macChromeAnswers();
    const r = w.run("connect", [scratchpad(w)], {
      AGENT_BROWSER_CDP: "http://host.docker.internal:10082",
      ...env,
    });
    assert.equal(r.status, 0, r.stderr);
    // AGENT_BROWSER_CDP overrides the port in agent-browser.json.
    assert.deepEqual(output(r), {
      mode: "remote",
      root: w.cwd,
      prefix: `agent-browser --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
    });
    assert.deepEqual(w.curlCalls(), [
      "-sf --max-time 10 http://host.docker.internal:10082/json/version",
    ]);
    assert.deepEqual(w.openCalls(), []);
  });
}

for (const [what, env] of [
  ["empty", { AGENT_BROWSER_CDP: "" }],
  ["unset", {}],
]) {
  test(`in the container with AGENT_BROWSER_CDP ${what}, stops: the Mac's address is unknown`, () => {
    const w = world();
    w.sidecar(SIDECAR);
    const r = w.run("connect", [scratchpad(w)], {
      STUB_UNAME: "Linux",
      ...env,
    });
    assert.equal(r.status, 4);
    assert.match(r.stderr, /AGENT_BROWSER_CDP/);
    assert.match(r.stderr, /address/);
    assert.equal(r.stdout, "");
    assert.deepEqual(w.curlCalls(), []);
  });
}

test("in the container when the Mac's Chrome does not answer, stops and asks for mise run browser:start", () => {
  const w = world();
  w.sidecar(SIDECAR);
  const r = w.run("connect", [scratchpad(w)], {
    STUB_UNAME: "Linux",
    AGENT_BROWSER_CDP: "http://host.docker.internal:10082",
  });
  assert.equal(r.status, 5);
  assert.match(r.stderr, /mise run browser:start/);
  assert.match(r.stderr, /http:\/\/host\.docker\.internal:10082/);
  assert.equal(r.stdout, "");
  assert.deepEqual(w.openCalls(), []);
});

test("on the Mac when another profile holds the port, stops with browser-start's message", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/givingpath`,
  );
  const r = w.run("connect", [scratchpad(w)]);
  assert.equal(r.status, 6);
  assert.match(r.stderr, /profiles\/givingpath/);
  assert.match(r.stderr, /profiles\/people-matcher/);
  assert.equal(r.stdout, "");
  assert.deepEqual(w.openCalls(), []);
});

test("on the Mac when the scratch Chrome does not start, stops with scratch-chrome's message", () => {
  const w = world();
  const r = w.run("connect", [scratchpad(w)], { CHROME_WAIT_SECONDS: "1" });
  assert.equal(r.status, 7);
  assert.match(r.stderr, /did not answer on port 9300/);
  assert.equal(r.stdout, "");
});

test("quotes a repo root with a space for the shell", () => {
  const w = world();
  const root = dir(w.cwd, "my repo");
  writeFileSync(join(root, "agent-browser.json"), SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], {}, { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(output(r).root, root);
  assert.equal(
    output(r).prefix,
    `agent-browser --idle-timeout 15m --config ${w.cwd}/my\\ repo/agent-browser.json`,
  );
});

test("takes exactly one argument, the scratchpad", () => {
  const w = world();
  const r = w.run("connect");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
  assert.deepEqual(w.openCalls(), []);
});

// On grey, AGENT_BROWSER_SHARED_FROM names the machine whose Chrome reaches
// grey's copy of the repo's port, forwarded by browser-share.
const GREY = { AGENT_BROWSER_SHARED_FROM: "silver" };

test("on grey when the forwarded port answers, drives Shared Chrome without starting one", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists();
  const r = w.run("connect", [scratchpad(w)], GREY);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(output(r), {
    mode: "shared",
    root: w.cwd,
    prefix: `agent-browser --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
  });
  assert.deepEqual(w.openCalls(), []);
});

test("on grey when grey's own Chrome holds the port, stops and asks which Chrome to use", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
  );
  const r = w.run("connect", [scratchpad(w)], GREY);
  assert.equal(r.status, 8);
  assert.match(r.stderr, /own Chrome holds it/);
  assert.match(r.stderr, /connect --local/);
  // Asking silver cannot help while grey's Chrome holds the port.
  assert.doesNotMatch(r.stderr, /--request/);
  assert.equal(r.stdout, "");
  assert.deepEqual(w.openCalls(), []);
});

test("on grey when nothing answers on the port, stops and asks which Chrome to use", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  w.rexOpensBlocks();
  const r = w.run("connect", [scratchpad(w)], GREY);
  assert.equal(r.status, 8);
  assert.match(r.stderr, /silver's Chrome or this machine's own/);
  assert.match(r.stderr, /connect --request/);
  assert.match(r.stderr, /connect --local/);
  assert.equal(r.stdout, "");
  // Without --request, connect never asks silver.
  assert.equal(w.blockOutput(), "");
  assert.deepEqual(w.openCalls(), []);
});

test("on grey with --local, starts grey's own persistent Chrome", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("connect", ["--local", scratchpad(w)], GREY);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(output(r), {
    mode: "persistent",
    root: w.cwd,
    prefix: `agent-browser --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
  });
  assert.ok(w.isUp(10082));
});

test("on grey without agent-browser.json, starts a scratch Chrome without asking", () => {
  const w = world();
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], GREY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(output(r).mode, "scratch");
  assert.ok(w.isUp(9300));
});

test("on grey with a broken agent-browser.json, stops with browser-start's message", () => {
  const w = world();
  w.sidecar('{"chromeProfile": "people-matcher"}\n');
  const r = w.run("connect", [scratchpad(w)], GREY);
  assert.equal(r.status, 6);
  assert.match(r.stderr, /names no cdp port/);
  assert.deepEqual(w.openCalls(), []);
});

// With --request, connect asks the machine in AGENT_BROWSER_SHARED_FROM for
// Shared Chrome. It prints a terminal notification in a Rex block; a watcher
// on that machine reads it from the block's events and forwards its Chrome.
const REQUEST = "\x1b]777;notify;share-request;people-matcher 10082\x1b\\";

test("on grey with --request, asks for Shared Chrome and drives it once the port answers", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.rexOpensBlocks();
  w.watcherGrants(10082);
  w.psLists();
  const r = w.run("connect", ["--request", scratchpad(w)], GREY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.blockOutput(), REQUEST);
  // The block runs in the background, waits for its command, and skips the
  // shell, so the notification is the only thing it prints.
  assert.match(
    w.rexCalls()[0],
    /^run --focus=false --wait --shell=none -- printf /,
  );
  assert.deepEqual(output(r), {
    mode: "shared",
    root: w.cwd,
    prefix: `agent-browser --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
  });
  assert.deepEqual(w.openCalls(), []);
});

test("on grey with --request when the forward takes a moment, waits for the port", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.rexOpensBlocks();
  w.watcherGrants(10082, { delaySeconds: 2 });
  w.psLists();
  const r = w.run("connect", ["--request", scratchpad(w)], {
    ...GREY,
    SHARE_REQUEST_WAIT_SECONDS: "10",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(output(r).mode, "shared");
});

test("on grey with --request when the port never answers, stops and names the ways on", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.rexOpensBlocks();
  const r = w.run("connect", ["--request", scratchpad(w)], {
    ...GREY,
    SHARE_REQUEST_WAIT_SECONDS: "1",
  });
  assert.equal(r.status, 9);
  assert.equal(w.blockOutput(), REQUEST);
  assert.match(r.stderr, /notification on silver/);
  assert.match(r.stderr, /watcher/);
  assert.match(r.stderr, /mise run browser:share/);
  assert.match(r.stderr, /--local/);
  assert.equal(r.stdout, "");
  assert.deepEqual(w.openCalls(), []);
});

test("on grey with --request when no Rex server runs, stops: nothing carries the request", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.rexFails("Error: no Rex server is running");
  const r = w.run("connect", ["--request", scratchpad(w)], GREY);
  assert.equal(r.status, 10);
  assert.match(r.stderr, /no Rex server is running/);
  assert.match(r.stderr, /carry the request/);
  assert.match(r.stderr, /--local/);
  assert.equal(r.stdout, "");
});

test("on grey with --request when rex is missing, stops: nothing carries the request", () => {
  const w = world();
  w.sidecar(SIDECAR);
  const r = w.run("connect", ["--request", scratchpad(w)], {
    ...GREY,
    PATH: w.pathWithout("rex"),
  });
  assert.equal(r.status, 10);
  assert.match(r.stderr, /carry the request/);
  assert.equal(r.stdout, "");
});

test("on grey with --request when grey's own Chrome holds the port, stops without asking silver", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.rexOpensBlocks();
  w.portUp(10082);
  w.psLists(
    `${CHROME} --remote-debugging-port=10082 --user-data-dir=${w.home}/.config/agent-browser/profiles/people-matcher`,
  );
  const r = w.run("connect", ["--request", scratchpad(w)], GREY);
  assert.equal(r.status, 8);
  assert.match(r.stderr, /own Chrome holds it/);
  assert.equal(w.blockOutput(), "");
  assert.equal(r.stdout, "");
});

test("on grey with --request when Shared Chrome already answers, drives it without asking again", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.rexOpensBlocks();
  w.portUp(10082);
  w.psLists();
  const r = w.run("connect", ["--request", scratchpad(w)], GREY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(output(r).mode, "shared");
  assert.equal(w.blockOutput(), "");
});

const SESSION = "aaaa1111-2222-3333-4444-555566667777";

test("in a Claude session, puts agent-browser in the session's namespace and records the repo root", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], {
    CLAUDE_CODE_SESSION_ID: SESSION,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    output(r).prefix,
    `agent-browser --namespace ${SESSION} --idle-timeout 15m --config ${w.cwd}/agent-browser.json`,
  );
  assert.ok(w.sessionFile(SESSION).includes(`root ${w.cwd}`));
});

test("in a Claude session in scratch mode, records each scratch profile it starts", () => {
  const w = world();
  const pad = scratchpad(w);
  w.chromeStartsOnOpen();
  const env = { CLAUDE_CODE_SESSION_ID: SESSION };
  const first = output(w.run("connect", [pad], env)).profile;
  const second = output(w.run("connect", [pad], env)).profile;
  assert.notEqual(first, second);
  const lines = w.sessionFile(SESSION);
  assert.deepEqual(
    lines.filter((l) => l.startsWith("profile ")),
    [`profile ${first}`, `profile ${second}`],
  );
});

test("in the container in a Claude session, uses the namespace too", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.macChromeAnswers();
  const r = w.run("connect", [scratchpad(w)], {
    AGENT_BROWSER_CDP: "http://host.docker.internal:10082",
    CLAUDE_CODE_SESSION_ID: SESSION,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(output(r).prefix, new RegExp(`--namespace ${SESSION} `));
});

test("outside a Claude session, adds no namespace and writes no file", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(output(r).prefix, /--namespace/);
  assert.equal(w.sessionFile(SESSION), null);
});

test("ignores a session ID that could leave the sessions directory", () => {
  const w = world();
  w.sidecar(SIDECAR);
  w.chromeStartsOnOpen();
  const r = w.run("connect", [scratchpad(w)], {
    CLAUDE_CODE_SESSION_ID: "../escape",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(output(r).prefix, /--namespace/);
  assert.equal(w.sessionFile("../escape"), null);
});
