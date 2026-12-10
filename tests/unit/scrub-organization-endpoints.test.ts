import { describe, expect, it } from "vitest";
import {
  markOrganizationHost,
  ORGANIZATION_URL_PLACEHOLDER,
} from "@/lib/rpc/engine/organization-hosts";
import {
  redactAllUrls,
  redactSecretUrls,
  scrubErrorText,
  scrubRpcUrls,
} from "@/lib/rpc/scrub-rpc-urls";

const ORG_URL = "https://k3y9secret.rpc.example.net/eth/AbCd1234XyZ";
const PUBLIC_URL = "https://public-node.example.org/rpc";

describe("shared scrubbers and organization endpoints", () => {
  markOrganizationHost("k3y9secret.rpc.example.net");

  const text = `server response 401 (requestUrl: "${ORG_URL}") then ${PUBLIC_URL}`;

  it("replaces a saved organization URL whole, path included", () => {
    for (const scrub of [scrubRpcUrls, redactSecretUrls, redactAllUrls]) {
      const out = scrub(text);
      expect(out).not.toContain("k3y9secret");
      expect(out).not.toContain("AbCd1234XyZ");
    }
    expect(scrubRpcUrls(text)).toContain(ORGANIZATION_URL_PLACEHOLDER);
    expect(scrubErrorText(new Error(text))).not.toContain("AbCd1234XyZ");
  });

  it("leaves other URLs to the usual rules", () => {
    expect(scrubRpcUrls(text)).toContain("public-node.example.org");
  });

  it("removes a bare organization host too", () => {
    expect(
      scrubRpcUrls("connect to k3y9secret.rpc.example.net failed")
    ).not.toContain("k3y9secret");
  });
});
