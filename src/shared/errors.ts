import { hostOf } from "./host";
import { t } from "./i18n";
import type { ApiError, VaultState } from "./types";

export const extensionTooOld = (): string => t("errorExtensionTooOld");

export const quarkTooOld = (): string => t("errorQuarkTooOld");

export const legacyAgain = (server: string): string => t("errorLegacyAgain", hostOf(server));

export const legacyUpgradeNeeded = (server: string): string => t("errorLegacyUpgrade", hostOf(server));

export const legacyInsecure = (server: string): string => t("errorLegacyInsecure", hostOf(server));

export const errorText = (error: ApiError): string => {
  switch (error.kind) {
    case "signedOut":
      return t("errorSignedOut");
    case "badCredentials":
      return t("errorBadCredentials");
    case "totpRequired":
      return t("popupTotpCodeHint");
    case "invalidTotpCode":
      return t("errorInvalidTotpCode");
    case "accountRefused":
      return error.status === "pending" ? t("errorAccountPending") : t("errorAccountDisabled");
    case "locked":
      return t("errorLocked");
    case "wrongPassword":
      return t("errorWrongPassword");
    case "notInitialized":
      return t("errorNotInitialized");
    case "rateLimited":
      return t("errorRateLimited");
    case "notFound":
      return t("errorNotFound");
    case "network":
      return t("errorNetwork");
    case "server":
      return t("errorServer");
    case "refused":
      return error.reason;
  }
};

export const stateText = (state: VaultState): string => {
  switch (state.kind) {
    case "disconnected":
      return t("stateDisconnected");
    case "signedOut":
      return t("stateSignedOut");
    case "notInitialized":
      return errorText({ kind: "notInitialized" });
    case "locked":
      return errorText({ kind: "locked" });
    case "unlocked":
      return t("stateUnlocked");
    case "unreachable":
      return errorText({ kind: "network", message: state.message });
  }
};
