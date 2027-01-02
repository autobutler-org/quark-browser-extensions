// Tests for store screenshots, promo tile config, and store metadata/docs consistency,
// run with `npm run test:scripts` (node:test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const read = (rel) => readFileSync(join(repoRoot, rel), "utf8");

test("screenshots.spec.js uses per-account vaultItems and generates all 4 store screenshots plus 440x280 promo tile", () => {
  const spec = read("scripts/screenshots.spec.js");
  assert.doesNotMatch(spec, /\/vault\/unlock|\/vault\/entries|masterPassword/);
  assert.match(spec, /vaultItems/);
  assert.match(spec, /quark\.seed\.vaultKey/);
  for (const file of ["1-popup.png", "2-fill-picker.png", "3-save-offer.png", "4-options.png", "promo-440x280.png"]) {
    assert.ok(spec.includes(file), `expected screenshots.spec.js to generate ${file}`);
  }
  assert.doesNotMatch(spec, /AutoButler app/i);
});

test("e2e/tsconfig.json typechecks scripts/screenshots.spec.js and scripts/screenshots.config.js", () => {
  const tsconfig = JSON.parse(read("e2e/tsconfig.json"));
  assert.equal(tsconfig.compilerOptions?.allowJs, true);
  assert.equal(tsconfig.compilerOptions?.checkJs, true);
  assert.ok(tsconfig.include?.includes("../scripts/screenshots.spec.js"));
  assert.ok(tsconfig.include?.includes("../scripts/screenshots.config.js"));
});

test("AMO metadata and reviewer notes match .nvmrc Node version and popup server entry", () => {
  const nodeMajor = read(".nvmrc").trim();
  const metadata = JSON.parse(read(".github/amo-metadata.json"));
  const notes = metadata.version?.approval_notes ?? "";
  assert.match(notes, new RegExp(`Node\\.js ${nodeMajor}\\b`));
  assert.match(notes, /in its popup\b/);
  assert.doesNotMatch(notes, /in its options\b/);

  const amoNotes = read("docs/store/amo-notes.md");
  assert.match(amoNotes, new RegExp(`Node\\.js ${nodeMajor}\\b`));
  assert.doesNotMatch(amoNotes, /Node\.js 22\b/);
});

test("store docs agree on Firefox desktop-only AMO listing and data_collection_permissions", () => {
  const permissions = read("docs/store/permissions.md");
  const listing = read("docs/store/listing.md");
  const amoNotes = read("docs/store/amo-notes.md");
  const parity = read("docs/firefox-parity.md");
  const releasing = read(".github/RELEASING.md");
  const wxtConfig = read("wxt.config.ts");

  // None of the docs should instruct offering Firefox for Android on AMO.
  assert.doesNotMatch(permissions, /Tick Firefox for Android/i);
  assert.doesNotMatch(listing, /\|\s*Minimum versions\s*\|[^\n]*Firefox for Android 142\s*\|/);
  assert.doesNotMatch(amoNotes, /minimum version is Firefox 140 on desktop and Firefox for Android 142/);
  assert.doesNotMatch(parity, /supports Firefox 140 and later on desktop.*and Firefox for Android 142/);

  for (const [name, doc] of [
    ["docs/store/permissions.md", permissions],
    ["docs/store/listing.md", listing],
    ["docs/store/amo-notes.md", amoNotes],
    ["docs/firefox-parity.md", parity],
    [".github/RELEASING.md", releasing],
  ]) {
    assert.match(doc, /desktop/i, `expected ${name} to state Firefox desktop support`);
    assert.match(doc, /Firefox\s+for\s+Android/i, `expected ${name} to clarify Firefox for Android is not targeted on AMO`);
  }

  // data_collection_permissions: { required: ["none"] } stays consistent.
  for (const [name, doc] of [
    ["wxt.config.ts", wxtConfig],
    ["docs/store/permissions.md", permissions],
    ["docs/store/amo-notes.md", amoNotes],
  ]) {
    assert.match(doc, /data_collection_permissions[\s\S]{0,60}required:\s*\["none"\]/, `expected ${name} to document required: ["none"]`);
  }
});
