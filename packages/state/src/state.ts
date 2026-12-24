import type { Order, OrderStatus, Proposal, UserRequest } from "@sloptail/shared";

/**
 * The whole bar, as one immutable value. Every mutation below returns a new
 * state and never touches the input. Persistence and concurrency live in the
 * Durable Object that wraps this; nothing here does I/O.
 */
export interface BarState {
  orders: Readonly<Record<string, Order>>;
  /** Ingredient ids the bar has run out of. */
  unavailable: readonly string[];
  /** Monotonic counter used to mint order ids. */
  nextSeq: number;
}

export function createState(): BarState {
  return { orders: {}, unavailable: [], nextSeq: 1 };
}

export type StateErrorCode = "not-found" | "bad-transition" | "unavailable-ingredient";

export class StateError extends Error {
  readonly code: StateErrorCode;
  constructor(code: StateErrorCode, message: string) {
    super(message);
    this.name = "StateError";
    this.code = code;
  }
}

const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  queued: ["making", "ready", "cancelled"],
  making: ["ready", "queued", "cancelled"],
  ready: ["collected", "making"],
  collected: [],
  cancelled: [],
};

function getOrder(state: BarState, id: string): Order {
  const order = state.orders[id];
  if (!order) throw new StateError("not-found", `No order ${id}`);
  return order;
}

function transition(state: BarState, id: string, to: OrderStatus, patch: Partial<Order>): BarState {
  const order = getOrder(state, id);
  if (!TRANSITIONS[order.status].includes(to)) {
    throw new StateError("bad-transition", `Order ${id} is ${order.status}, cannot become ${to}`);
  }
  return { ...state, orders: { ...state.orders, [id]: { ...order, ...patch, status: to } } };
}

export interface SubmitInput {
  userId: string;
  userName: string;
  request: UserRequest;
  proposal: Proposal;
  now: number;
}

/** Submit an order. Fails if the recipe uses something the bar has run out of. */
export function submitOrder(state: BarState, input: SubmitInput): { state: BarState; order: Order } {
  const unavailable = new Set(state.unavailable);
  for (const item of input.proposal.recipe) {
    if (unavailable.has(item.ingredient)) {
      throw new StateError("unavailable-ingredient", `Out of ${item.ingredient}`);
    }
  }
  const id = String(state.nextSeq);
  const order: Order = {
    id,
    userId: input.userId,
    userName: input.userName,
    request: input.request,
    proposal: input.proposal,
    status: "queued",
    createdAt: input.now,
  };
  return {
    state: { ...state, nextSeq: state.nextSeq + 1, orders: { ...state.orders, [id]: order } },
    order,
  };
}

/** The bar starts making an order. */
export function claimOrder(state: BarState, id: string, now: number): BarState {
  return transition(state, id, "making", { claimedAt: now });
}

/** Put a claimed order back in the queue (e.g. bartender got pulled away). */
export function unclaimOrder(state: BarState, id: string): BarState {
  const order = getOrder(state, id);
  const { claimedAt: _a, ...rest } = order;
  return {
    ...state,
    orders: { ...state.orders, [id]: { ...rest, status: "queued" } },
  };
}

/** Drink is on the bar; the user's name gets called. */
export function markReady(state: BarState, id: string, now: number): BarState {
  return transition(state, id, "ready", { readyAt: now });
}

/** User has picked it up. */
export function markCollected(state: BarState, id: string, now: number): BarState {
  return transition(state, id, "collected", { collectedAt: now });
}

/** Take back a "Picked up" tapped by mistake: back on the bar, ready. */
export function undoCollected(state: BarState, id: string): BarState {
  const order = getOrder(state, id);
  if (order.status !== "collected") throw new StateError("bad-transition", `Order ${id} is ${order.status}, not picked up`);
  const { collectedAt: _c, ...rest } = order;
  return { ...state, orders: { ...state.orders, [id]: { ...rest, status: "ready" } } };
}

/** The printer has produced a ticket for this order. Not a status change. */
export function markPrinted(state: BarState, id: string, now: number): BarState {
  const order = getOrder(state, id);
  return { ...state, orders: { ...state.orders, [id]: { ...order, printedAt: now } } };
}

/**
 * Self-service bar: the guest collects their own ticket from the printer and
 * carries it to the bar, so nobody tracks the drink after that. Printing the
 * ticket is the end of the order as far as the app is concerned.
 */
export function ticketPrinted(state: BarState, id: string, now: number): BarState {
  let next = markPrinted(state, id, now);
  if (getOrder(next, id).status === "queued") next = claimOrder(next, id, now);
  if (getOrder(next, id).status === "making") next = markReady(next, id, now);
  if (getOrder(next, id).status === "ready") next = markCollected(next, id, now);
  return next;
}

/** Ask for another ticket (torn, smudged, dropped in the ice). */
export function requestReprint(state: BarState, id: string): BarState {
  const { printedAt: _p, ...rest } = getOrder(state, id);
  return { ...state, orders: { ...state.orders, [id]: rest } };
}

/** The ticket drawing finished (or gave up). Not a status change. */
export function setArt(state: BarState, id: string, art: "done" | "failed"): BarState {
  const order = getOrder(state, id);
  return { ...state, orders: { ...state.orders, [id]: { ...order, art } } };
}

/** The guest taps "Got it" on their phone. Only the guest who ordered can do this. */
export function collectOwnOrder(state: BarState, id: string, userId: string, now: number): BarState {
  if (getOrder(state, id).userId !== userId) throw new StateError("not-found", `No order ${id}`);
  return markCollected(state, id, now);
}

export function cancelOrder(state: BarState, id: string, reason: string, now: number): BarState {
  return transition(state, id, "cancelled", { cancelledAt: now, cancelReason: reason });
}

/**
 * Mark an ingredient as (un)available. Does not cancel affected orders
 * automatically; the bar decides that (see `ordersUsing`).
 */
export function setAvailability(state: BarState, ingredient: string, available: boolean): BarState {
  const has = state.unavailable.includes(ingredient);
  if (available && has) return { ...state, unavailable: state.unavailable.filter((i) => i !== ingredient) };
  if (!available && !has) return { ...state, unavailable: [...state.unavailable, ingredient] };
  return state;
}
