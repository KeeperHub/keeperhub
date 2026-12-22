import { describe, expect, it } from "vitest";
import {
  isAuthenticatorOnlyAction,
  resolveRequiredFactors,
  STEP_UP_ACTIONS,
} from "@/lib/mfa/step-up-policy";

const enrolledAll = { wallet: true, totp: true, email: true };
const enrolledNoTotp = { wallet: true, totp: false, email: true };
const enrolledSignatureOnly = { wallet: true, totp: false, email: false };

describe("resolveRequiredFactors", () => {
  it("forces dual-factor for non-wallet accounts", () => {
    expect(
      resolveRequiredFactors({ isWalletUser: false, enrolled: enrolledAll })
    ).toEqual(["totp", "email"]);
  });

  it("requires every enrolled extra factor for a wallet user", () => {
    expect(
      resolveRequiredFactors({ isWalletUser: true, enrolled: enrolledAll })
    ).toEqual(["wallet", "totp", "email"]);
  });

  it("requires only the factors the wallet user has enrolled", () => {
    expect(
      resolveRequiredFactors({ isWalletUser: true, enrolled: enrolledNoTotp })
    ).toEqual(["wallet", "email"]);
  });

  it("never blocks a wallet user with no extra factors (signature only)", () => {
    expect(
      resolveRequiredFactors({
        isWalletUser: true,
        enrolled: enrolledSignatureOnly,
      })
    ).toEqual(["wallet"]);
  });

  it("asks only the authenticator for wallet creation and workflow wallet changes", () => {
    for (const action of [
      STEP_UP_ACTIONS.walletCreate,
      STEP_UP_ACTIONS.workflowWalletSet,
    ]) {
      expect(isAuthenticatorOnlyAction(action)).toBe(true);
      expect(
        resolveRequiredFactors({
          isWalletUser: false,
          enrolled: enrolledAll,
          action,
        })
      ).toEqual(["totp"]);
      // Required on wallet accounts even when not enrolled.
      expect(
        resolveRequiredFactors({
          isWalletUser: true,
          enrolled: enrolledSignatureOnly,
          action,
        })
      ).toEqual(["wallet", "totp"]);
    }
  });

  it("keeps every other action on its usual factors", () => {
    expect(isAuthenticatorOnlyAction(STEP_UP_ACTIONS.walletWithdraw)).toBe(
      false
    );
    expect(
      resolveRequiredFactors({
        isWalletUser: false,
        enrolled: enrolledAll,
        action: STEP_UP_ACTIONS.walletWithdraw,
      })
    ).toEqual(["totp", "email"]);
  });
});
