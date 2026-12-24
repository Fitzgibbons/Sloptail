import { DurableObject } from "cloudflare:workers";
import { drawArt } from "@sloptail/llm";
import {
  CATALOG,
  EventConfig,
  migrateConfig,
  artKey,
  makeCatalog,
  type Catalog,
  type Feedback,
  type FeedbackBody,
  type FeedbackDecision,
  type FeedbackFinish,
  type Ingredient,
  type Order,
  type PrinterReport,
  type Profile,
  type ProfileName,
  type Proposal,
} from "@sloptail/shared";
import {
  StateError,
  batches,
  board,
  cancelOrder,
  claimOrder,
  collectOwnOrder,
  undoCollected,
  decideFeedback,
  finishFeedback,
  newFeedback,
  startFeedback,
  guestsNamed,
  createState,
  estimatedOut,
  markCollected,
  ticketPrinted,
  markReady,
  needsArt,
  readyToPrint,
  setArt,
  ordersForUser,
  ordersUsing,
  queue,
  readyOrders,
  recentlyCollected,
  requestReprint,
  setAvailability,
  stats,
  stockLevels,
  submitOrder,
  unclaimOrder,
  type BarState,
  type NamedGuest,
  type Batch,
  type Board,
  type Stats,
  type StockLevel,
  type SubmitInput,
} from "@sloptail/state";
import type { Env } from "./env.ts";
import { artLlm, ms } from "./models.ts";

/** Print a ticket without its drawing if the drawing takes longer than this (ART_WAIT_MS overrides). */
const ART_WAIT_MS = 30_000;
/** Drawings in progress at once. */
const ART_CONCURRENCY = 6;

/** Result shape for RPC methods: StateError doesn't survive the RPC boundary intact. */
export type Result<T> = { ok: true; value: T } | { ok: false; code: StateError["code"]; message: string };

export interface BarView {
  queue: Order[];
  batches: Batch[];
  ready: Order[];
  /** Last few picked up, newest first. */
  collected: Order[];
  /** Marked out by the bar. */
  unavailable: string[];
  stats: Stats;
  /** The active profile's ingredients. */
  catalog: Ingredient[];
  stock: StockLevel[];
  profile: ProfileName;
  /** For the receipt printer. Empty if not set. */
  printerIp: string;
  /** Last report from the print bridge, or null if none has ever checked in. */
  printer: PrinterStatus | null;
  /** Guest feedback, newest first, whatever its status. */
  feedback: Feedback[];
}

export interface PrintJob {
  order: Order;
  /** The ticket drawing, if it's done. */
  art?: string;
}

export interface PrintQueue {
  /** Orders whose ticket can print now (drawing in, failed, or waited long enough), oldest first. */
  jobs: PrintJob[];
  catalog: Ingredient[];
  /** From the admin screen; the bridge uses it unless told otherwise. */
  printerIp: string;
}

export interface PrinterStatus extends PrinterReport {
  /** When the bridge last reported; the bar screen treats an old one as "bridge down". */
  at: number;
}

export interface AdminView {
  config: EventConfig;
  stats: Stats;
  /** For the active profile. */
  stock: StockLevel[];
}

/** What the worker needs to build a prompt, in one round-trip. */
export interface PromptInputs {
  catalog: Ingredient[];
  unavailable: string[];
  recentNames: string[];
  history: Proposal[];
}

const STORAGE_KEY = "state";
const CONFIG_KEY = "config";
/** One key per item, separate from the bar state so a reset doesn't lose it. Ids sort by time. */
const FEEDBACK_PREFIX = "feedback:";
/** How many the bar screen gets; older ones stay in storage. */
const FEEDBACK_SHOWN = 100;
const FEEDBACK_RATE = { perUser: 5, global: 60, windowMs: 60_000 };

/** Before anything's set up: dev and real get the default bar, practice starts empty, and real is running. */
function defaultConfig(): EventConfig {
  const profile = (): Profile => ({ ingredients: CATALOG.map((i) => ({ ...i })), printerIp: "" });
  return { active: "real", profiles: { dev: profile(), practice: { ingredients: [], printerIp: "" }, real: profile() } };
}

/** Model calls per user per minute, and for the whole bar per minute. In-memory; resets if the DO restarts, which is fine. */
const RATE = { perUser: 8, global: 120, windowMs: 60_000 };

/**
 * The single stateful thing in the system. Holds the pure BarState in memory,
 * persists after every mutation, and exposes the mutations as RPC methods.
 * Everything interesting happens in @sloptail/state; this class only does I/O.
 */
