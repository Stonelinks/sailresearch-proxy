import { Prisma } from "../generated/prisma/client.ts";
import type { PrismaClient } from "../generated/prisma/client.ts";

export interface UsageRow {
  caller: string | null;
  model: string;
  requests: number;
  failed: number;
  unmetered: number;
  input: number;
  cached: number;
  output: number;
}

export async function usageTotals(
  db: PrismaClient,
  days: number,
): Promise<UsageRow[]> {
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error("days must be an integer between 1 and 365");
  }
  const start = new Date(Date.now() - days * 86_400_000);
  return db.$queryRaw<UsageRow[]>(Prisma.sql`
    SELECT caller, COALESCE(model, route) AS model,
           COUNT(*) AS requests,
           SUM(status >= 400) AS failed,
           SUM(status < 400 AND outputTokens IS NULL) AS unmetered,
           COALESCE(SUM(inputTokens), 0) AS input,
           COALESCE(SUM(cachedInputTokens), 0) AS cached,
           COALESCE(SUM(outputTokens), 0) AS output
    FROM "UsageEvent"
    WHERE createdAt >= ${start}
    GROUP BY caller, COALESCE(model, route)
    ORDER BY SUM(COALESCE(inputTokens, 0)) + SUM(COALESCE(outputTokens, 0)) DESC,
             requests DESC
  `);
}
