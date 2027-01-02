import type { SaveAction, SaveOffer } from "../background/save";
import type { SiteMatch } from "./host";
import type { CharClass } from "./password";
import type { OtpCode } from "./totp";
import type { Credentials, EntrySummary, MatchMode, Result, Settings, VaultHealth, VaultState } from "./types";

export type Request =
  | Readonly<{ type: "state" }>
  | Readonly<{
      type: "connect";
      server: string;
      username: string;
      password: string;
      totpCode?: string;
      persist: boolean;
      allowInsecure: boolean;
    }>
  | Readonly<{ type: "signOut" }>
  // The account's login password, which opens the vault key's wrap in the worker and is never sent anywhere.
  | Readonly<{ type: "unlock"; password: string }>
  | Readonly<{ type: "lock" }>
  | Readonly<{ type: "entries"; fresh?: boolean }>
  | Readonly<{ type: "vaultHealth" }>
  | Readonly<{ type: "confirmVaultIntegrity"; token: string }>
  | Readonly<{ type: "matches"; pageUrl?: string }>
  | Readonly<{ type: "fillFromPage"; entryId: number }>
  // A frame's answer to a probe: whether the <iframe> its child frame announced itself from is shown (#141).
  | Readonly<{ type: "frameReport"; nonce: string; shown: boolean }>
  | Readonly<{ type: "fillInTab"; entryId: number; tabId: number }>
  // The user confirmed filling an entry saved for another site into the page on `pageHost` (host and port).
  | Readonly<{ type: "fillAnyway"; entryId: number; tabId: number; pageHost: string }>
  | Readonly<{ type: "reveal"; entryId: number }>
  | Readonly<{ type: "generate" }>
  | Readonly<{ type: "settings" }>
  | Readonly<{ type: "saveSettings"; settings: Settings }>
  | Readonly<{ type: "refreshTheme" }>
  | Readonly<{ type: "hello" }>
  | Readonly<{ type: "connectedQuark" }>
  | Readonly<{ type: "fieldFocused" }>
  | Readonly<{ type: "otpFromPage"; entryId: number }>
  | Readonly<{ type: "otp"; entryId: number }>
  | Readonly<{ type: "generateForPage"; length: number; classes: readonly CharClass[] }>
  | Readonly<{ type: "captured"; username: string; password: string }>
  | Readonly<{ type: "myOffer" }>
  | Readonly<{ type: "pendingOffer"; tabId: number }>
  | Readonly<{ type: "resolveSave"; action: SaveAction; tabId?: number }>
  | Readonly<{ type: "neverSaveList" }>
  | Readonly<{ type: "removeNeverSave"; host: string }>
  | Readonly<{ type: "probeQuark"; url: string }>;

export type Hello = Readonly<{
  settings: Settings;
  matches: readonly SiteMatch[];
  connected: boolean;
  themeColor?: string;
}>;

export type Responses = {
  state: VaultState;
  connect: Result<VaultState>;
  signOut: Result<VaultState>;
  unlock: Result<VaultState>;
  lock: Result<VaultState>;
  entries: Result<readonly EntrySummary[]>;
  vaultHealth: VaultHealth;
  confirmVaultIntegrity: Result<null>;
  matches: Result<readonly SiteMatch[]>;
  fillFromPage: Result<Credentials & Readonly<{ autoSubmit: boolean }>>;
  frameReport: null;
  fillInTab: Result<null>;
  fillAnyway: Result<null>;
  reveal: Result<Credentials>;
  generate: Result<string>;
  settings: Settings;
  saveSettings: Settings;
  refreshTheme: string;
  hello: Hello;
  connectedQuark: boolean;
  fieldFocused: null;
  otpFromPage: Result<OtpCode>;
  otp: Result<OtpCode>;
  generateForPage: Result<string>;
  captured: SaveOffer | null;
  myOffer: SaveOffer | null;
  pendingOffer: SaveOffer | null;
  resolveSave: Result<null>;
  neverSaveList: readonly string[];
  removeNeverSave: readonly string[];
  probeQuark: boolean;
};

// Carries no secret: it goes to every frame in the tab. A frame that looks like the target asks for the
// credentials with fillFromPage, where the worker checks the frame's browser-reported URL before answering.
export type FillCommand = Readonly<{
  type: "fill";
  entryId: number;
  entryUrl: string;
  entryHost: string;
  matchMode?: MatchMode | undefined;
  equivalentDomains?: readonly (readonly string[])[] | undefined;
  // The top frame's URL, verified by the service worker with frame 0. Frames use it only where
  // location.ancestorOrigins is missing (Firefox).
  topUrl?: string;
}>;

export type PageCommand =
  | FillCommand
  | Readonly<{ type: "openPicker" }>
  | Readonly<{ type: "fillGenerated"; password: string }>
  // Posts the nonce to the parent window, whose content script reports on the frame element it came from.
  | Readonly<{ type: "announceFrame"; nonce: string }>
  | Readonly<{ type: "offerCheck" }>
  | Readonly<{ type: "connectionChanged" }>
  | Readonly<{ type: "whereAmI" }>;

export type PageReply = Result<null>;

export const ask = <R extends Request>(request: R): Promise<Responses[R["type"]]> =>
  chrome.runtime.sendMessage<R, Responses[R["type"]]>(request);
