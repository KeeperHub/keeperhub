import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { githubConnections } from "@/lib/db/schema";
import {
  exchangeUserCode,
  getGitHubAppConfig,
  getInstallation,
  userCanAccessInstallation,
  userControlsAccount,
} from "@/lib/github/app";
import {
  connectionForOrg,
  releaseManagedWorkflows,
} from "@/lib/github/connection";
import { decodeInstallState } from "@/lib/github/signatures";
import { isSyncRunning } from "@/lib/github/sync";
import { ErrorCategory, logSystemError, logUserError } from "@/lib/logging";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { isOrgAdmin } from "@/lib/security/org-role";

const ENDPOINT = "/api/github/setup";

function back(
  request: Request,
  organizationId: string | null,
  result: string
): NextResponse {
  const path = organizationId
    ? `/settings/${organizationId}/github`
    : "/settings";
  const url = new URL(path, request.url);
  url.searchParams.set("github", result);
  return NextResponse.redirect(url);
}

/**
 * GitHub returns here after the install. The installation id in the query can be
 * forged, so it is only linked when the signed state names this signed-in admin and
 * the GitHub user who authorized the app owns, or administers, the installation's account.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const state = decodeInstallState(params.get("state") ?? "");
  const organizationId = state?.organizationId ?? null;
  const config = getGitHubAppConfig();
  const installationId = Number(params.get("installation_id"));
  const code = params.get("code");
  if (
    !(
      config &&
      state &&
      code &&
      Number.isSafeInteger(installationId) &&
      installationId > 0
    )
  ) {
    logUserError(
      ErrorCategory.VALIDATION,
      "[GitHub] Setup callback rejected",
      undefined,
      {
        endpoint: ENDPOINT,
      }
    );
    return back(request, organizationId, "invalid");
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (
    session?.user.id !== state.userId ||
    !(await isOrgAdmin(state.userId, state.organizationId))
  ) {
    return back(request, organizationId, "forbidden");
  }

  try {
    const userToken = await exchangeUserCode(config, code);
    if (!(await userCanAccessInstallation(userToken, installationId))) {
      logUserError(
        ErrorCategory.AUTH,
        "[GitHub] Installation not accessible to the user",
        undefined,
        {
          endpoint: ENDPOINT,
        }
      );
      return back(request, organizationId, "forbidden");
    }
    const installation = await getInstallation(config, installationId);
    if (!(await userControlsAccount(userToken, installation.account))) {
      logUserError(
        ErrorCategory.AUTH,
        "[GitHub] User does not own or administer the installation account",
        undefined,
        {
          endpoint: ENDPOINT,
        }
      );
      return back(request, organizationId, "forbidden");
    }
    const existing = await connectionForOrg(state.organizationId);
    if (existing && isSyncRunning(existing)) {
      return back(request, organizationId, "busy");
    }
    if (existing) {
      if (existing.installationId !== installationId) {
        await releaseManagedWorkflows(existing.id);
      }
      await db
        .update(githubConnections)
        .set({
          installationId,
          accountLogin: installation.account.login,
          connectedByUserId: state.userId,
          ...(existing.installationId === installationId
            ? {}
            : {
                repositoryId: null,
                repositoryFullName: null,
                branch: null,
                lastSyncSha: null,
              }),
          updatedAt: new Date(),
        })
        .where(eq(githubConnections.id, existing.id));
    } else {
      await db.insert(githubConnections).values({
        organizationId: state.organizationId,
        installationId,
        accountLogin: installation.account.login,
        connectedByUserId: state.userId,
      });
    }
    await recordAuditEvent({
      actor: {
        userId: state.userId,
        organizationId: state.organizationId,
        authMethod: "session",
      },
      action: "github.connected",
      resourceType: "github_connection",
      resourceId: String(installationId),
      before: null,
      after: { account: installation.account.login },
      metadata: buildAuditMetadata(request),
    });
    return back(request, organizationId, "connected");
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[GitHub] Setup failed",
      error,
      {
        endpoint: ENDPOINT,
      }
    );
    return back(request, organizationId, "error");
  }
}
