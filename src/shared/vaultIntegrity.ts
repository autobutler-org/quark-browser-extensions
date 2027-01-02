import { blake2b } from "@noble/hashes/blake2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64, toBase64 } from "./authKey";
import type { VaultIntegrityProblemKind, VaultIntegritySummary } from "./types";

// Vault rollback, swap, and omission detection manifest codec and verifier, byte for byte compatible with
// autobutler-org/quark lib/services/vault_integrity.dart (#3617, #3703, #5355).

const encoder = new TextEncoder();

export const vaultIntegrityMaxSafeInt = Number.MAX_SAFE_INTEGER;
export const vaultIntegrityMaxManifestBytes = 1 << 20;
export const keyFingerprintBytes = 16;
export const digestBytes = 32;
export const entryBytes = 8 + digestBytes;
export const headerBytes = 60;
export const fixedOverheadBytes = headerBytes + digestBytes;
export const pinVersion = 1;
export const pinByteLength = 65;

const twoTo32 = 0x100000000;

const keyFingerprintDomain = encoder.encode("quark-vault-key-fingerprint-v1");
const manifestKeyDomain = encoder.encode("quark-vault-manifest-key-v1");
const manifestPrefix = Uint8Array.from([...encoder.encode("quark-vault-manifest-v1"), 0]);
const itemDigestPrefix = Uint8Array.from([...encoder.encode("quark-vault-item-digest-v1"), 0]);
const headHashPrefix = Uint8Array.from([...encoder.encode("quark-vault-head-v1"), 0]);

export type WireVaultItem = Readonly<{
  id: number;
  ciphertext: string;
  nonce: string;
  formatVersion: number;
}>;

export type VaultWireState = Readonly<{
  counter: number;
  manifest: Uint8Array | "invalid" | null;
  items: readonly WireVaultItem[];
}>;

export type VaultIntegrityManifestEntry = Readonly<{
  id: number;
  digest: Uint8Array;
}>;

export type VaultIntegrityManifest = Readonly<{
  keyFp: Uint8Array;
  counter: number;
  writtenAtMillis: number;
  entries: readonly VaultIntegrityManifestEntry[];
  rawBytes: Uint8Array;
  headHash: Uint8Array;
}>;

export type VaultIntegrityPin = Readonly<{
  keyFp: Uint8Array;
  counter: number;
  headHash: Uint8Array;
  writtenAtMillis: number;
}>;

export type VaultIntegrityPinReadResult =
  | Readonly<{ status: "absent" }>
  | Readonly<{ status: "present"; pin: VaultIntegrityPin }>
  | Readonly<{ status: "corrupt" }>
  | Readonly<{ status: "storageError" }>;

export type VaultIntegrityAlert = Readonly<{
  kind: VaultIntegrityProblemKind;
  manifestStripped: boolean;
  badManifest: boolean;
  missingCount: number;
  alteredItemIds: readonly number[];
  unexpectedItemIds: readonly number[];
  servedCounter: number;
  pinnedCounter: number | null;
  servedWrittenAtMillis: number | null;
  pinnedWrittenAtMillis: number | null;
  candidatePin: VaultIntegrityPin | null;
}>;

export type VaultIntegrityCheckResult =
  | Readonly<{ status: "verified"; manifest: VaultIntegrityManifest; nextPin: VaultIntegrityPin; isFirstSync: boolean }>
  | Readonly<{ status: "needsBootstrap" }>
  | Readonly<{ status: "alert"; alert: VaultIntegrityAlert }>;

export const constantTimeEquals = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
};

export const writeBe64 = (view: DataView, offset: number, value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0 || value > vaultIntegrityMaxSafeInt) {
    throw new RangeError(`be64 value out of range: ${value}`);
  }
  const high = Math.floor(value / twoTo32);
  const low = value - high * twoTo32;
  view.setUint32(offset, high, false);
  view.setUint32(offset + 4, low, false);
};

