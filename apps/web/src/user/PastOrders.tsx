import { useEffect, useState } from "react";
import type { Order, Proposal } from "@sloptail/shared";
import { Badge, Button, Card, RecipeList, Spinner, Stack } from "@sloptail/ui";
import { api } from "../api.ts";

const TONE: Record<Order["status"], "accent" | "ok" | "warn" | "danger" | undefined> = {
  queued: undefined,
  making: "accent",
  ready: "ok",
  collected: undefined,
  cancelled: "danger",
};

export function PastOrders({
  userId,
  missingFrom,
  onReorder,
  onNew,
}: {
  userId: string;
  /** Names of anything in a drink the bar has run out of. */
  missingFrom: (p: Proposal) => string[];
  onReorder: (o: Order) => void;
  onNew: () => void;
}) {
  const [orders, setOrders] = useState<Order[] | null>(null);
  useEffect(() => {
    api.userOrders(userId).then(setOrders).catch(() => setOrders([]));
  }, [userId]);

  return (
    <Stack gap={12}>
      <Button block onClick={onNew}>
        New order
      </Button>
      {orders === null ? (
        <Spinner />
      ) : orders.length === 0 ? (
        <p className="muted">Nothing yet.</p>
      ) : (
        orders.map((o) => {
          const missing = missingFrom(o.proposal);
          return (
          <Card key={o.id} flat className="stack" style={{ gap: 8 }}>
            <div className="row between">
              <h3>{o.proposal.name}</h3>
              <Badge tone={TONE[o.status]}>{o.status}</Badge>
            </div>
            {o.request.prompt ? <p className="small muted">“{o.request.prompt}”</p> : null}
            <RecipeList recipe={o.proposal.recipe} compact />
            {missing.length ? <p className="small"><Badge tone="warn">Out of {missing.join(", ")}</Badge></p> : null}
            <Button size="sm" variant="secondary" onClick={() => onReorder(o)}>
              {missing.length ? "Again, with a substitute" : "Again"}
            </Button>
          </Card>
          );
        })
      )}
    </Stack>
  );
}
