import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromBase64, toBase64 } from "../src/shared/authKey";
import {
  buildManifest,
  constantTimeEquals,
  decodePin,
  digestBytes,
  drawItemId,
  encodePin,
  fixedOverheadBytes,
  headHash,
  itemDigest,
  keyFingerprintBytes,
  manifestMac,
  manifestMacKey,
  manifestToPin,
  parseAndVerifyManifest,
  pinByteLength,
  pinsEqual,
  readBe64,
  summarizeAlert,
  vaultAccountKey,
  vaultIntegrityMaxManifestBytes,
  vaultIntegrityMaxSafeInt,
  vaultKeyFingerprint,
  vaultServerPinKey,
  verifyVaultIntegrity,
  wireItemDigest,
  writeBe64,
  type VaultIntegrityPinReadResult,
  type WireVaultItem,
} from "../src/shared/vaultIntegrity";

type Vectors = {
  fingerprints: readonly { name: string; key: readonly number[]; fingerprint: string }[];
  accountKeys: readonly { host: string; username: string; accountKey: string | null }[];
  cacheSnapshot: {
    invalidSnapshots: readonly { name: string; json: string }[];
  };
  manifestAutofill: {
    vaultKey: readonly number[];
    otherVaultKey: readonly number[];
    keyFingerprint: string;
    manifestKey: string;
    items: readonly (WireVaultItem & { itemDigest: string })[];
    pinCounter5: {
      counter: number;
      writtenAtMillis: number;
      manifest: string;
      headHash: string;
      encodedPin: string;
    };
    pinCounter6: {
      counter: number;
      writtenAtMillis: number;
      manifest: string;
      headHash: string;
      encodedPin: string;
    };
    cases: readonly {
      name: string;
      snapshotJson: string;
      headPin: string | null;
      expectOk: boolean;
      expectedError: string | null;
      expectedOpenedIds?: readonly number[];
    }[];
  };
};

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "testdata/vault_autofill_vectors.json"), "utf8"),
) as Vectors;

const b64 = (text: string): Uint8Array => {
  const decoded = fromBase64(text);
  if (decoded === null) throw new Error(`bad base64 in fixture: ${text}`);
  return decoded;
};

