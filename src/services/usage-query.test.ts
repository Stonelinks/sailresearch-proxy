import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "../generated/prisma/client.ts";
import { usageTotals } from "./usage-query.ts";

const dir = mkdtempSync(join(process.cwd(), ".tmp-usage-query-"));
const file = join(dir, "test.db");
let db: PrismaClient;

beforeAll(async () => {
  const sqlite = new Database(file);
  const migrations = join(import.meta.dir, "../../prisma/migrations");
  for (const name of readdirSync(migrations).sort()) {
    const sql = Bun.file(join(migrations, name, "migration.sql"));
    if (await sql.exists()) sqlite.exec(await sql.text());
  }
  sqlite.close();
  db = new PrismaClient({
    adapter: new PrismaLibSql(
      { url: `file:${file}` },
      { timestampFormat: "unixepoch-ms" },
    ),
  });
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

test("aggregates in the database and includes large token totals", async () => {
  await db.usageEvent.createMany({
    data: [
      {
        caller: "a",
        route: "/responses",
        model: "m",
        window: "asap",
        status: 200,
        durationMs: 1,
        inputTokens: 4_000_000_000,
        outputTokens: 8,
      },
      {
        caller: "a",
        route: "/responses",
        model: "m",
        window: "asap",
        status: 500,
        durationMs: 1,
      },
      {
        caller: "a",
        route: "/responses",
        model: "m",
        window: "asap",
        status: 200,
        durationMs: 1,
      },
    ],
  });
  expect(await usageTotals(db, 7)).toEqual([
    {
      caller: "a",
      model: "m",
      requests: 3,
      failed: 1,
      unmetered: 1,
      input: 4_000_000_000,
      cached: 0,
      output: 8,
    },
  ]);
});

test.each([0, 366, 1.5])("rejects invalid days=%s", async (days) => {
  expect(usageTotals(db, days)).rejects.toThrow("between 1 and 365");
});
