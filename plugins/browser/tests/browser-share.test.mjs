// Drives skills/chrome/scripts/browser-share as a subprocess, the way the
// browser:share mise task runs it from a repo root on silver. It opens the
// repo's Chrome, then forwards its port to the same port on the Rex host that
// AGENT_BROWSER_SHARE_TO names.

import assert from "node:assert/strict";
import { test } from "node:test";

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
  assert.deepEqual(w.rexCalls(), ["-S grey forward share --port 10082 10082"]);
});
