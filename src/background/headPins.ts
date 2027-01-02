import { fromBase64, toBase64 } from "../shared/authKey";
import {
  decodePin,
  encodePin,
  type VaultIntegrityPin,
  type VaultIntegrityPinReadResult,
} from "../shared/vaultIntegrity";
import { loadVaultHeads, saveVaultHeads } from "./sealKey";

export type HeadPinStore = Readonly<{
  read: (pinKey: string) => Promise<VaultIntegrityPinReadResult>;
  write: (pinKey: string, pin: VaultIntegrityPin) => Promise<boolean>;
}>;

export type RawHeadRecords = Readonly<{
  load: () => Promise<Readonly<Record<string, unknown>> | "corrupt" | null>;
  save: (heads: Readonly<Record<string, string>>) => Promise<void>;
}>;

export const createHeadPinStore = (records: RawHeadRecords): HeadPinStore => {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    read: (pinKey) =>
      serial(async (): Promise<VaultIntegrityPinReadResult> => {
        let heads: Readonly<Record<string, unknown>> | "corrupt" | null;
        try {
          heads = await records.load();
        } catch {
          return { status: "storageError" };
        }
        if (heads === "corrupt") {
          return { status: "corrupt" };
        }
        if (heads === null || !(pinKey in heads)) {
          return { status: "absent" };
        }
        const encoded = heads[pinKey];
        if (typeof encoded !== "string" || encoded === "") {
          return { status: "corrupt" };
        }
        const bytes = fromBase64(encoded);
        const pin = bytes === null ? null : decodePin(bytes);
        return pin === null ? { status: "corrupt" } : { status: "present", pin };
      }),

    write: (pinKey, pin) =>
      serial(async (): Promise<boolean> => {
        const encoded = toBase64(encodePin(pin));
        try {
          const existing = await records.load();
          const clean: Record<string, string> = {};
          if (existing !== null && existing !== "corrupt") {
            for (const [key, value] of Object.entries(existing)) {
              if (typeof value === "string") {
                clean[key] = value;
              }
            }
          }
          clean[pinKey] = encoded;
          await records.save(clean);
          return true;
        } catch {
          return false;
        }
      }),
  };
};

export const headPinStore: HeadPinStore = createHeadPinStore({
  load: loadVaultHeads,
  save: saveVaultHeads,
});
