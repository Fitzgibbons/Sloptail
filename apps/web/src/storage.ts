import type { UserRequest } from "@sloptail/shared";

/**
 * Everything the phone remembers. Server holds the orders; the phone only
 * needs a stable id to find them again, plus a few conveniences.
 */
export interface LocalUser {
  userId: string;
  name: string;
}

const KEY_USER = "sloptail:user";
const KEY_REQUEST = "sloptail:lastRequest";
const KEY_ACTIVE = "sloptail:activeOrder";
const KEY_LAST_IDEA = "sloptail:lastTechIdea";

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode etc. */
  }
}

/**
 * A random UUID. `crypto.randomUUID` only exists on https and localhost, and
 * the app is also served over plain http on a local network.
 */
function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function loadUser(): LocalUser {
  const existing = read<LocalUser>(KEY_USER);
  if (existing?.userId) return existing;
  const fresh: LocalUser = { userId: newId(), name: "" };
  write(KEY_USER, fresh);
  return fresh;
}

export function saveUser(user: LocalUser): void {
  write(KEY_USER, user);
}

export const loadLastRequest = () => read<UserRequest>(KEY_REQUEST);
export const saveLastRequest = (r: UserRequest) => write(KEY_REQUEST, r);

export const loadActiveOrder = () => read<string>(KEY_ACTIVE);
export const saveActiveOrder = (id: string | null) => write(KEY_ACTIVE, id);

/** The party prompt idea shown for the last drink, so the next drink's can follow on from it. (The key's name is from when these were tech jokes.) */
export const loadLastIdea = () => read<string>(KEY_LAST_IDEA) ?? undefined;
export const saveLastIdea = (idea: string) => write(KEY_LAST_IDEA, idea);