export const readBe64 = (view: DataView, offset: number): number | null => {
  const high = view.getUint32(offset, false);
  const low = view.getUint32(offset + 4, false);
  if (high > 0x001fffff) {
    return null;
  }
  return high * twoTo32 + low;
};

export const vaultKeyFingerprint = (vaultKey: Uint8Array): Uint8Array =>
  blake2b(keyFingerprintDomain, { dkLen: keyFingerprintBytes, key: vaultKey });

export const manifestMacKey = (vaultKey: Uint8Array): Uint8Array =>
  blake2b(manifestKeyDomain, { dkLen: digestBytes, key: vaultKey });

export const manifestMac = (vaultKey: Uint8Array, body: Uint8Array): Uint8Array => {
  const key = manifestMacKey(vaultKey);
  try {
    return blake2b(body, { dkLen: digestBytes, key });
  } finally {
    key.fill(0);
  }
};

export const hash256 = (message: Uint8Array): Uint8Array => blake2b(message, { dkLen: digestBytes });

export const headHash = (manifest: Uint8Array): Uint8Array => {
  const buffer = new Uint8Array(headHashPrefix.length + manifest.length);
  buffer.set(headHashPrefix, 0);
  buffer.set(manifest, headHashPrefix.length);
  return hash256(buffer);
};

export const itemDigest = (
  item: Readonly<{ id: number; formatVersion: number; nonce: Uint8Array; ciphertext: Uint8Array }>,
): Uint8Array => {
  if (!Number.isSafeInteger(item.id) || item.id < 1 || item.id > vaultIntegrityMaxSafeInt) {
    throw new RangeError(`item.id out of range: ${item.id}`);
  }
  if (!Number.isSafeInteger(item.formatVersion) || item.formatVersion < 1 || item.formatVersion > 0xffffffff) {
    throw new RangeError(`item.formatVersion out of range: ${item.formatVersion}`);
  }
  const total = itemDigestPrefix.length + 8 + 4 + 4 + item.nonce.length + 4 + item.ciphertext.length;
  const buffer = new Uint8Array(total);
  const view = new DataView(buffer.buffer);
  let offset = 0;
  buffer.set(itemDigestPrefix, offset);
  offset += itemDigestPrefix.length;
  writeBe64(view, offset, item.id);
  offset += 8;
  view.setUint32(offset, item.formatVersion, false);
  offset += 4;
  view.setUint32(offset, item.nonce.length, false);
  offset += 4;
  buffer.set(item.nonce, offset);
  offset += item.nonce.length;
  view.setUint32(offset, item.ciphertext.length, false);
  offset += 4;
  buffer.set(item.ciphertext, offset);
  return hash256(buffer);
};

export const wireItemDigest = (item: WireVaultItem): Uint8Array | null => {
  if (
    !Number.isSafeInteger(item.id) ||
    item.id < 1 ||
    item.id > vaultIntegrityMaxSafeInt ||
    !Number.isSafeInteger(item.formatVersion) ||
    item.formatVersion < 1 ||
    item.formatVersion > 0xffffffff
  ) {
    return null;
  }
  const nonce = fromBase64(item.nonce);
  const ciphertext = fromBase64(item.ciphertext);
  if (nonce === null || ciphertext === null) {
    return null;
  }
  return itemDigest({ id: item.id, formatVersion: item.formatVersion, nonce, ciphertext });
};

export const manifestToPin = (manifest: VaultIntegrityManifest): VaultIntegrityPin => ({
  keyFp: Uint8Array.from(manifest.keyFp),
  counter: manifest.counter,
  headHash: Uint8Array.from(manifest.headHash),
  writtenAtMillis: manifest.writtenAtMillis,
});

