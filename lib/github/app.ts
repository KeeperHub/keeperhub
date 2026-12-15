import { createPrivateKey, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { safeFetch } from "@/lib/safe-fetch";

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const USER_AGENT = "KeeperHub-GitHub-App";

export type GitHubAppConfig = {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  privateKey: KeyObject;
};

let cachedConfig: GitHubAppConfig | null | undefined;

/** The app's settings, or null when the GitHub integration is not configured. */
export function getGitHubAppConfig(): GitHubAppConfig | null {
  if (cachedConfig !== undefined) {
    return cachedConfig;
  }
  const {
    GITHUB_APP_ID: appId,
    GITHUB_APP_SLUG: slug,
    GITHUB_APP_CLIENT_ID: clientId,
    GITHUB_APP_CLIENT_SECRET: clientSecret,
    GITHUB_APP_WEBHOOK_SECRET: webhookSecret,
    GITHUB_APP_PRIVATE_KEY: rawKey,
  } = process.env;
  if (!(appId && slug && clientId && clientSecret && webhookSecret && rawKey)) {
    cachedConfig = null;
    return null;
  }
  try {
    cachedConfig = {
      appId,
      slug,
      clientId,
      clientSecret,
      webhookSecret,
      // Secret stores often keep the PEM on one line with literal \n.
      privateKey: createPrivateKey(rawKey.replaceAll("\\n", "\n")),
    };
  } catch (error) {
    logSystemError(
      ErrorCategory.CONFIGURATION,
      "[GitHub] GITHUB_APP_PRIVATE_KEY is not a valid private key",
      error
    );
    cachedConfig = null;
  }
  return cachedConfig;
}

export class GitHubApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

type RequestOptions = {
  method?: string;
  body?: unknown;
  accept?: string;
};

async function call<T>(
  token: string,
  scheme: "Bearer" | "token",
  path: string,
  options: RequestOptions = {}
): Promise<T> {
  const response = await safeFetch(`${API}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Accept: options.accept ?? "application/vnd.github+json",
      Authorization: `${scheme} ${token}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    plugin: "github",
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new GitHubApiError(
      response.status,
      `GitHub ${options.method ?? "GET"} ${path.split("?")[0]} answered ${response.status}: ${text.slice(0, 300)}`
    );
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

async function appJwt(config: GitHubAppConfig): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // GitHub allows a little clock skew; issue a minute early, expire in nine.
  return await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(config.appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 9 * 60)
    .sign(config.privateKey);
}

/** A short-lived token that acts as the app inside one installation. */
export async function installationToken(
  config: GitHubAppConfig,
  installationId: number
): Promise<string> {
  const jwt = await appJwt(config);
  const result = await call<{ token: string }>(
    jwt,
    "Bearer",
    `/app/installations/${installationId}/access_tokens`,
    { method: "POST" }
  );
  return result.token;
}

export async function getInstallation(
  config: GitHubAppConfig,
  installationId: number
): Promise<{ id: number; account: { login: string; type: string } }> {
  const jwt = await appJwt(config);
  return await call(jwt, "Bearer", `/app/installations/${installationId}`);
}

/** Exchanges the code GitHub sends back after the user authorized the app. */
export async function exchangeUserCode(
  config: GitHubAppConfig,
  code: string
): Promise<string> {
  const response = await safeFetch(
    "https://github.com/login/oauth/access_token",
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      plugin: "github",
    }
  );
  const result = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
  };
  if (!(response.ok && result.access_token)) {
    throw new GitHubApiError(
      response.status,
      `GitHub did not accept the authorization code: ${result.error ?? response.status}`
    );
  }
  return result.access_token;
}

/** True when the GitHub user behind the token can access the installation. */
export async function userCanAccessInstallation(
  userToken: string,
  installationId: number
): Promise<boolean> {
  const perPage = 100;
  for (let page = 1; page <= 10; page++) {
    const result = await call<{
      installations: { id: number }[];
    }>(
      userToken,
      "token",
      `/user/installations?per_page=${perPage}&page=${page}`
    );
    if (result.installations.some((item) => item.id === installationId)) {
      return true;
    }
    if (result.installations.length < perPage) {
      return false;
    }
  }
  return false;
}

