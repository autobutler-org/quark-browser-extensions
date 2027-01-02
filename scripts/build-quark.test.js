// Tests for scripts/build-quark.sh and local/CI ergonomics config, run with
// `npm run test:scripts` (node:test).
/* global process */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ESLint } from "eslint";

const repoRoot = resolve(import.meta.dirname, "..");
const buildScript = join(import.meta.dirname, "build-quark.sh");

function makeWorkspace(t) {
  const scratch = mkdtempSync(join(tmpdir(), "build-quark-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const extRoot = join(scratch, "quark-browser-extensions");
  mkdirSync(join(extRoot, "scripts"), { recursive: true });
  const scriptCopy = join(extRoot, "scripts", "build-quark.sh");
  copyFileSync(buildScript, scriptCopy);
  chmodSync(scriptCopy, 0o755);

  const binDir = join(scratch, "bin");
  mkdirSync(binDir, { recursive: true });
  const fakeGo = join(binDir, "go");
  writeFileSync(
    fakeGo,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'out=""',
      "while [ $# -gt 0 ]; do",
      '  if [ "$1" = "-o" ]; then',
      '    out="$2"',
      "    shift 2",
      "  else",
      "    shift",
      "  fi",
      "done",
      'mkdir -p "$(dirname "$out")"',
      'pwd > "$out"',
      "",
    ].join("\n"),
  );
  chmodSync(fakeGo, 0o755);

  return { scratch, extRoot, scriptCopy, binDir };
}

function runBuild(ws, args = [], env = {}, cwd = ws.extRoot) {
  const { QUARK_SRC: _ambientQuarkSrc, QUARK_WEB: _ambientQuarkWeb, ...cleanEnv } = process.env;
  return spawnSync("bash", [ws.scriptCopy, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...cleanEnv,
      PATH: `${ws.binDir}:${process.env.PATH}`,
      ...env,
    },
  });
}

test("build-quark.sh auto-detects sibling ../quark when QUARK_SRC is unset", (t) => {
  const ws = makeWorkspace(t);
  const siblingQuark = join(ws.scratch, "quark");
  mkdirSync(join(siblingQuark, "cmd", "quark"), { recursive: true });

  const res = runBuild(ws);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const outBin = join(ws.extRoot, "e2e", ".quark", "quark");
  assert.ok(existsSync(outBin), "expected default output binary at e2e/.quark/quark");
  assert.equal(realpathSync(readFileSync(outBin, "utf8").trim()), realpathSync(siblingQuark));
  assert.ok(existsSync(join(siblingQuark, "internal", "server", "public", "stub.txt")));
});

test("build-quark.sh honors explicit QUARK_SRC even when ../quark exists", (t) => {
  const ws = makeWorkspace(t);
  mkdirSync(join(ws.scratch, "quark", "cmd", "quark"), { recursive: true });
  const explicitQuark = join(ws.scratch, "custom-quark");
  mkdirSync(join(explicitQuark, "cmd", "quark"), { recursive: true });

  const res = runBuild(ws, [], { QUARK_SRC: explicitQuark });
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const outBin = join(ws.extRoot, "e2e", ".quark", "quark");
  assert.equal(realpathSync(readFileSync(outBin, "utf8").trim()), realpathSync(explicitQuark));
});

test("build-quark.sh resolves a relative output path against caller cwd", (t) => {
  const ws = makeWorkspace(t);
  const siblingQuark = join(ws.scratch, "quark");
  mkdirSync(join(siblingQuark, "cmd", "quark"), { recursive: true });
  const callerDir = join(ws.scratch, "caller");
  mkdirSync(callerDir, { recursive: true });

  const res = runBuild(ws, ["dist/quark-bin"], {}, callerDir);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.ok(existsSync(join(callerDir, "dist", "quark-bin")));
});

test("build-quark.sh exits with a clear one-line message when QUARK_SRC is unset and ../quark lacks cmd/quark", (t) => {
  const ws = makeWorkspace(t);
  // Even an empty ../quark directory without cmd/quark should not be treated as a Quark checkout.
  mkdirSync(join(ws.scratch, "quark"), { recursive: true });

  const res = runBuild(ws);
  assert.notEqual(res.status, 0);
  const lines = res.stderr.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `expected a one-line error message, got: ${res.stderr}`);
  assert.match(lines[0], /QUARK_SRC/);
  assert.match(lines[0], /npm run test:e2e:mock/);
});

test("check.yml defaults QUARK_REF to main via vars.QUARK_REF with no 40-char SHA fallback", () => {
  const workflow = readFileSync(join(repoRoot, ".github", "workflows", "check.yml"), "utf8");
  assert.match(workflow, /QUARK_REF:\s*\$\{\{\s*vars\.QUARK_REF\s*\|\|\s*'main'\s*\}\}/);
  assert.doesNotMatch(workflow, /QUARK_REF:.*[a-f0-9]{40}/);
});

test("renovate.json does not track QUARK_REF digests", () => {
  const raw = readFileSync(join(repoRoot, "renovate.json"), "utf8");
  const config = JSON.parse(raw);
  assert.equal(config.customManagers, undefined);
  assert.ok(!config.enabledManagers?.includes("custom.regex"));
  assert.doesNotMatch(raw, /autobutler-org\/quark/);
});

test("eslint.config.js ignores .saddle/ worktrees", async () => {
  const eslint = new ESLint({ cwd: repoRoot });
  assert.equal(await eslint.isPathIgnored(".saddle/worktrees/demo/src/index.ts"), true);
});

test(".nvmrc exists and matches CI node-version", () => {
  const nvmrcPath = join(repoRoot, ".nvmrc");
  assert.ok(existsSync(nvmrcPath), "expected .nvmrc to exist");
  const nvmrc = readFileSync(nvmrcPath, "utf8").trim();
  assert.match(nvmrc, /^\d+$/);

  const workflow = readFileSync(join(repoRoot, ".github", "workflows", "check.yml"), "utf8");
  const versions = [...workflow.matchAll(/node-version:\s*['"]?(\d+)['"]?/g)].map((m) => m[1]);
  assert.ok(versions.length > 0, "expected node-version entries in check.yml");
  for (const version of versions) {
    assert.equal(version, nvmrc);
  }
});
