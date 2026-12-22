// Migration 0186 makes System counting opt-in for organizations that exist when it runs: their settings
// rows, and a new row for each organization without one, start with it off; later rows default to on.

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrg,
  migrateTo,
  migrationIdx,
  skipMigrationTests,
  withClient,
} from "./utils/migrate-to";

const KINDS_TAG = "0186_alert_failure_kinds";

describe.skipIf(skipMigrationTests)(
  "migration 0186 failure kinds backfill",
  () => {
    const database = `kh_kinds_${process.pid}_${Date.now()}`;
    const admin = new Client({ connectionString: process.env.DATABASE_URL });
    type Row = {
      organization_id: string;
      count_system: boolean;
      count_external: boolean;
      counting_since: Date | null;
    };
    let rows: Row[] = [];

    beforeAll(async () => {
      // Connected first, so afterAll can always end it.
      await admin.connect();
      const kindsIdx = migrationIdx(KINDS_TAG);
      await admin.query(`CREATE DATABASE "${database}"`);
      await migrateTo(database, kindsIdx - 1);
      await withClient(database, async (client) => {
        await addOrg(client, "org_with_row");
        await client.query(
          `INSERT INTO "alert_settings" ("organization_id", "counting_since") VALUES ('org_with_row', now())`
        );
        await addOrg(client, "org_without_row");
      });
      await migrateTo(database, kindsIdx);
      await withClient(database, async (client) => {
        await addOrg(client, "org_after");
        await client.query(
          `INSERT INTO "alert_settings" ("organization_id") VALUES ('org_after')`
        );
        rows = (
          await client.query<Row>(
            `SELECT "organization_id", "count_system", "count_external", "counting_since"
             FROM "alert_settings" ORDER BY "organization_id"`
          )
        ).rows;
      });
    }, 180_000);

    afterAll(async () => {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.end();
    });

    const rowOf = (id: string): Row | undefined =>
      rows.find((r) => r.organization_id === id);

    it("turns System off on an existing settings row, and leaves the rest as it was", () => {
      expect(rowOf("org_with_row")).toMatchObject({
        count_system: false,
        count_external: true,
      });
      expect(rowOf("org_with_row")?.counting_since).not.toBeNull();
    });

    it("gives an existing org without a row one with System off and no counting start", () => {
      expect(rowOf("org_without_row")).toMatchObject({
        count_system: false,
        count_external: true,
        counting_since: null,
      });
    });

    it("keeps System on by default for a row added after the migration", () => {
      expect(rowOf("org_after")).toMatchObject({
        count_system: true,
        count_external: true,
      });
    });
  }
);
