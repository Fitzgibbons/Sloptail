import { useCallback, useEffect, useMemo, useState } from "react";
import { DEFAULT_CATALOG, makeCatalog, TYPE_LABEL } from "@sloptail/shared";
import { Badge, Banner, Button, CatalogProvider, Drawer, Stack, TextField } from "@sloptail/ui";
import { BarApiError, makeBarApi, type BarView } from "./barApi.ts";
import { FeedbackList } from "./FeedbackList.tsx";

const POLL_MS = 2000;
/** The print bridge reports every couple of seconds; this long without one means it's gone. */
const PRINTER_SILENT_MS = 20 * 1000;

/**
 * Bar screen for a self-service bar: guests collect their own tickets from
 * the printer and bring them over, so there's no queue to work. All the bar
 * does here is say what has run out.
 */
export function BarApp() {
  const [token, setToken] = useState(() => new URLSearchParams(window.location.search).get("token") ?? localStorage.getItem("sloptail:barToken") ?? "");
  const [view, setView] = useState<BarView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [now, setNow] = useState(Date.now());

  // Persist token from the URL, then remove it from the address bar.
  useEffect(() => {
    const url = new URL(window.location.href);
    const fromUrl = url.searchParams.get("token");
    if (fromUrl) {
      localStorage.setItem("sloptail:barToken", fromUrl);
      url.searchParams.delete("token");
      window.history.replaceState(null, "", url.pathname + url.search);
    }
  }, []);

  const api = useMemo(() => makeBarApi(token), [token]);

  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      setView(await api.view());
      setError(null);
    } catch (e) {
      setError(e instanceof BarApiError && e.status === 401 ? "Wrong or missing bar token." : (e as Error).message);
    }
  }, [api, token]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  /** Run the mutation, then refresh immediately. */
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
    await refresh();
  };


  if (!token || (error && !view)) {
    return (
      <div className="page">
        <h1>Bar</h1>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <TextField id="token" label="Bar token" value={token} onChange={(e) => setToken(e.target.value)} />
        <Button onClick={refresh}>Connect</Button>
      </div>
    );
  }

  const catalog = view ? makeCatalog(view.catalog) : DEFAULT_CATALOG;
  const newFeedback = view?.feedback.filter((f) => f.status === "new").length ?? 0;
  const waiting = view?.queue.filter((o) => o.printedAt === undefined) ?? [];
  const printerDown = !view?.printer || !view.printer.ok || now - view.printer.at > PRINTER_SILENT_MS;

  return (
    <CatalogProvider value={catalog}>
      <div className="bar">
        <header className="bar-header">
          <span className="brand">Sloptail{view && view.profile !== "real" ? <Badge tone="warn">{view.profile}</Badge> : null}</span>
          <div className="row">
            <PrinterBadge printer={view?.printer ?? null} now={now} />
            <Button variant="secondary" size="sm" onClick={() => setFeedbackOpen(true)}>
              Feedback{newFeedback ? ` (${newFeedback})` : ""}
            </Button>
          </div>
        </header>

        {error ? <Banner tone="danger">{error}</Banner> : null}
        {view?.printer && !view.printer.ok && now - view.printer.at < PRINTER_SILENT_MS ? (
          <Banner tone="danger">{view.printer.message}</Banner>
        ) : null}
        {waiting.length && printerDown ? (
          <Banner tone="warn">
            {waiting.length} ticket{waiting.length > 1 ? "s" : ""} waiting for the printer: {waiting.map((o) => o.userName).join(", ")}
          </Banner>
        ) : null}

        <Stack gap={16}>
          <div>
            <h2>What's run out?</h2>
            <p className="small muted">Tap an ingredient when it runs out, and again when it's back. New drinks won't use anything marked out.</p>
          </div>
          {(["base", "mixer", "flavoring", "garnish"] as const).map((type) => (
            <Stack key={type} gap={6}>
              <h3>{TYPE_LABEL[type]}</h3>
              <div className="ingredients">
                {catalog.list.filter((i) => i.type === type).map((i) => {
                  const out = view?.unavailable.includes(i.id) ?? false;
                  return (
                    <Button
                      key={i.id}
                      variant={out ? "danger" : "secondary"}
                      className={`ingredient-toggle ${out ? "out" : ""}`}
                      onClick={() => act(() => api.availability(i.id, out))}
                    >
                      <span>{i.name}</span>
                      {out ? <Badge tone="danger">out</Badge> : null}
                    </Button>
                  );
                })}
              </div>
            </Stack>
          ))}
        </Stack>

        <Drawer open={feedbackOpen} onClose={() => setFeedbackOpen(false)} title="Feedback">
          <FeedbackList feedback={view?.feedback ?? []} onDecide={(id, decision) => act(() => api.decideFeedback(id, decision))} />
        </Drawer>
      </div>
    </CatalogProvider>
  );
}

function PrinterBadge({ printer, now }: { printer: BarView["printer"]; now: number }) {
  // Never heard from a bridge: printing isn't set up, so say nothing.
  if (!printer) return null;
  if (now - printer.at > PRINTER_SILENT_MS) return <Badge tone="danger">Printer bridge offline</Badge>;
  if (!printer.ok) return <Badge tone="danger">Printer error</Badge>;
  if (printer.warning) return <Badge tone="warn">{printer.message}</Badge>;
  return <Badge tone="ok">Printer ready{printer.pending ? ` · ${printer.pending} printing` : ""}</Badge>;
}
