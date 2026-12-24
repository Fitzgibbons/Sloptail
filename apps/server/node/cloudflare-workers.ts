/**
 * Stands in for the `cloudflare:workers` module when the server runs under
 * plain Node (see main.ts). The bar's Durable Object only needs the base
 * class to keep hold of its context and environment.
 */
export class DurableObject<Env = unknown> {
  protected ctx: unknown;
  protected env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
