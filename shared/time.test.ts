import { describe, test, expect } from "bun:test";
import { formatDuration, SECOND, MINUTE } from "./time.ts";

describe("formatDuration", () => {
  test("renders sub-second durations as ms", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(999)).toBe("999ms");
  });

  test("renders sub-minute durations as seconds", () => {
    expect(formatDuration(SECOND)).toBe("1s");
    expect(formatDuration(45 * SECOND)).toBe("45s");
  });

  test("renders multi-minute durations as Xm Ys", () => {
    expect(formatDuration(MINUTE)).toBe("1m 0s");
    expect(formatDuration(2 * MINUTE + 30 * SECOND)).toBe("2m 30s");
  });
});