export const encodePin = (pin: VaultIntegrityPin): Uint8Array => {
  if (pin.keyFp.length !== keyFingerprintBytes) {
    throw new Error(`keyFp.length must be ${keyFingerprintBytes}`);
  }
  if (pin.headHash.length !== digestBytes) {
    throw new Error(`headHash.length must be ${digestBytes}`);
  }
  if (!Number.isSafeInteger(pin.counter) || pin.counter < 1 || pin.counter > vaultIntegrityMaxSafeInt) {
    throw new RangeError(`pin.counter out of range: ${pin.counter}`);
  }
  if (
    !Number.isSafeInteger(pin.writtenAtMillis) ||
    pin.writtenAtMillis < 0 ||
    pin.writtenAtMillis > vaultIntegrityMaxSafeInt
  ) {
    throw new RangeError(`pin.writtenAtMillis out of range: ${pin.writtenAtMillis}`);
  }
  const bytes = new Uint8Array(pinByteLength);
  const view = new DataView(bytes.buffer);
  bytes[0] = pinVersion;
  bytes.set(pin.keyFp, 1);
  writeBe64(view, 17, pin.counter);
  bytes.set(pin.headHash, 25);
  writeBe64(view, 57, pin.writtenAtMillis);
  return bytes;
};

export const decodePin = (bytes: Uint8Array): VaultIntegrityPin | null => {
  if (bytes.length !== pinByteLength || bytes[0] !== pinVersion) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const counter = readBe64(view, 17);
  const writtenAtMillis = readBe64(view, 57);
  if (counter === null || counter < 1 || writtenAtMillis === null) {
    return null;
  }
  return {
    keyFp: Uint8Array.from(bytes.subarray(1, 17)),
    counter,
    headHash: Uint8Array.from(bytes.subarray(25, 57)),
    writtenAtMillis,
  };
};

export const pinsEqual = (a: VaultIntegrityPin, b: VaultIntegrityPin): boolean =>
  a.counter === b.counter &&
  a.writtenAtMillis === b.writtenAtMillis &&
  constantTimeEquals(a.keyFp, b.keyFp) &&
  constantTimeEquals(a.headHash, b.headHash);

export const buildManifest = (params: Readonly<{
  vaultKey: Uint8Array;
  counter: number;
  writtenAtMillis: number;
  items: readonly WireVaultItem[];
}>): VaultIntegrityManifest => {
  const { vaultKey, counter, writtenAtMillis, items } = params;
  if (!Number.isSafeInteger(counter) || counter < 1 || counter > vaultIntegrityMaxSafeInt) {
    throw new RangeError(`counter out of range: ${counter}`);
  }
  if (!Number.isSafeInteger(writtenAtMillis) || writtenAtMillis < 0 || writtenAtMillis > vaultIntegrityMaxSafeInt) {
    throw new RangeError(`writtenAtMillis out of range: ${writtenAtMillis}`);
  }
  const keyFp = vaultKeyFingerprint(vaultKey);
  const sorted = [...items].sort((a, b) => a.id - b.id);
  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i]!;
    if (!Number.isSafeInteger(current.id) || current.id < 1 || current.id > vaultIntegrityMaxSafeInt) {
      throw new RangeError(`items[${i}].id out of range: ${current.id}`);
    }
    if (i > 0 && current.id === sorted[i - 1]!.id) {
      throw new Error(`duplicate item id in manifest: ${current.id}`);
    }
  }
  const totalBytes = fixedOverheadBytes + sorted.length * entryBytes;
  if (totalBytes > vaultIntegrityMaxManifestBytes) {
    throw new RangeError(`manifest exceeds ${vaultIntegrityMaxManifestBytes} bytes: ${totalBytes}`);
  }

  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(manifestPrefix, 0);
  bytes.set(keyFp, 24);
  writeBe64(view, 40, counter);
  writeBe64(view, 48, writtenAtMillis);
  view.setUint32(56, sorted.length, false);

  const entries: VaultIntegrityManifestEntry[] = [];
  let offset = headerBytes;
  for (const item of sorted) {
    const digest = wireItemDigest(item);
    if (digest === null) {
      throw new Error(`invalid wire item ${item.id}`);
    }
    writeBe64(view, offset, item.id);
    offset += 8;
    bytes.set(digest, offset);
    offset += digestBytes;
    entries.push({ id: item.id, digest });
  }

  const body = bytes.subarray(0, totalBytes - digestBytes);
  const mac = manifestMac(vaultKey, body);
  bytes.set(mac, totalBytes - digestBytes);

  return {
    keyFp,
    counter,
    writtenAtMillis,
    entries,
    rawBytes: bytes,
    headHash: headHash(bytes),
  };
};

