import "server-only";

import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { loginIdentifier } from "@/lib/auth/login-identifier";
import {
  openRequest,
  type RequestView,
  requestByToken,
} from "./transfer-request";

const CLOSED_MESSAGE =
  "This link no longer works. You may have accepted it already, the Owner may have sent a newer link or cancelled the request, it may have expired, or someone's role changed.";

export const closed = (): NextResponse =>
  NextResponse.json(
    { error: CLOSED_MESSAGE, code: "request_closed" },
    { status: 404 }
  );

type Opened =
  | {
      ok: true;
      session: NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
      request: RequestView;
    }
  | { ok: false; response: NextResponse };

/**
 * The open request a link points at, for the signed-in admin it was sent to.
 * Anyone else, or a request that can no longer go through, is refused.
 */
export async function openLink(
  request: Request,
  token: string
): Promise<Opened> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Sign in to open this request.", code: "session_required" },
        { status: 401 }
      ),
    };
  }
  const found = await requestByToken(token);
  // Also drops a request whose people changed since it was sent.
  const open = found && (await openRequest(found.organizationId));
  if (!(found && open && open.id === found.id)) {
    return { ok: false, response: closed() };
  }
  if (found.toUserId !== session.user.id) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "This request is for another account.",
          code: "not_recipient",
          signedInAs: loginIdentifier(session.user.email).shown,
        },
        { status: 403 }
      ),
    };
  }
  return { ok: true, session, request: found };
}
