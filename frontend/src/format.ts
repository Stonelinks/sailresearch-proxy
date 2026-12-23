/**
 * Small display helpers shared across pages, kept here so label
 * conventions stay consistent.
 */

/**
 * Drop everything before the last slash on an owned_by value, which can be
 * null/undefined: "org-a/team" → "team", "—" when empty.
 */
export function shortOwner(owned_by: string | null | undefined): string {
  if (!owned_by) return "—";
  const slash = owned_by.lastIndexOf("/");
  return slash >= 0 ? owned_by.slice(slash + 1) : owned_by;
}

/** Render a context-window size as 1.2M / 64K / raw integer, "—" for null. */
export function formatContextSize(size: number | null): string {
  if (size === null) return "—";
  if (size >= 1_000_000) return `${(size / 1_000_000).toFixed(1)}M`;
  if (size >= 1_000) return `${(size / 1_000).toFixed(0)}K`;
  return String(size);
}

/** USD per 1M tokens at ≤2 significant decimals, e.g. 0.005 → "$0.005". */
export function formatUsdPerMTok(price: number): string {
  if (price === 0) return "$0";
  // Show enough precision for fractions of a cent without trailing zeros.
  const fixed =
    price >= 1
      ? price.toFixed(2)
      : price >= 0.01
        ? price.toFixed(3)
        : price.toFixed(4);
  // Strip trailing zeros after the decimal point.
  const trimmed = fixed.replace(/\.?0+$/, "");
  return `$${trimmed}`;
}

interface PriceLike {
  inputPerMTok: number;
}

/** Cheapest input rate across a model's prices as "$X"; null/empty → "—". */
export function formatCheapestInput(
  prices: ReadonlyArray<PriceLike> | null | undefined,
): string {
  if (!prices || prices.length === 0) return "—";
  return formatUsdPerMTok(Math.min(...prices.map((p) => p.inputPerMTok)));
}

/**
 * Cheapest input rate across a model's prices, formatted as "from $X/MTok".
 * Empty/null array → em-dash.
 */
export function formatPriceFrom(
  prices: ReadonlyArray<PriceLike> | null | undefined,
): string {
  if (!prices || prices.length === 0) return "—";
  return `from ${formatCheapestInput(prices)}/MTok`;
}
