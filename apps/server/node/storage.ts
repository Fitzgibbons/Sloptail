import { DatabaseSync } from "node:sqlite";

/**
 * The part of a Durable Object's storage the bar uses, kept in one SQLite
 * file: JSON values by key, listing by key prefix, and a single alarm.
 * Writes are synchronous, so a value is on disk before the request that
 * made it is answered.
 */
export class NodeStorage {
  private readonly db: DatabaseSync;
  private readonly onAlarm: () => Promise<void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  /** When the alarm should next go off, if one is set. */
  private due: number | undefined;
  private failures = 0;

  constructor(file: string, onAlarm: () => Promise<void>) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
    this.onAlarm = onAlarm;
  }

  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  async get<T>(key: string | string[]): Promise<T | undefined | Map<string, T>> {
    const one = this.db.prepare("SELECT value FROM kv WHERE key = ?");
    const read = (k: string): T | undefined => {
      const row = one.get(k) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as T) : undefined;
    };
    if (typeof key === "string") return read(key);
    const found = new Map<string, T>();
    for (const k of key) {
      const value = read(k);
      if (value !== undefined) found.set(k, value);
    }
    return found;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  }

  async list<T>(opts: { prefix: string; reverse?: boolean; limit?: number }): Promise<Map<string, T>> {
    const rows = this.db
      .prepare(`SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key ${opts.reverse ? "DESC" : "ASC"} LIMIT ?`)
      .all(opts.prefix, opts.prefix + "￿", opts.limit ?? -1) as { key: string; value: string }[];
    return new Map(rows.map((r) => [r.key, JSON.parse(r.value) as T]));
  }

  /** One alarm at a time, like a Durable Object's: setting it again moves it, and one set while it's running goes off afterwards. */
  async setAlarm(time: number): Promise<void> {
    this.due = time;
    if (!this.running) this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.due === undefined) return;
    this.timer = setTimeout(() => void this.fire(), Math.max(0, this.due - Date.now()));
  }

  private async fire(): Promise<void> {
    this.due = undefined;
    this.running = true;
    try {
      await this.onAlarm();
      this.failures = 0;
    } catch (e) {
      console.error("alarm failed", e);
      // Try again shortly, a few times, as a Durable Object's alarm would.
      if (++this.failures <= 5 && this.due === undefined) this.due = Date.now() + 2000 * this.failures;
    } finally {
      this.running = false;
      this.arm();
    }
  }
}