export class BarDO extends DurableObject<Env> {
  private state: BarState = createState();
  private config: EventConfig = defaultConfig();
  private catalog: Catalog = makeCatalog(this.config.profiles.real.ingredients);
  private llmCalls = new Map<string, number[]>();
  private feedbackCalls = new Map<string, number[]>();
  /** Newest first, at most FEEDBACK_SHOWN. */
  private feedback: Feedback[] = [];
  /** In memory only: a heartbeat, not state worth persisting. */
  private printer: PrinterStatus | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get<BarState>(STORAGE_KEY);
      if (saved) this.state = saved;
      const config = EventConfig.safeParse(migrateConfig(await ctx.storage.get(CONFIG_KEY)));
      if (config.success) this.setConfig(config.data);
      const feedback = await ctx.storage.list<Feedback>({ prefix: FEEDBACK_PREFIX, reverse: true, limit: FEEDBACK_SHOWN });
      this.feedback = [...feedback.values()];
    });
  }

  private setConfig(config: EventConfig): void {
    this.config = config;
    this.catalog = makeCatalog(config.profiles[config.active].ingredients);
  }

  private async commitConfig(config: EventConfig): Promise<void> {
    this.setConfig(config);
    await this.ctx.storage.put(CONFIG_KEY, config);
  }

  /** Marked out by the bar, plus anything the stock estimate says has run out. */
  private effectiveUnavailable(): string[] {
    return [...new Set([...this.state.unavailable, ...estimatedOut(this.state, this.catalog)])];
  }

  private async commit(next: BarState): Promise<void> {
    this.state = next;
    await this.ctx.storage.put(STORAGE_KEY, next);
  }

  private async mutate<T>(fn: (s: BarState) => { state: BarState; value: T }): Promise<Result<T>> {
    try {
      const { state, value } = fn(this.state);
      await this.commit(state);
      return { ok: true, value };
    } catch (e) {
      if (e instanceof StateError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }

  private async mutateOrder(fn: (s: BarState) => BarState, id: string): Promise<Result<Order>> {
    return this.mutate((s) => {
      const state = fn(s);
      return { state, value: state.orders[id]! };
    });
  }

  // --- reads -------------------------------------------------------------

  getOrder(id: string): Order | null {
    return this.state.orders[id] ?? null;
  }

  getOrdersForUser(userId: string): Order[] {
    return ordersForUser(this.state, userId);
  }

  getGuestsNamed(name: string): NamedGuest[] {
    return guestsNamed(this.state, name);
  }

  /** The active ingredient list and what's out, for the guest app. */
  getCatalog(): { catalog: Ingredient[]; unavailable: string[] } {
    return { catalog: [...this.catalog.list], unavailable: this.effectiveUnavailable() };
  }

  getPromptInputs(userId: string): PromptInputs {
    return {
      catalog: [...this.catalog.list],
      unavailable: this.effectiveUnavailable(),
      recentNames: this.getRecentNames(),
      history: this.getUserHistory(userId),
    };
  }

  /** Names served so far, for the prompt's "don't repeat" hint. */
  getRecentNames(limit = 30): string[] {
    return Object.values(this.state.orders)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((o) => o.proposal.name);
  }

  /** A guest's last few ordered drinks, newest first, for the prompt's "make it different" hint. */
  getUserHistory(userId: string, limit = 5): Proposal[] {
    return ordersForUser(this.state, userId)
      .filter((o) => o.status !== "cancelled")
      .slice(0, limit)
      .map((o) => o.proposal);
  }

  getBoard(): Board {
    return board(this.state, Date.now());
  }

  getBarView(): BarView {
    return {
      queue: queue(this.state),
      batches: batches(this.state, this.catalog),
      ready: readyOrders(this.state),
      collected: recentlyCollected(this.state),
      unavailable: [...this.state.unavailable],
      stats: stats(this.state),
      catalog: [...this.catalog.list],
      stock: stockLevels(this.state, this.catalog),
      profile: this.config.active,
      printerIp: this.config.profiles[this.config.active].printerIp,
      printer: this.printer,
      feedback: this.feedback,
    };
  }

  /** Everything the print bridge needs in one call: what to print, and how to name the ingredients. */
  async getPrintQueue(): Promise<PrintQueue> {
    const orders = readyToPrint(this.state, Date.now(), ms(this.env.ART_WAIT_MS) ?? ART_WAIT_MS);
    const keys = orders.filter((o) => o.art === "done").map(artKey);
    const art = keys.length ? await this.ctx.storage.get<string>(keys) : new Map<string, string>();
    return {
      jobs: orders.map((order) => {
        const svg = art.get(artKey(order));
        return svg ? { order, art: svg } : { order };
      }),
      catalog: [...this.catalog.list],
      printerIp: this.config.profiles[this.config.active].printerIp,
    };
  }

  getAdminView(): AdminView {
    return { config: this.config, stats: stats(this.state), stock: stockLevels(this.state, this.catalog) };
  }

  getOrdersUsing(ingredient: string): Order[] {
    return ordersUsing(this.state, ingredient);
  }

  // --- writes ------------------------------------------------------------

  async submit(input: Omit<SubmitInput, "now">): Promise<Result<Order>> {
    const unknown = input.proposal.recipe.find((r) => !this.catalog.byId.has(r.ingredient));
    if (unknown) {
      return { ok: false, code: "unavailable-ingredient", message: `This bar doesn't have ${unknown.ingredient}` };
    }
    const result = await this.mutate((s) => {
      const { state, order } = submitOrder(s, { ...input, now: Date.now() });
      return { state, value: order };
    });
    if (!result.ok) return result;
    // The same drink again (a reorder, or two people taking the same classic)
    // gets the drawing it already has: no second model call, and the ticket
    // prints straight away.
    const order = result.value;
    const same = JSON.stringify(order.proposal);
    const earlier = Object.values(this.state.orders).find((o) => o.id !== order.id && o.art === "done" && JSON.stringify(o.proposal) === same);
    const svg = earlier ? await this.ctx.storage.get<string>(artKey(earlier)) : undefined;
    if (svg) {
      await this.ctx.storage.put(artKey(order), svg);
      const reused = await this.mutateOrder((s) => setArt(s, order.id, "done"), order.id);
      if (reused.ok) return reused;
    }
    // Start (or keep going with) the ticket drawings.
    await this.ctx.storage.setAlarm(Date.now());
    return result;
  }

  /** The drawing for an order, if there is one. */
  async getArt(id: string): Promise<string | null> {
    const order = this.state.orders[id];
    if (order?.art !== "done") return null;
    return (await this.ctx.storage.get<string>(artKey(order))) ?? null;
  }

  // --- ticket drawings ---------------------------------------------------

  /**
   * Draws pictures for orders that need one. An alarm rather than a request
   * because a drawing takes ~10s and a request's work can be cut short once
   * the response is sent. Keeps going while orders keep arriving, a few at a
   * time; if the object restarts mid-way, the next order's alarm picks the
   * leftovers up (needsArt is derived from state).
   */
  async alarm(): Promise<void> {
    const until = Date.now() + 10 * 60_000;
    const running = new Map<string, Promise<void>>();
    while (Date.now() < until) {
      for (const order of needsArt(this.state)) {
        if (running.size >= ART_CONCURRENCY) break;
        if (!running.has(order.id)) running.set(order.id, this.draw(order).finally(() => running.delete(order.id)));
      }
      if (!running.size) return;
      await Promise.race([...running.values(), new Promise((r) => setTimeout(r, 1000))]);
    }
    await this.ctx.storage.setAlarm(Date.now());
  }

  private async draw(order: Order): Promise<void> {
    const ctx = {
      catalog: this.catalog,
      request: order.request,
      unavailable: new Set(this.effectiveUnavailable()),
    };
    let art: "done" | "failed" = "failed";
    try {
      const { svg } = await drawArt(ctx, order.proposal, artLlm(this.env));
      await this.ctx.storage.put(artKey(order), svg);
      art = "done";
    } catch (e) {
      console.error("drawing failed", order.id, (e as Error).message);
    }
    // Skip if the bar was reset while we were drawing.
    if (this.state.orders[order.id]?.createdAt !== order.createdAt) return;
    await this.mutate((s) => ({ state: setArt(s, order.id, art), value: null }));
  }

  claim(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => claimOrder(s, id, Date.now()), id);
  }

  unclaim(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => unclaimOrder(s, id), id);
  }

  ready(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => markReady(s, id, Date.now()), id);
  }

  /** The bar saw them take it (or the guest never tapped "Got it"). */
  collected(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => markCollected(s, id, Date.now()), id);
  }

  uncollected(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => undoCollected(s, id), id);
  }

  collectedByGuest(id: string, userId: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => collectOwnOrder(s, id, userId, Date.now()), id);
  }

  cancel(id: string, reason: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => cancelOrder(s, id, reason, Date.now()), id);
  }

  printed(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => ticketPrinted(s, id, Date.now()), id);
  }

  reprint(id: string): Promise<Result<Order>> {
    return this.mutateOrder((s) => requestReprint(s, id), id);
  }

  reportPrinter(report: PrinterReport): void {
    this.printer = { ...report, at: Date.now() };
  }

  setIngredientAvailable(ingredient: string, available: boolean): Promise<Result<string[]>> {
    if (!this.catalog.byId.has(ingredient)) {
      return Promise.resolve({ ok: false, code: "not-found", message: `Unknown ingredient ${ingredient}` });
    }
    return this.mutate((s) => {
      const state = setAvailability(s, ingredient, available);
      return { state, value: [...state.unavailable] };
    });
  }

  /**
   * Cheap protection for the unauthenticated model endpoints: a leaked URL
   * shouldn't be able to burn OpenRouter credit. Returns false when over limit.
   */
  allowLlmCall(userId: string): boolean {
    return allow(this.llmCalls, RATE, userId);
  }

  // --- feedback ----------------------------------------------------------

  /** Stores and logs it. False when over the rate limit. */
  async addFeedback(input: FeedbackBody): Promise<boolean> {
    if (!allow(this.feedbackCalls, FEEDBACK_RATE, input.userId)) return false;
    const now = Date.now();
    const item = newFeedback(input, `${now}-${crypto.randomUUID().slice(0, 8)}`, now);
    await this.ctx.storage.put(FEEDBACK_PREFIX + item.id, item);
    console.log("feedback", JSON.stringify(item));
    this.feedback = [item, ...this.feedback].slice(0, FEEDBACK_SHOWN);
    return true;
  }

  /** Newest first; optionally only some statuses. */
  getFeedback(statuses?: Feedback["status"][]): Feedback[] {
    return statuses ? this.feedback.filter((f) => statuses.includes(f.status)) : this.feedback;
  }

  decideFeedback(id: string, decision: FeedbackDecision["decision"]): Promise<Result<Feedback>> {
    return this.updateFeedback(id, (f, now) => decideFeedback(f, decision, now));
  }

  startFeedback(id: string): Promise<Result<Feedback>> {
    return this.updateFeedback(id, (f, now) => startFeedback(f, now));
  }

  finishFeedback(id: string, finish: FeedbackFinish): Promise<Result<Feedback>> {
    return this.updateFeedback(id, (f, now) => finishFeedback(f, finish, now));
  }

  /** Load, apply a transition, store, log. Every version is in the log; storage has the latest. */
  private async updateFeedback(id: string, fn: (f: Feedback, now: number) => Feedback): Promise<Result<Feedback>> {
    const item = await this.ctx.storage.get<Feedback>(FEEDBACK_PREFIX + id);
    if (!item) return { ok: false, code: "not-found", message: "No such feedback" };
    let next: Feedback;
    try {
      next = fn(item, Date.now());
    } catch (e) {
      if (e instanceof StateError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
    if (next !== item) {
      await this.ctx.storage.put(FEEDBACK_PREFIX + id, next);
      console.log("feedback", JSON.stringify(next));
      this.feedback = this.feedback.map((f) => (f.id === id ? next : f));
    }
    return { ok: true, value: next };
  }

  /** Wipe every order and out-of-stock mark. Config is kept. */
  async reset(): Promise<void> {
    await this.commit(createState());
  }

  // --- admin -------------------------------------------------------------

  async saveProfile(name: ProfileName, profile: Profile): Promise<AdminView> {
    await this.commitConfig({ ...this.config, profiles: { ...this.config.profiles, [name]: profile } });
    return this.getAdminView();
  }

  /** Switch to a profile and start clean: all orders go. */
  async start(name: ProfileName): Promise<AdminView> {
    await this.commitConfig({ ...this.config, active: name });
    await this.reset();
    return this.getAdminView();
  }
}

/** Sliding-window limit per user and overall. Records the call when it's allowed. */
function allow(calls: Map<string, number[]>, rate: { perUser: number; global: number; windowMs: number }, userId: string): boolean {
  const now = Date.now();
  const prune = (arr: number[]) => arr.filter((t) => now - t < rate.windowMs);
  const mine = prune(calls.get(userId) ?? []);
  const all = prune(calls.get("*") ?? []);
  if (mine.length >= rate.perUser || all.length >= rate.global) return false;
  mine.push(now);
  all.push(now);
  calls.set(userId, mine);
  calls.set("*", all);
  return true;
}
