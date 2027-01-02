import { createHmac, randomBytes } from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const periodSeconds = 30;
const digits = 6;

export const base32Encode = (bytes: Uint8Array): string => {
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  return (bits.match(/.{1,5}/g) ?? []).map((chunk) => alphabet[parseInt(chunk.padEnd(5, "0"), 2)] ?? "").join("");
};

export const base32Decode = (secret: string): Buffer | null => {
  const clean = secret.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (clean === "" || [...clean].some((char) => !alphabet.includes(char))) return null;
  const bits = [...clean].map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0")).join("");
  return Buffer.from(
    Array.from({ length: Math.floor(bits.length / 8) }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2)),
  );
};

export const generateTotpSecret = (): string => base32Encode(randomBytes(20));

export const stepAt = (nowMs = Date.now()): number => Math.floor(nowMs / (periodSeconds * 1000));

const codeForStep = (key: Buffer, step: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    ((mac[offset + 1] ?? 0) << 16) |
    ((mac[offset + 2] ?? 0) << 8) |
    (mac[offset + 3] ?? 0);
  return String(binary % 10 ** digits).padStart(digits, "0");
};

export const totpAt = (secret: string, nowMs = Date.now()): string => {
  const key = base32Decode(secret);
  if (key === null) throw new Error("invalid TOTP secret");
  return codeForStep(key, stepAt(nowMs));
};

// Matches Quark's totputil.Verify: 6 decimal digits, accepting [step - 1, step, step + 1].
export const verifyTotp = (secret: string, code: string, nowMs = Date.now()): number | null => {
  const trimmed = code.trim();
  if (!/^\d{6}$/.test(trimmed)) return null;
  const key = base32Decode(secret);
  if (key === null) return null;
  const current = stepAt(nowMs);
  for (const delta of [-1, 0, 1]) {
    const step = current + delta;
    if (step >= 0 && codeForStep(key, step) === trimmed) return step;
  }
  return null;
};

export const wrongTotp = (secret: string, nowMs = Date.now()): string => {
  for (const candidate of ["000000", "111111", "222222", "333333"]) {
    if (verifyTotp(secret, candidate, nowMs) === null) return candidate;
  }
  throw new Error("unreachable: 4 candidates against 3 accepted steps");
};
