import { describe, expect, it } from "vitest";

import {
  getSecretConfigKeys,
  mergeSecretConfig,
  stripSecretConfig,
} from "@/lib/integrations/secret-fields";

describe("getSecretConfigKeys", () => {
  it("derives secret keys from a plugin's password fields", () => {
    expect(getSecretConfigKeys("discord")).toEqual(new Set(["webhookUrl"]));
    expect(getSecretConfigKeys("telegram")).toEqual(new Set(["botToken"]));
    expect(getSecretConfigKeys("sendgrid")).toEqual(new Set(["apiKey"]));
  });

  it("includes url fields flagged secret", () => {
    expect(getSecretConfigKeys("evm-chain")).toEqual(
      new Set(["EVM_CHAIN_RPC_URL"])
    );
  });

  it("declares secret keys for system integrations with no plugin", () => {
    expect(getSecretConfigKeys("database")).toEqual(
      new Set(["password", "url"])
    );
  });

  it("returns null for an unrecognised type", () => {
    expect(getSecretConfigKeys("not-a-real-integration")).toBeNull();
  });
});

describe("stripSecretConfig", () => {
  it("strips password and url from database integrations", () => {
    const config = {
      host: "db.example.com",
      port: "5432",
      username: "postgres",
      password: "secret123",
      database: "mydb",
      url: "postgresql://postgres:secret123@db.example.com:5432/mydb",
    };

    const result = stripSecretConfig(config, "database");

    expect(result).toEqual({
      host: "db.example.com",
      port: "5432",
      username: "postgres",
      database: "mydb",
    });
  });

  it("strips the credential of every plugin declaring a password field", () => {
    expect(
      stripSecretConfig({ webhookUrl: "https://discord.com/hook" }, "discord")
    ).toEqual({});
    expect(stripSecretConfig({ botToken: "123:abc" }, "telegram")).toEqual({});
    expect(
      stripSecretConfig(
        { apiKey: "sk-1", apiUrl: "https://blockscout.example" },
        "blockscout"
      )
    ).toEqual({ apiUrl: "https://blockscout.example" });
  });

  it("strips everything for an unrecognised type", () => {
    expect(
      stripSecretConfig({ apiKey: "sk-1" }, "not-a-real-integration")
    ).toEqual({});
  });

  it("handles empty config", () => {
    expect(stripSecretConfig({}, "database")).toEqual({});
  });
});

describe("stripSecretConfig for flagged url fields", () => {
  it("keeps the evm-chain RPC field typed url so the SSRF pre-flight applies", async () => {
    const { getIntegration } = await import("@/plugins/registry");
    const field = getIntegration("evm-chain")?.formFields.find(
      (f) => f.configKey === "EVM_CHAIN_RPC_URL"
    );
    expect(field?.type).toBe("url");
    expect(field?.secret).toBe(true);
  });

  it("removes the evm-chain RPC URL and keeps the display name", () => {
    const stripped = stripSecretConfig(
      {
        EVM_CHAIN_RPC_URL: "https://rpc.example.com/v2/key",
        EVM_CHAIN_NAME: "Example",
      },
      "evm-chain"
    );
    expect(stripped).toEqual({ EVM_CHAIN_NAME: "Example" });
  });
});

