import { NextResponse } from "next/server";
import { WALLET_ERROR } from "./constants";

/** The 404 every wallet route gives for a walletId the org does not hold. */
export function walletNotFoundResponse(): NextResponse {
  return NextResponse.json(
    { error: "Wallet not found.", code: WALLET_ERROR.WALLET_NOT_FOUND },
    { status: 404 }
  );
}
