import { useEffect, useRef, useState } from "react";
import type { Order } from "@sloptail/shared";
import { Badge, Banner, Button, Card, ProposalCard, Spinner, Stack } from "@sloptail/ui";
import { api } from "../api.ts";

const POLL_MS = 3000;
/** After pickup, still check now and then: the bar may undo a mis-tapped "Picked up". */
const COLLECTED_POLL_MS = 10000;

/**
 * After submitting: poll the order until it's ready, then make a fuss. Keep
 * polling while it's ready, in case the bar marks it picked up first.
 * Polling rather than push: phones lock, iOS web push needs a PWA install,
 * and the bar screen shows who's ready anyway.
 */
export function Tracking({
  orderId,
  userId,
  onDone,
  onReorder,
}: {
  orderId: string;
  userId: string;
  onDone: (keepPrefs: boolean) => void;
  /** Same drink again. */
  onReorder: (order: Order) => void;
}) {
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [collecting, setCollecting] = useState(false);
  const announced = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const o = await api.order(orderId);
        if (cancelled) return;
        setOrder(o);
        setError(null);
        if (o.status === "queued" || o.status === "making" || o.status === "ready") timer = setTimeout(tick, POLL_MS);
        else if (o.status === "collected") timer = setTimeout(tick, COLLECTED_POLL_MS);
      } catch (e) {
        if (cancelled) return;
        setError((e as Error).message);
        timer = setTimeout(tick, POLL_MS * 2);
      }
    };
    void tick();
    const onVisible = () => document.visibilityState === "visible" && void tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [orderId]);

  // The ticket is out of the printer: that's the guest's cue to go and get it.
  useEffect(() => {
    if (order?.status === "collected" && !announced.current) {
      announced.current = true;
      try {
        navigator.vibrate?.([200, 100, 200]);
      } catch {
        /* not supported */
      }
      document.title = `🍸 ${order.proposal.name}: ticket printed`;
    }
  }, [order]);

  if (!order) return error ? <Banner tone="danger">{error}</Banner> : <Spinner label="Finding your order…" />;

  const name = order.proposal.name;

  // The guest, not the bar, says when it's been picked up: that clears it off the room screen.
  const collect = async () => {
    setCollecting(true);
    try {
      setOrder(await api.collect(order.id, userId));
      setError(null);
    } catch (e) {
      // Most likely the bar already marked it picked up: show where it really is.
      const latest = await api.order(order.id).catch(() => null);
      if (latest && latest.status !== "ready") {
        setOrder(latest);
        setError(null);
      } else setError((e as Error).message);
    } finally {
      setCollecting(false);
    }
  };

  if (order.status === "ready") {
    return (
      <Stack gap={16}>
        <Card tone="ok" className="ready-card stack">
          <p className="muted">Ready at the bar</p>
          <div className="big-name">{order.userName}</div>
          <h1>{name}</h1>
        </Card>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <Button size="lg" loading={collecting} onClick={collect}>
          I've picked it up
        </Button>
      </Stack>
    );
  }

  if (order.status === "collected") {
    return (
      <Stack gap={16}>
        <Card tone="ok" className="ready-card stack">
          <p className="muted">Your ticket is printed</p>
          <h1>Head to the basement, find your drink ticket, and head to the bar.</h1>
          <div className="big-name">{name}</div>
          <p className="muted">Ticket #{order.id}, for {order.userName}</p>
        </Card>
        <Button size="lg" onClick={() => onReorder(order)}>
          Another!
        </Button>
        <Button variant="secondary" onClick={() => onDone(true)}>
          Make me something new
        </Button>
      </Stack>
    );
  }

  if (order.status === "cancelled") {
    return (
      <Stack gap={16}>
        <Banner tone="warn">
          Sorry, the bar had to cancel your {name}{order.cancelReason ? `: ${order.cancelReason}` : ""}.
        </Banner>
        <Button size="lg" onClick={() => onDone(true)}>
          Try again
        </Button>
      </Stack>
    );
  }

  return (
    <Stack gap={16}>
      <Card className="stack">
        <div className="row between">
          <h2>{name}</h2>
          <Badge tone="accent">printing</Badge>
        </div>
        <Spinner label="Printing your ticket… stay put, we'll tell you when to go and get it." />
        {error ? <p className="small muted">Connection wobble, retrying…</p> : null}
      </Card>
      <details>
        <summary className="muted small">Recipe</summary>
        <div style={{ marginTop: 12 }}>
          <ProposalCard proposal={order.proposal} />
        </div>
      </details>
    </Stack>
  );
}