/**
 * True when the GitHub user owns the installation's account, or is an admin of
 * that GitHub organization. Seeing an installation is not enough to link it.
 */
export async function userControlsAccount(
  userToken: string,
  account: { login: string; type: string }
): Promise<boolean> {
  if (account.type === "User") {
    const user = await call<{ login: string }>(userToken, "token", "/user");
    return user.login.toLowerCase() === account.login.toLowerCase();
  }
  try {
    const membership = await call<{ role: string; state: string }>(
      userToken,
      "token",
      `/user/memberships/orgs/${encodeURIComponent(account.login)}`
    );
    return membership.state === "active" && membership.role === "admin";
  } catch (error) {
    if (
      error instanceof GitHubApiError &&
      (error.status === 403 || error.status === 404)
    ) {
      return false;
    }
    throw error;
  }
}

export type Repository = {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
};

export async function listInstallationRepositories(
  token: string
): Promise<Repository[]> {
  const repositories: Repository[] = [];
  const perPage = 100;
  for (let page = 1; page <= 10; page++) {
    const result = await call<{ repositories: Repository[] }>(
      token,
      "token",
      `/installation/repositories?per_page=${perPage}&page=${page}`
    );
    repositories.push(...result.repositories);
    if (result.repositories.length < perPage) {
      break;
    }
  }
  return repositories;
}

function repoPath(fullName: string): string {
  const [owner, name] = fullName.split("/");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export async function getRepository(
  token: string,
  repositoryId: number
): Promise<Repository> {
  return await call<Repository>(
    token,
    "token",
    `/repositories/${repositoryId}`
  );
}

export async function getBranchHead(
  token: string,
  fullName: string,
  branch: string
): Promise<string> {
  const result = await call<{ commit: { sha: string } }>(
    token,
    "token",
    `${repoPath(fullName)}/branches/${encodeURIComponent(branch)}`
  );
  return result.commit.sha;
}

export type TreeEntry = {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
};

export async function getTree(
  token: string,
  fullName: string,
  sha: string
): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const result = await call<{ tree: TreeEntry[]; truncated: boolean }>(
    token,
    "token",
    `${repoPath(fullName)}/git/trees/${encodeURIComponent(sha)}?recursive=1`
  );
  return { entries: result.tree, truncated: result.truncated };
}

export async function getBlobText(
  token: string,
  fullName: string,
  sha: string
): Promise<string> {
  const result = await call<{ content: string; encoding: string }>(
    token,
    "token",
    `${repoPath(fullName)}/git/blobs/${encodeURIComponent(sha)}`
  );
  return result.encoding === "base64"
    ? Buffer.from(result.content, "base64").toString("utf8")
    : result.content;
}

export type CheckConclusion = "success" | "failure" | "neutral";

type CheckOutput = { title: string; summary: string };

// GitHub rejects a check summary over 65535 characters.
const MAX_SUMMARY = 65_000;

function trimOutput(output: CheckOutput): CheckOutput {
  return output.summary.length > MAX_SUMMARY
    ? {
        title: output.title,
        summary: `${output.summary.slice(0, MAX_SUMMARY)}\n\n(truncated)`,
      }
    : output;
}

export async function createCheckRun(
  token: string,
  fullName: string,
  headSha: string,
  name: string
): Promise<number> {
  const result = await call<{ id: number }>(
    token,
    "token",
    `${repoPath(fullName)}/check-runs`,
    {
      method: "POST",
      body: { name, head_sha: headSha, status: "in_progress" },
    }
  );
  return result.id;
}

export async function completeCheckRun(
  token: string,
  fullName: string,
  checkRunId: number,
  conclusion: CheckConclusion,
  output: CheckOutput
): Promise<void> {
  await call(token, "token", `${repoPath(fullName)}/check-runs/${checkRunId}`, {
    method: "PATCH",
    body: {
      status: "completed",
      conclusion,
      output: trimOutput(output),
    },
  });
}

/** Where an org admin installs the app; GitHub returns to the setup URL with this state. */
export function installUrl(config: GitHubAppConfig, state: string): string {
  return `https://github.com/apps/${encodeURIComponent(config.slug)}/installations/new?state=${encodeURIComponent(state)}`;
}