describe("mergeSecretConfig", () => {
  it("preserves an existing secret when the incoming value is empty", () => {
    const result = mergeSecretConfig(
      { webhookUrl: "https://discord.com/api/webhooks/stored" },
      { webhookUrl: "" },
      "discord"
    );

    expect(result.webhookUrl).toBe("https://discord.com/api/webhooks/stored");
  });

  it("keeps a stored secret url field when it arrives blank", () => {
    const result = mergeSecretConfig(
      { EVM_CHAIN_RPC_URL: "https://rpc.example/v2/stored-key" },
      { EVM_CHAIN_RPC_URL: "" },
      "evm-chain"
    );

    expect(result.EVM_CHAIN_RPC_URL).toBe("https://rpc.example/v2/stored-key");
  });

  it("replaces a secret url field when a new value is supplied", () => {
    const result = mergeSecretConfig(
      { EVM_CHAIN_RPC_URL: "https://rpc.example/v2/stored-key" },
      { EVM_CHAIN_RPC_URL: "https://other.example/v2/new-key" },
      "evm-chain"
    );

    expect(result.EVM_CHAIN_RPC_URL).toBe("https://other.example/v2/new-key");
  });

  it("preserves an existing secret when the key is absent", () => {
    const result = mergeSecretConfig(
      { apiKey: "sk-stored", apiUrl: "https://old.example" },
      { apiKey: "", note: "x" },
      "blockscout"
    );

    expect(result.apiKey).toBe("sk-stored");
    expect(result.apiUrl).toBe("https://old.example");
  });

  it("drops a kept secret when the destination url changes", () => {
    const result = mergeSecretConfig(
      { apiKey: "sk-stored", apiUrl: "https://old.example" },
      { apiUrl: "https://new.example" },
      "blockscout"
    );

    expect(result.apiKey).toBeUndefined();
    expect(result.apiUrl).toBe("https://new.example");
  });

  it("drops a blank secret when the destination url changes", () => {
    const result = mergeSecretConfig(
      { apiKey: "sk-stored", apiUrl: "https://old.example" },
      { apiKey: "", apiUrl: "https://new.example" },
      "blockscout"
    );

    expect(result.apiKey).toBeUndefined();
  });

  it("uses a newly supplied secret when the destination changes", () => {
    const result = mergeSecretConfig(
      { apiKey: "sk-stored", apiUrl: "https://old.example" },
      { apiKey: "sk-new", apiUrl: "https://new.example" },
      "blockscout"
    );

    expect(result.apiKey).toBe("sk-new");
  });

  it("keeps the secret when the destination differs only by case, spacing or trailing slash", () => {
    const result = mergeSecretConfig(
      { apiKey: "sk-stored", apiUrl: "https://Old.example" },
      { apiUrl: " https://old.example/ " },
      "blockscout"
    );

    expect(result.apiKey).toBe("sk-stored");
  });

  it("drops the database password when the host changes", () => {
    const result = mergeSecretConfig(
      { host: "db.example", port: "5432", password: "pass", url: "u" },
      { host: "other.example" },
      "database"
    );

    expect(result.password).toBeUndefined();
    expect(result.url).toBeUndefined();
  });

  it("keeps the database password when the host is resent unchanged", () => {
    const result = mergeSecretConfig(
      { host: "db.example", port: "5432", password: "pass" },
      { host: "DB.example", port: "5432" },
      "database"
    );

    expect(result.password).toBe("pass");
  });

  it("overwrites a secret when the incoming value is non-empty", () => {
    const result = mergeSecretConfig(
      { botToken: "old-token" },
      { botToken: "new-token" },
      "telegram"
    );

    expect(result.botToken).toBe("new-token");
  });

  it("overwrites non-secret fields unconditionally", () => {
    const result = mergeSecretConfig(
      { host: "old-host.com", port: "5432", password: "pass" },
      { host: "", port: "5433", password: "new-pass" },
      "database"
    );

    expect(result.host).toBe("");
    expect(result.port).toBe("5433");
    expect(result.password).toBe("new-pass");
  });

  it("keeps every existing value for an unrecognised type", () => {
    const result = mergeSecretConfig(
      { apiKey: "sk-stored" },
      { apiKey: "" },
      "not-a-real-integration"
    );

    expect(result.apiKey).toBe("sk-stored");
  });

  it("does not mutate the existing config", () => {
    const existing = { host: "old", password: "pass" };
    const copy = { ...existing };

    mergeSecretConfig(existing, { host: "new" }, "database");

    expect(existing).toEqual(copy);
  });
});

describe("no plugin leaks a credential through a response", () => {
  it("strips every password field declared by every plugin", async () => {
    const { getAllIntegrations } = await import("@/plugins/registry");

    for (const plugin of getAllIntegrations()) {
      const secretFields = plugin.formFields.filter(
        (field) => field.type === "password" || field.secret
      );
      if (secretFields.length === 0) {
        continue;
      }

      const config = Object.fromEntries(
        secretFields.map((field) => [field.configKey, "leaked-credential"])
      );
      const stripped = stripSecretConfig(config, plugin.type);

      expect(Object.values(stripped)).not.toContain("leaked-credential");
    }
  });
});
