// Migration 0194 splits Provider out of System: every settings row and workflow override starts with
// count_provider equal to its count_system, so nothing an org counts changes until someone edits it.

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrg,
  migrateTo,
  migrationIdx,
  skipMigrationTests,
  withClient,
} from "./utils/migrate-to";

const PROVIDER_TAG = "0194_alert_count_provider";

describe.skipIf(skipMigrationTests)(
  "migration 0194 provider kind backfill",
  () => {
    const database = `kh_provider_${process.pid}_${Date.now()}`;
    const admin = new Client({ connectionString: process.env.DATABASE_URL });
    type Row = {
      id: string;
      count_system: boolean | null;
      count_provider: boolean | null;
    };
    let settings: Row[] = [];
    let overrides: Row[] = [];

    beforeAll(async () => {
      // Connected first, so afterAll can always end it.
      await admin.connect();
      const idx = migrationIdx(PROVIDER_TAG);
      await admin.query(`CREATE DATABASE "${database}"`);
      await migrateTo(database, idx - 1);
      await withClient(database, async (client) => {
        for (const [org, system] of [
          ["org_system_on", true],
          ["org_system_off", false],
        ] as const) {
          await addOrg(client, org);
          await client.query(
            `INSERT INTO "alert_settings" ("organization_id", "count_system") VALUES ($1, $2)`,
            [org, system]
          );
        }
        await client.query(
          `INSERT INTO "users" ("id", "created_at", "updated_at") VALUES ('user_provider', now(), now())`
        );
        for (const [workflow, system] of [
          ["wf_follows", null],
          ["wf_system_on", true],
          ["wf_system_off", false],
        ] as const) {
          await client.query(
            `INSERT INTO "workflows" ("id", "name", "user_id", "organization_id", "nodes", "edges")
               VALUES ($1, $1, 'user_provider', 'org_system_on', '[]', '[]')`,
            [workflow]
          );
          await client.query(
            `INSERT INTO "alert_overrides" ("workflow_id", "organization_id", "count_system") VALUES ($1, 'org_system_on', $2)`,
            [workflow, system]
          );
        }
      });
      await migrateTo(database, idx);
      await withClient(database, async (client) => {
        await addOrg(client, "org_after");
        await client.query(
          `INSERT INTO "alert_settings" ("organization_id") VALUES ('org_after')`
        );
        settings = (
          await client.query<Row>(
            `SELECT "organization_id" AS id, "count_system", "count_provider" FROM "alert_settings"`
          )
        ).rows;
        overrides = (
          await client.query<Row>(
            `SELECT "workflow_id" AS id, "count_system", "count_provider" FROM "alert_overrides"`
          )
        ).rows;
      });
    }, 180_000);

    afterAll(async () => {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.end();
    });

    const find = (rows: Row[], id: string): Row | undefined =>
      rows.find((r) => r.id === id);

    it("starts each org's Provider choice at its System choice", () => {
      expect(find(settings, "org_system_on")?.count_provider).toBe(true);
      expect(find(settings, "org_system_off")?.count_provider).toBe(false);
    });

    it("starts each workflow's own Provider choice at its System choice, and one that follows the org keeps following", () => {
      expect(find(overrides, "wf_follows")?.count_provider).toBeNull();
      expect(find(overrides, "wf_system_on")?.count_provider).toBe(true);
      expect(find(overrides, "wf_system_off")?.count_provider).toBe(false);
    });

    it("counts Provider by default for a row added after the migration", () => {
      expect(find(settings, "org_after")).toMatchObject({
        count_system: true,
        count_provider: true,
      });
    });
  }
);
