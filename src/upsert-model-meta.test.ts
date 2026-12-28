/** upsertModelMeta against a real SQLite file built from the migrations. */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "./generated/prisma/client.ts";
import { upsertModelMeta } from "./research-models.ts";
import type { ModelPriceInput, ModelResearchResult } from "./types.ts";

const dir = mkdtempSync(join(tmpdir(), "upsert-model-meta-"));
const file = join(dir, "test.db");
let db: PrismaClient;

beforeAll(async () => {
  const migrations = join(import.meta.dir, "../prisma/migrations");
  const sqlite = new Database(file);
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

const research: ModelResearchResult = {
  contextSize: 1000,
  samplingPresets: [],
  prices: [],
  description: null,
  source: null,
  supportsImage: false,
  reasoning: false,
  thinkingLevelMap: null,
};
const price = (inputPerMTok: number): ModelPriceInput => ({
  completionWindow: "asap",
  inputPerMTok,
  cachedInputPerMTok: null,
  outputPerMTok: 2,
});
const stored = async (modelId: string) => {
  const row = await db.modelMeta.findUniqueOrThrow({
    where: { modelId },
    include: { prices: true },
  });
  return {
    contextSize: row.contextSize,
    supportsImage: row.supportsImage,
    reasoning: row.reasoning,
    prices: row.prices.map((p) => p.inputPerMTok),
  };
};

test("facts missing from the docs keep their stored values", async () => {
  await upsertModelMeta(
    "a/b",
    research,
    { prices: [price(1)], supportsImage: true, reasoning: true },
    db,
  );
  await upsertModelMeta("a/b", { ...research, contextSize: 2000 }, {}, db);
  expect(await stored("a/b")).toEqual({
    contextSize: 2000,
    supportsImage: true,
    reasoning: true,
    prices: [1],
  });
});

test("facts in the docs replace the stored values", async () => {
  await upsertModelMeta(
    "a/b",
    research,
    { prices: [price(3)], supportsImage: false, reasoning: false },
    db,
  );
  expect(await stored("a/b")).toEqual({
    contextSize: 1000,
    supportsImage: false,
    reasoning: false,
    prices: [3],
  });
});

test("a new model takes reasoning from research when the docs lack it", async () => {
  await upsertModelMeta("c/d", { ...research, reasoning: true }, {}, db);
  expect(await stored("c/d")).toEqual({
    contextSize: 1000,
    supportsImage: false,
    reasoning: true,
    prices: [],
  });
});
