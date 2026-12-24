import type { Catalog } from "./catalog.ts";
import type { Glass, Ingredient, Level, Recipe, RecipeItem, Strength } from "./types.ts";

/** One part is one jigger. */
export const ML_PER_PART = 30;

/** Rough volume of one unit of each kind, in ml. Garnishes contribute nothing. */
export const ML_PER_UNIT: Record<Ingredient["unit"], number> = {
  part: ML_PER_PART,
  barspoon: 5,
  pump: 7.5,
  dash: 1,
  drop: 0.05,
  piece: 0,
};

const FRACTIONS: Record<number, string> = { 0.25: "¼", 0.5: "½", 0.75: "¾" };

/** 1.5 -> "1½", 0.25 -> "¼", 0.6 -> "0.6". `decimal`: 1.5 -> "1.5", 0.5 -> ".5". */
function formatParts(n: number, decimal = false): string {
  if (decimal) return String(n).replace(/^0\./, ".");
  const whole = Math.floor(n);
  const frac = FRACTIONS[n - whole];
  if (frac) return whole ? `${whole}${frac}` : frac;
  return String(n);
}

/** Can this ingredient be offered for this strength? Mocktails never see spirits. */
export function allowedForStrength(ing: Ingredient, strength: Strength): boolean {
  if (!ing.alcoholic) return true;
  if (strength === "zero") return false;
  if (strength === "trace") return ing.type === "flavoring";
  return true;
}

/** The pantry as shown to the model: in stock and allowed for the strength. */
export function offeredIngredients(
  catalog: Catalog,
  strength: Strength,
  unavailable: ReadonlySet<string> = new Set(),
): Ingredient[] {
  return catalog.list.filter((i) => !unavailable.has(i.id) && allowedForStrength(i, strength));
}

/**
 * Human-readable amount, e.g. "1½ parts", "2 dashes", "top up".
 * `decimal` writes amounts as ".5" / "1.5", quicker to read at the bar.
 */
export function formatAmount(item: RecipeItem, ingredient?: Ingredient, { decimal = false } = {}): string {
  if (item.amount === "fill") return "top up";
  const unit = ingredient?.unit ?? "part";
  const n = item.amount;
  // "½ barspoon", "1 dash", "2 dashes": singular up to one.
  const many = n > 1;
  const amount = formatParts(n, decimal);
  switch (unit) {
    case "dash":
      return `${amount} dash${many ? "es" : ""}`;
    default:
      return `${amount} ${unit}${many ? "s" : ""}`;
  }
}

/**
 * The recipe in the order to build it, which is the order things sit along
 * the bar: salt rim (before the ice goes in), spirits, wine (vermouths
 * included), mixers, teas and cream, bitters and drops, pumps and other flavourings,
 * Vegemite, then garnishes. Top-ups go after the other mixers. Within a group
 * the model's order stands.
 */