export const parseAndVerifyManifest = (vaultKey: Uint8Array, bytes: Uint8Array): VaultIntegrityManifest | null => {
  if (bytes.length < fixedOverheadBytes || bytes.length > vaultIntegrityMaxManifestBytes) {
    return null;
  }
  for (let i = 0; i < manifestPrefix.length; i += 1) {
    if (bytes[i] !== manifestPrefix[i]) {
      return null;
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(56, false);
  if (bytes.length !== fixedOverheadBytes + count * entryBytes) {
    return null;
  }

  const body = bytes.subarray(0, bytes.length - digestBytes);
  const providedMac = bytes.subarray(bytes.length - digestBytes);
  const expectedMac = manifestMac(vaultKey, body);
  if (!constantTimeEquals(providedMac, expectedMac)) {
    return null;
  }

  const keyFp = Uint8Array.from(bytes.subarray(24, 40));
  if (!constantTimeEquals(keyFp, vaultKeyFingerprint(vaultKey))) {
    return null;
  }

  const counter = readBe64(view, 40);
  const writtenAtMillis = readBe64(view, 48);
  if (counter === null || counter < 1 || writtenAtMillis === null) {
    return null;
  }

  const entries: VaultIntegrityManifestEntry[] = [];
  let prevId = 0;
  let offset = headerBytes;
  for (let i = 0; i < count; i += 1) {
    const id = readBe64(view, offset);
    offset += 8;
    if (id === null || id < 1 || id <= prevId) {
      return null;
    }
    prevId = id;
    const digest = Uint8Array.from(bytes.subarray(offset, offset + digestBytes));
    offset += digestBytes;
    entries.push({ id, digest });
  }

  const rawBytes = Uint8Array.from(bytes);
  return {
    keyFp,
    counter,
    writtenAtMillis,
    entries,
    rawBytes,
    headHash: headHash(rawBytes),
  };
};

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

// Matches Quark's vaultBiometricAccountKey (`acct_<hex(sha256(normalizedHost + "\0" + username))>`).
export const vaultAccountKey = (host: string, username: string): string | null => {
  const trimmedHost = host.trim().toLowerCase();
  const normalizedHost = trimmedHost.replace(/\/+$/, "");
  const effectiveHost = normalizedHost === "" ? trimmedHost : normalizedHost;
  if (effectiveHost === "" || username === "") {
    return null;
  }
  return `acct_${toHex(sha256(encoder.encode(`${effectiveHost}\0${username}`)))}`;
};

// Fallback pin slot when a connection predates account-scoped sessions (or in tests with bare connections).
export const vaultServerPinKey = (server: string): string => {
  const trimmed = server.trim().toLowerCase();
  const normalized = trimmed.replace(/\/+$/, "");
  return `srv_${toHex(sha256(encoder.encode(normalized === "" ? trimmed : normalized)))}`;
};

export const drawItemId = (
  taken: ReadonlySet<number>,
  randomBytes: (length: number) => Uint8Array = (length) => crypto.getRandomValues(new Uint8Array(length)),
): number => {
  for (;;) {
    const bytes = randomBytes(7);
    const high21 = (((bytes[0] ?? 0) & 0x1f) << 16) | ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0);
    const low32 = (((bytes[3] ?? 0) << 24) | ((bytes[4] ?? 0) << 16) | ((bytes[5] ?? 0) << 8) | (bytes[6] ?? 0)) >>> 0;
    const id = high21 * twoTo32 + low32;
    if (id >= 1 && id <= vaultIntegrityMaxSafeInt && !taken.has(id)) {
      return id;
    }
  }
};

const makeAlert = (
  kind: VaultIntegrityProblemKind,
  overrides: Partial<Omit<VaultIntegrityAlert, "kind">> = {},
): VaultIntegrityCheckResult => ({
  status: "alert",
  alert: {
    kind,
    manifestStripped: false,
    badManifest: false,
    missingCount: 0,
    alteredItemIds: [],
    unexpectedItemIds: [],
    servedCounter: 0,
    pinnedCounter: null,
    servedWrittenAtMillis: null,
    pinnedWrittenAtMillis: null,
    candidatePin: null,
    ...overrides,
  },
});

export const verifyVaultIntegrity = (params: Readonly<{
  vaultKey: Uint8Array;
  state: VaultWireState;
  pinResult: VaultIntegrityPinReadResult;
}>): VaultIntegrityCheckResult => {
  const { vaultKey, state, pinResult } = params;
  const pinProblem: VaultIntegrityProblemKind | null =
    pinResult.status === "corrupt"
      ? "pinCorrupt"
      : pinResult.status === "storageError"
        ? "pinStorageError"
        : null;
  const resolvedPin = pinResult.status === "present" ? pinResult.pin : null;

  if (!Number.isSafeInteger(state.counter) || state.counter < 0 || state.counter > vaultIntegrityMaxSafeInt) {
    return makeAlert("tampered", {
      badManifest: true,
      servedCounter: state.counter,
      pinnedCounter: resolvedPin?.counter ?? null,
      pinnedWrittenAtMillis: resolvedPin?.writtenAtMillis ?? null,
    });
  }

  if (state.manifest === "invalid") {
    return makeAlert("tampered", {
      badManifest: true,
      servedCounter: state.counter,
      pinnedCounter: resolvedPin?.counter ?? null,
      pinnedWrittenAtMillis: resolvedPin?.writtenAtMillis ?? null,
    });
  }

  const currentKeyFp = vaultKeyFingerprint(vaultKey);

  // 1. Check manifest presence.
  if (state.manifest === null) {
    if (pinProblem !== null) {
      if (state.counter !== 0) {
        return makeAlert("tampered", { badManifest: true, servedCounter: state.counter });
      }
      return makeAlert(pinProblem, { manifestStripped: true, servedCounter: 0 });
    }
    if (resolvedPin === null) {
      if (state.counter !== 0) {
        return makeAlert("tampered", { badManifest: true, servedCounter: state.counter });
      }
      return { status: "needsBootstrap" };
    }
    if (!constantTimeEquals(resolvedPin.keyFp, currentKeyFp)) {
      return makeAlert("replaced", {
        manifestStripped: true,
        servedCounter: state.counter,
        pinnedCounter: resolvedPin.counter,
        pinnedWrittenAtMillis: resolvedPin.writtenAtMillis,
      });
    }
    return makeAlert("rollback", {
      manifestStripped: true,
      servedCounter: state.counter,
      pinnedCounter: resolvedPin.counter,
      pinnedWrittenAtMillis: resolvedPin.writtenAtMillis,
    });
  }

  // 2. Parse and verify manifest structure, MAC, keyFp, and plaintext counter.
  const manifest = parseAndVerifyManifest(vaultKey, state.manifest);
  if (manifest === null || manifest.counter !== state.counter) {
    return makeAlert("tampered", {
      badManifest: true,
      servedCounter: state.counter,
      pinnedCounter: resolvedPin?.counter ?? null,
      pinnedWrittenAtMillis: resolvedPin?.writtenAtMillis ?? null,
    });
  }

  // 3. Compare served items against manifest digests.
  const expectedDigests = new Map<number, Uint8Array>(manifest.entries.map((entry) => [entry.id, entry.digest]));
  const seenIds = new Set<number>();
  const alteredIds = new Set<number>();
  const unexpectedIds = new Set<number>();

  for (const item of state.items) {
    if (seenIds.has(item.id)) {
      unexpectedIds.add(item.id);
      continue;
    }
    seenIds.add(item.id);
    const expectedDigest = expectedDigests.get(item.id);
    if (expectedDigest === undefined) {
      unexpectedIds.add(item.id);
      continue;
    }
    const actualDigest = wireItemDigest(item);
    if (actualDigest === null || !constantTimeEquals(actualDigest, expectedDigest)) {
      alteredIds.add(item.id);
    }
  }

  let missingCount = 0;
  for (const id of expectedDigests.keys()) {
    if (!seenIds.has(id)) {
      missingCount += 1;
    }
  }

  if (missingCount > 0 || alteredIds.size > 0 || unexpectedIds.size > 0) {
    return makeAlert("tampered", {
      missingCount,
      alteredItemIds: [...alteredIds].sort((a, b) => a - b),
      unexpectedItemIds: [...unexpectedIds].sort((a, b) => a - b),
      servedCounter: manifest.counter,
      pinnedCounter: resolvedPin?.counter ?? null,
      servedWrittenAtMillis: manifest.writtenAtMillis,
      pinnedWrittenAtMillis: resolvedPin?.writtenAtMillis ?? null,
    });
  }

  // 4. Compare against local head pin.
  const candidatePin = manifestToPin(manifest);
  if (pinProblem !== null) {
    return makeAlert(pinProblem, {
      servedCounter: manifest.counter,
      servedWrittenAtMillis: manifest.writtenAtMillis,
      candidatePin,
    });
  }
  if (resolvedPin === null) {
    return { status: "verified", manifest, nextPin: candidatePin, isFirstSync: true };
  }
  if (!constantTimeEquals(resolvedPin.keyFp, manifest.keyFp)) {
    return makeAlert("replaced", {
      servedCounter: manifest.counter,
      pinnedCounter: resolvedPin.counter,
      servedWrittenAtMillis: manifest.writtenAtMillis,
      pinnedWrittenAtMillis: resolvedPin.writtenAtMillis,
      candidatePin,
    });
  }
  if (manifest.counter < resolvedPin.counter) {
    return makeAlert("rollback", {
      servedCounter: manifest.counter,
      pinnedCounter: resolvedPin.counter,
      servedWrittenAtMillis: manifest.writtenAtMillis,
      pinnedWrittenAtMillis: resolvedPin.writtenAtMillis,
      candidatePin,
    });
  }
  if (manifest.counter === resolvedPin.counter && !constantTimeEquals(manifest.headHash, resolvedPin.headHash)) {
    return makeAlert("fork", {
      servedCounter: manifest.counter,
      pinnedCounter: resolvedPin.counter,
      servedWrittenAtMillis: manifest.writtenAtMillis,
      pinnedWrittenAtMillis: resolvedPin.writtenAtMillis,
      candidatePin,
    });
  }

  return { status: "verified", manifest, nextPin: candidatePin, isFirstSync: false };
};

export const summarizeAlert = (alert: VaultIntegrityAlert): VaultIntegritySummary => ({
  kind: alert.kind,
  manifestStripped: alert.manifestStripped,
  badManifest: alert.badManifest,
  missingCount: alert.missingCount,
  alteredItemIds: alert.alteredItemIds,
  unexpectedItemIds: alert.unexpectedItemIds,
  servedCounter: alert.servedCounter,
  pinnedCounter: alert.pinnedCounter,
  servedWrittenAtMillis: alert.servedWrittenAtMillis,
  pinnedWrittenAtMillis: alert.pinnedWrittenAtMillis,
  token: [
    alert.kind,
    alert.servedCounter,
    alert.manifestStripped ? 1 : 0,
    alert.badManifest ? 1 : 0,
    alert.missingCount,
    alert.alteredItemIds.join(","),
    alert.unexpectedItemIds.join(","),
    alert.candidatePin === null ? "none" : toBase64(encodePin(alert.candidatePin)),
  ].join(":"),
});