describe("shared vault_autofill_vectors.json", () => {
  const mf = vectors.manifestAutofill;
  const vaultKey = Uint8Array.from(mf.vaultKey);
  const otherKey = Uint8Array.from(mf.otherVaultKey);

  it("matches every pinned vaultKeyFingerprint vector", () => {
    for (const vector of vectors.fingerprints) {
      const fp = vaultKeyFingerprint(Uint8Array.from(vector.key));
      expect(fp).toHaveLength(keyFingerprintBytes);
      expect(toBase64(fp), vector.name).toBe(vector.fingerprint);
    }
  });

  it("matches every pinned vaultAccountKey vector", () => {
    for (const vector of vectors.accountKeys) {
      expect(vaultAccountKey(vector.host, vector.username)).toBe(vector.accountKey);
    }
    expect(vaultServerPinKey("https://Quark.Local///")).toBe(vaultServerPinKey("https://quark.local"));
  });

  it("derives the pinned manifest MAC key and item digests (including 53-bit safe integer IDs)", () => {
    expect(toBase64(manifestMacKey(vaultKey))).toBe(mf.manifestKey);
    for (const item of mf.items) {
      const digest = wireItemDigest(item);
      expect(digest).not.toBeNull();
      expect(digest).toHaveLength(digestBytes);
      expect(toBase64(digest!)).toBe(item.itemDigest);
    }
  });

  it.each([
    ["pinCounter5", mf.pinCounter5],
    ["pinCounter6", mf.pinCounter6],
  ] as const)("builds, MACs, parses, and encodes the 65-byte pin for %s byte for byte", (_label, pinned) => {
    const built = buildManifest({
      vaultKey,
      counter: pinned.counter,
      writtenAtMillis: pinned.writtenAtMillis,
      items: mf.items,
    });
    expect(toBase64(built.rawBytes)).toBe(pinned.manifest);
    expect(toBase64(built.headHash)).toBe(pinned.headHash);
    expect(toBase64(headHash(built.rawBytes))).toBe(pinned.headHash);
    expect(built.entries.map((entry) => entry.id)).toEqual([7, 42, 9007199254740900]);

    const parsed = parseAndVerifyManifest(vaultKey, b64(pinned.manifest));
    expect(parsed).not.toBeNull();
    expect(parsed!.counter).toBe(pinned.counter);
    expect(parsed!.writtenAtMillis).toBe(pinned.writtenAtMillis);
    expect(toBase64(parsed!.keyFp)).toBe(mf.keyFingerprint);
    expect(toBase64(parsed!.headHash)).toBe(pinned.headHash);
    expect(parseAndVerifyManifest(otherKey, b64(pinned.manifest))).toBeNull();

    const pin = manifestToPin(parsed!);
    const encoded = encodePin(pin);
    expect(encoded).toHaveLength(pinByteLength);
    expect(toBase64(encoded)).toBe(pinned.encodedPin);
    const decoded = decodePin(b64(pinned.encodedPin));
    expect(decoded).not.toBeNull();
    expect(pinsEqual(decoded!, pin)).toBe(true);
  });

  const expectedKindByCase: Readonly<Record<string, string>> = {
    "downgrade attack: counter == 0 and null manifest while pin.counter > 0": "rollback",
    "downgrade attack: legacy cache omitting counter and manifest while pin.counter > 0": "rollback",
    "missing manifest with positive cache counter": "tampered",
    "present manifest with zero cache counter": "tampered",
    "cache counter disagrees with manifest counter": "tampered",
    "rollback attack: cache.counter < pin.counter": "rollback",
    "same-counter fork: cache.counter == pin.counter with different headHash": "fork",
    "key fingerprint mismatch on head pin (pin.keyFp != keyFp)": "replaced",
    "corrupt stored head pin bytes": "pinCorrupt",
    "tampered manifest MAC": "tampered",
    "tampered manifest header/body byte": "tampered",
    "manifest authenticated under a different vaultKey": "tampered",
    "unsorted item IDs in manifest with valid MAC": "tampered",
    "omitted item from cache.items": "tampered",
    "extra un-manifested item in cache.items": "tampered",
    "duplicate item ID in cache.items": "tampered",
    "swapped item IDs between two cached items": "tampered",
    "tampered item ciphertext": "tampered",
    "tampered item nonce": "tampered",
    "tampered item formatVersion (1 changed to 2)": "tampered",
  };

  it.each(mf.cases)("verifies shared case: $name", (testCase) => {
    const raw = JSON.parse(testCase.snapshotJson) as {
      keyFingerprint: string;
      counter?: number;
      manifest?: string | null;
      items: WireVaultItem[];
    };
    // Native autofill cache vector "snapshot keyFingerprint mismatch against vaultKey" tests outer cache metadata.
    if (testCase.expectedError === "fingerprintMismatch") {
      expect(raw.keyFingerprint).not.toBe(toBase64(vaultKeyFingerprint(vaultKey)));
      return;
    }

    const pinResult: VaultIntegrityPinReadResult =
      testCase.headPin === null
        ? { status: "absent" }
        : (() => {
            const bytes = fromBase64(testCase.headPin);
            const decoded = bytes === null ? null : decodePin(bytes);
            return decoded === null ? { status: "corrupt" } : { status: "present", pin: decoded };
          })();

    const rawManifest = raw.manifest ?? null;
    const manifestBytes =
      rawManifest === null ? null : rawManifest === "" ? ("invalid" as const) : (fromBase64(rawManifest) ?? ("invalid" as const));

    const outcome = verifyVaultIntegrity({
      vaultKey,
      state: {
        counter: raw.counter ?? 0,
        manifest: manifestBytes,
        items: raw.items,
      },
      pinResult,
    });

    if (testCase.expectOk) {
      expect(["verified", "needsBootstrap"]).toContain(outcome.status);
    } else {
      expect(outcome.status).toBe("alert");
      if (outcome.status === "alert") {
        expect(outcome.alert.kind).toBe(expectedKindByCase[testCase.name]);
        const summary = summarizeAlert(outcome.alert);
        expect(summary.kind).toBe(outcome.alert.kind);
        expect(summary.token).not.toBe("");
      }
    }
  });

  it("flags malformed manifest strings and negative counters as tampered", () => {
    for (const invalid of vectors.cacheSnapshot.invalidSnapshots) {
      if (!invalid.json.startsWith("{")) continue;
      const parsed = JSON.parse(invalid.json) as { counter?: unknown; manifest?: unknown };
      if (!("counter" in parsed) && !("manifest" in parsed)) continue;
      const counter =
        typeof parsed.counter === "number" && Number.isSafeInteger(parsed.counter) && parsed.counter >= 0 ? parsed.counter : -1;
      const manifest =
        parsed.manifest === null
          ? null
          : typeof parsed.manifest === "string" && parsed.manifest.length > 0
            ? (fromBase64(parsed.manifest) ?? ("invalid" as const))
            : ("invalid" as const);
      const result = verifyVaultIntegrity({
        vaultKey,
        state: { counter, manifest, items: [] },
        pinResult: { status: "absent" },
      });
      expect(result).toMatchObject({ status: "alert", alert: { kind: "tampered", badManifest: true } });
    }
  });
});