export function buildOrder(recipe: Recipe, catalog: Catalog): Recipe {
  const rank = (item: RecipeItem): number => {
    const ing = catalog.byId.get(item.ingredient);
    if (!ing) return 4;
    if (ing.id === "salt-rim") return 0;
    if (ing.type === "garnish") return 8;
    if (ing.type === "base") return ing.flavor.includes("wine") || ing.flavor.includes("sparkling") ? 2 : 1;
    if (ing.type === "mixer" || ing.id === "cream") return item.amount === "fill" ? 3.5 : 3;
    if (ing.id === "vegemite") return 7;
    if (ing.unit === "dash" || ing.unit === "drop") return 5;
    return 6;
  };
  return recipe.map((item, i) => ({ item, i, r: rank(item) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.item);
}

/** Rough estimate of pure alcohol in ml, for sanity-checking strength. */
export function estimateAlcoholMl(recipe: Recipe, catalog: Catalog): number {
  let total = 0;
  for (const item of recipe) {
    const ing = catalog.byId.get(item.ingredient);
    if (!ing || !ing.alcoholic || item.amount === "fill") continue;
    const abv = ing.abv ?? 0;
    total += (item.amount * ML_PER_UNIT[ing.unit] * abv) / 100;
  }
  return total;
}

/**
 * Alcohol budget per strength, in ml of pure alcohol. House rule: a full
 * drink is a standard cocktail (1½ parts of a 40% spirit = 18ml), never more
 * than a little over that.
 */
export const ALCOHOL_BUDGET: Record<Strength, { min: number; max: number }> = {
  zero: { min: 0, max: 0 },
  trace: { min: 0, max: 1.5 },
  half: { min: 5, max: 12 },
  full: { min: 12, max: 22 },
  // Two standard measures: 3 parts of a 40% spirit = 36ml.
  double: { min: 26, max: 40 },
};

/** Budgets are targets, not tripwires: 2 parts of a 40% spirit shouldn't bounce. */
export const ALCOHOL_TOLERANCE = 0.1;

export type RecipeIssue =
  | { kind: "unknown-ingredient"; ingredient: string }
  | { kind: "unavailable-ingredient"; ingredient: string }
  | { kind: "no-liquid" }
  | { kind: "too-strong"; alcoholMl: number; max: number }
  | { kind: "too-weak"; alcoholMl: number; min: number }
  | { kind: "not-offered"; ingredient: string }
  | { kind: "silly-amount"; ingredient: string; amount: number; max: number }
  | { kind: "odd-measure"; ingredient: string; amount: number; unit: Ingredient["unit"] };

/**
 * Pure validation of a recipe against the pantry the model was shown and the
 * user's strength. Used both to reject model output and to explain to the
 * model what to fix. Kept deliberately small: mostly "is it on the list".
 */
export function validateRecipe(
  recipe: Recipe,
  strength: Strength,
  catalog: Catalog,
  unavailable: ReadonlySet<string> = new Set(),
): RecipeIssue[] {
  const issues: RecipeIssue[] = [];
  let hasLiquid = false;
  for (const item of recipe) {
    const ing = catalog.byId.get(item.ingredient);
    if (!ing) {
      issues.push({ kind: "unknown-ingredient", ingredient: item.ingredient });
      continue;
    }
    if (unavailable.has(ing.id)) issues.push({ kind: "unavailable-ingredient", ingredient: ing.id });
    else if (!allowedForStrength(ing, strength)) issues.push({ kind: "not-offered", ingredient: ing.id });
    if (ing.type !== "garnish") hasLiquid = true;
    if (item.amount !== "fill") {
      const fallback = ing.unit === "part" ? 6 : ing.unit === "drop" ? 6 : ing.unit === "dash" ? 6 : 4;
      const max = ing.max ?? fallback;
      if (item.amount > max) issues.push({ kind: "silly-amount", ingredient: ing.id, amount: item.amount, max });
      // A jigger has quarter marks at best; everything else is counted (pumps, dashes, drops, pieces).
      if (ing.unit === "part" ? !Number.isInteger(item.amount * 4) : ing.unit !== "barspoon" && !Number.isInteger(item.amount)) {
        issues.push({ kind: "odd-measure", ingredient: ing.id, amount: item.amount, unit: ing.unit });
      }
    }
  }
  if (!hasLiquid) issues.push({ kind: "no-liquid" });
  const alcoholMl = estimateAlcoholMl(recipe, catalog);
  const budget = ALCOHOL_BUDGET[strength];
  if (alcoholMl > budget.max * (1 + ALCOHOL_TOLERANCE)) issues.push({ kind: "too-strong", alcoholMl, max: budget.max });
  if (alcoholMl < budget.min * (1 - ALCOHOL_TOLERANCE)) issues.push({ kind: "too-weak", alcoholMl, min: budget.min });
  return issues;
}

export function describeIssue(issue: RecipeIssue): string {
  switch (issue.kind) {
    case "unknown-ingredient":
      return `"${issue.ingredient}" is not in the catalog. Use only catalog ids.`;
    case "unavailable-ingredient":
      return `"${issue.ingredient}" has run out. Choose something else.`;
    case "no-liquid":
      return "The recipe has no liquid ingredients.";
    case "too-strong":
      return `Too strong: ~${issue.alcoholMl.toFixed(0)}ml pure alcohol, max is ${issue.max}ml. Reduce spirit amounts.`;
    case "too-weak":
      return `Too weak for the requested strength: ~${issue.alcoholMl.toFixed(0)}ml pure alcohol, min is ${issue.min}ml.`;
    case "not-offered":
      return `"${issue.ingredient}" is alcoholic and wasn't on the list for this drink. Use only listed ids.`;
    case "silly-amount":
      return `${issue.amount} of "${issue.ingredient}" is too much; the maximum is ${issue.max}.`;
    case "odd-measure":
      return issue.unit === "part"
        ? `${issue.amount} parts of "${issue.ingredient}" can't be measured with a jigger. Use quarter-part steps (0.25, 0.5, 0.75, 1, ...).`
        : `${issue.amount} ${issue.unit}s of "${issue.ingredient}" isn't possible. Use a whole number of ${issue.unit}s.`;
  }
}

// ---------------------------------------------------------------------------
// Sweetness and sourness
// ---------------------------------------------------------------------------

/** How much liquid a glass holds once topped up over ice, in ml. */
export const FILL_TO_ML: Record<Glass, number> = { highball: 240, rocks: 120 };

export interface Balance {
  /** Total liquid in the glass, in ml. */
  volumeMl: number;
  /** Grams of sugar per 100ml of the finished drink. */
  sugarPct: number;
  /** Grams of acid per 100ml of the finished drink. */
  acidPct: number;
}

/**
 * How much of each ingredient goes into one drink, in ml (pieces for
 * garnishes). "fill" tops the glass up to FILL_TO_ML, shared between fill
 * ingredients. Unknown ids are skipped.
 */
export function pourVolumes(recipe: Recipe, glass: Glass, catalog: Catalog): Map<string, number> {
  const out = new Map<string, number>();
  const add = (id: string, n: number) => out.set(id, (out.get(id) ?? 0) + n);
  let poured = 0;
  const fills: string[] = [];
  for (const item of recipe) {
    const ing = catalog.byId.get(item.ingredient);
    if (!ing) continue;
    if (item.amount === "fill") fills.push(ing.id);
    else if (ing.unit === "piece") add(ing.id, item.amount);
    else {
      const ml = item.amount * ML_PER_UNIT[ing.unit];
      poured += ml;
      add(ing.id, ml);
    }
  }
  const fillMl = fills.length ? Math.max(0, FILL_TO_ML[glass] - poured) / fills.length : 0;
  for (const id of fills) add(id, fillMl);
  return out;
}

/**
 * Rough sugar and acid concentration of the finished drink. Ignores ice melt;
 * the level bands below are calibrated against the classics with the same
 * assumption.
 */
export function estimateBalance(recipe: Recipe, glass: Glass, catalog: Catalog): Balance {
  let volumeMl = 0;
  let sugar = 0;
  let acid = 0;
  for (const [id, amount] of pourVolumes(recipe, glass, catalog)) {
    const ing = catalog.byId.get(id)!;
    if (ing.unit === "piece") continue;
    volumeMl += amount;
    sugar += (amount * (ing.sugar ?? 0)) / 100;
    acid += (amount * (ing.acid ?? 0)) / 100;
  }
  if (volumeMl === 0) return { volumeMl, sugarPct: 0, acidPct: 0 };
  return { volumeMl, sugarPct: (sugar / volumeMl) * 100, acidPct: (acid / volumeMl) * 100 };
}

/** Where low/medium/high sit, in g/100ml of the finished drink: [low below, high above]. */
export const SWEETNESS_BANDS = { low: 4, high: 8 } as const;
export const ACIDITY_BANDS = { low: 0.3, high: 0.6 } as const;

export function levelOf(value: number, bands: { low: number; high: number }): Level {
  return value < bands.low ? "low" : value > bands.high ? "high" : "medium";
}

export interface FlavourMiss {
  dial: "sweetness" | "sourness" | "spice";
  asked: Level;
  got: Level;
  /** g per 100ml, for sweetness and sourness. */
  pct?: number;
}

/** Flavour tags that mean heat. Angostura's "spice" is clove, not heat, so it isn't here. */
const HEAT_TAGS = new Set(["spicy", "hot", "heat", "numbing", "chilli", "chili", "peppery"]);

export function isHot(ing: Pick<Ingredient, "flavor">): boolean {
  return ing.flavor.some((f) => HEAT_TAGS.has(f));
}

/** Flavour tags that make a flavouring a statement rather than a seasoning. */
const STRONG_TAGS = new Set(["numbing", "hot", "smoky", "savoury", "vegetal", "umami", "perfumed", "astringent", "yoghurt"]);

/**
 * Flavourings that take over a drink in more than a small dose (peppercorn,
 * celery, chilli, smoke, rose, vegemite...). Judged from tags so it follows
 * whatever the admin stocks. Garnishes don't count: a sage leaf is not a risk.
 */
export function isStrong(ing: Pick<Ingredient, "flavor" | "type">): boolean {
  return ing.type === "flavoring" && ing.flavor.some((f) => STRONG_TAGS.has(f));
}

type Want = { sweetness?: Level | undefined; acidity?: Level | undefined; spice?: Level | undefined };

/**
 * Only flags a drink that's the opposite of what was asked (low vs high).
 * One band off is within the noise of these estimates and not worth a repair
 * round-trip. Spice has no estimate: high means something hot is in it, low
 * means nothing is.
 */
export function flavourMisses(recipe: Recipe, glass: Glass, want: Want, catalog: Catalog): FlavourMiss[] {
  const b = estimateBalance(recipe, glass, catalog);
  const misses: FlavourMiss[] = [];
  const check = (dial: FlavourMiss["dial"], asked: Level | undefined, pct: number, bands: { low: number; high: number }) => {
    const got = levelOf(pct, bands);
    if (asked && Math.abs(RANK[asked] - RANK[got]) >= 2) misses.push({ dial, asked, got, pct });
  };
  check("sweetness", want.sweetness, b.sugarPct, SWEETNESS_BANDS);
  check("sourness", want.acidity, b.acidPct, ACIDITY_BANDS);
  if (want.spice === "high" || want.spice === "low") {
    const hot = recipe.some((r) => {
      const ing = catalog.byId.get(r.ingredient);
      return ing ? isHot(ing) : false;
    });
    if (want.spice === "high" && !hot) misses.push({ dial: "spice", asked: "high", got: "low" });
    if (want.spice === "low" && hot) misses.push({ dial: "spice", asked: "low", got: "high" });
  }
  return misses;
}

/** The same, worded as repair feedback for the model. */
export function flavourIssues(recipe: Recipe, glass: Glass, want: Want, catalog: Catalog): string[] {
  return flavourMisses(recipe, glass, want, catalog).map((m) => {
    if (m.dial === "spice") {
      return m.asked === "high"
        ? "The guest asked for high spice, but nothing in this is hot. Use a hot ingredient (ginger, chilli, peppercorn), or get as close as this bar allows."
        : "The guest asked for low spice, but this has a hot ingredient in it. Leave it out, or get as close as this bar allows.";
    }
    const bands = m.dial === "sweetness" ? SWEETNESS_BANDS : ACIDITY_BANDS;
    return `The guest asked for ${m.asked} ${m.dial}, but this comes out ${m.got} (~${(m.pct ?? 0).toFixed(1)}g per 100ml; ${m.asked} is ${
      m.asked === "low" ? `under ${bands.low}` : `over ${bands.high}`
    }). Rebalance it, or get as close as this bar allows.`;
  });
}

const MISS_WORDS: Record<FlavourMiss["dial"], { high: string; low: string }> = {
  sweetness: { high: "sweeter", low: "less sweet" },
  sourness: { high: "more sour", low: "less sour" },
  spice: { high: "spicier", low: "less spicy" },
};

/** What to tell the guest when the bar can't hit their dials: "Closest the bar can do: sweeter than you asked for." */
export function flavourMissNote(misses: FlavourMiss[]): string | undefined {
  if (!misses.length) return undefined;
  const words = misses.map((m) => MISS_WORDS[m.dial][m.got === "high" ? "high" : "low"]);
  return `Closest the bar can do: ${words.join(" and ")} than you asked for.`;
}

const RANK: Record<Level, number> = { low: 0, medium: 1, high: 2 };