describe("codec bounds, pin storage errors, and random item IDs", () => {
  const keyA = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const keyB = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
  const sampleItem: WireVaultItem = {
    id: 10,
    ciphertext: toBase64(Uint8Array.from({ length: 32 }, (_, i) => i)),
    nonce: toBase64(Uint8Array.from({ length: 24 }, (_, i) => i)),
    formatVersion: 1,
  };

  it("compares byte slices in constant time", () => {
    expect(constantTimeEquals(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3))).toBe(true);
    expect(constantTimeEquals(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4))).toBe(false);
    expect(constantTimeEquals(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 3))).toBe(false);
  });

  it("reads and writes unsigned 64-bit big-endian safe integers and rejects values >= 2^53", () => {
    const buffer = new Uint8Array(8);
    const view = new DataView(buffer.buffer);
    for (const value of [0, 1, 0xffffffff, 0x100000000, vaultIntegrityMaxSafeInt]) {
      writeBe64(view, 0, value);
      expect(readBe64(view, 0)).toBe(value);
    }
    expect(() => writeBe64(view, 0, -1)).toThrow(RangeError);
    expect(() => writeBe64(view, 0, vaultIntegrityMaxSafeInt + 1)).toThrow(RangeError);
    expect(() => writeBe64(view, 0, 1.5)).toThrow(RangeError);

    view.setUint32(0, 0x00200000, false);
    view.setUint32(4, 0, false);
    expect(readBe64(view, 0)).toBeNull();
  });

  it("rejects out-of-range item digests, duplicate IDs, bad counters, and truncated manifests", () => {
    expect(
      () =>
        itemDigest({
          id: 0,
          formatVersion: 1,
          nonce: new Uint8Array(24),
          ciphertext: new Uint8Array(32),
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        itemDigest({
          id: 1,
          formatVersion: 0,
          nonce: new Uint8Array(24),
          ciphertext: new Uint8Array(32),
        }),
    ).toThrow(RangeError);

    expect(wireItemDigest({ ...sampleItem, id: 0 })).toBeNull();
    expect(wireItemDigest({ ...sampleItem, formatVersion: 0 })).toBeNull();
    expect(wireItemDigest({ ...sampleItem, nonce: "%%%not-base64%%%" })).toBeNull();

    expect(() => buildManifest({ vaultKey: keyA, counter: 0, writtenAtMillis: 1000, items: [] })).toThrow(RangeError);
    expect(() => buildManifest({ vaultKey: keyA, counter: 1, writtenAtMillis: -1, items: [] })).toThrow(RangeError);
    expect(() => buildManifest({ vaultKey: keyA, counter: 1, writtenAtMillis: 1000, items: [sampleItem, sampleItem] })).toThrow();

    expect(parseAndVerifyManifest(keyA, new Uint8Array(fixedOverheadBytes - 1))).toBeNull();
    expect(parseAndVerifyManifest(keyA, new Uint8Array(vaultIntegrityMaxManifestBytes + 1))).toBeNull();

    // Valid header prefix, wrong declared entry count for length.
    const empty = buildManifest({ vaultKey: keyA, counter: 1, writtenAtMillis: 1000, items: [] });
    const badLength = new Uint8Array(empty.rawBytes.length + 4);
    badLength.set(empty.rawBytes);
    expect(parseAndVerifyManifest(keyA, badLength)).toBeNull();

    // Counter = 0 forged with a valid MAC is still rejected structurally.
    const forgedZeroCounter = new Uint8Array(empty.rawBytes);
    const view = new DataView(forgedZeroCounter.buffer);
    writeBe64(view, 40, 0);
    forgedZeroCounter.set(manifestMac(keyA, forgedZeroCounter.subarray(0, forgedZeroCounter.length - digestBytes)), forgedZeroCounter.length - digestBytes);
    expect(parseAndVerifyManifest(keyA, forgedZeroCounter)).toBeNull();
  });

  it("rejects malformed pins and validates encodePin ranges", () => {
    const manifest = buildManifest({ vaultKey: keyA, counter: 2, writtenAtMillis: 5000, items: [sampleItem] });
    const validPin = manifestToPin(manifest);
    expect(decodePin(new Uint8Array(10))).toBeNull();

    const zeroCounterBytes = encodePin(validPin);
    writeBe64(new DataView(zeroCounterBytes.buffer), 17, 0);
    expect(decodePin(zeroCounterBytes)).toBeNull();

    expect(() => encodePin({ ...validPin, keyFp: new Uint8Array(15) })).toThrow();
    expect(() => encodePin({ ...validPin, headHash: new Uint8Array(31) })).toThrow();
    expect(() => encodePin({ ...validPin, counter: 0 })).toThrow(RangeError);
    expect(() => encodePin({ ...validPin, writtenAtMillis: -1 })).toThrow(RangeError);
  });

  it("classifies stripped manifest with changed vault key as replaced, and surfaces pinStorageError", () => {
    const oldManifest = buildManifest({ vaultKey: keyA, counter: 3, writtenAtMillis: 10_000, items: [sampleItem] });
    const oldPin = manifestToPin(oldManifest);

    const replacedStripped = verifyVaultIntegrity({
      vaultKey: keyB,
      state: { counter: 0, manifest: null, items: [] },
      pinResult: { status: "present", pin: oldPin },
    });
    expect(replacedStripped).toMatchObject({
      status: "alert",
      alert: { kind: "replaced", manifestStripped: true, candidatePin: null },
    });

    const storageErrStripped = verifyVaultIntegrity({
      vaultKey: keyA,
      state: { counter: 0, manifest: null, items: [] },
      pinResult: { status: "storageError" },
    });
    expect(storageErrStripped).toMatchObject({
      status: "alert",
      alert: { kind: "pinStorageError", manifestStripped: true },
    });

    const storageErrTampered = verifyVaultIntegrity({
      vaultKey: keyA,
      state: { counter: 2, manifest: null, items: [] },
      pinResult: { status: "storageError" },
    });
    expect(storageErrTampered).toMatchObject({
      status: "alert",
      alert: { kind: "tampered", badManifest: true },
    });

    const storageErrWithValidManifest = verifyVaultIntegrity({
      vaultKey: keyA,
      state: { counter: 3, manifest: oldManifest.rawBytes, items: [sampleItem] },
      pinResult: { status: "storageError" },
    });
    expect(storageErrWithValidManifest).toMatchObject({
      status: "alert",
      alert: { kind: "pinStorageError", servedCounter: 3 },
    });
  });

  it("draws cryptographically random positive safe integers in [1, 2^53 - 1] avoiding collisions", () => {
    let call = 0;
    const sequence = [
      // First draw: all zeros -> 0 (rejected)
      new Uint8Array([0, 0, 0, 0, 0, 0, 0]),
      // Second draw: 42 (taken -> rejected)
      new Uint8Array([0, 0, 0, 0, 0, 0, 42]),
      // Third draw: all 0xff -> masked to 2^53 - 1 (accepted)
      new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    ];
    const drawn = drawItemId(new Set([42]), () => sequence[call++]!);
    expect(drawn).toBe(vaultIntegrityMaxSafeInt);
    expect(call).toBe(3);

    for (let i = 0; i < 50; i += 1) {
      const id = drawItemId(new Set());
      expect(Number.isSafeInteger(id)).toBe(true);
      expect(id).toBeGreaterThanOrEqual(1);
      expect(id).toBeLessThanOrEqual(vaultIntegrityMaxSafeInt);
    }
  });
});
