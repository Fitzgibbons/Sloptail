import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { Adventurousness, Level, Order, Proposal, Strength, UserRequest } from "@sloptail/shared";
import { classicsFor, DEFAULT_CATALOG, makeCatalog, nextLine, type Sequels } from "@sloptail/shared";
import {
  Banner,
  Button,
  Card,
  CatalogProvider,
  Choice,
  Drawer,
  ProposalCard,
  Spinner,
  Stack,
  Steps,
  Suggestions,
  TextArea,
  TextField,
} from "@sloptail/ui";
import { api, ApiError, type NamedGuest } from "../api.ts";
import {
  loadActiveOrder,
  loadLastRequest,
  loadLastIdea,
  loadUser,
  saveActiveOrder,
  saveLastRequest,
  saveLastIdea,
  saveUser,
} from "../storage.ts";
import { reloadOnDeploy } from "../reloadOnDeploy.ts";
import { FeedbackForm } from "./FeedbackForm.tsx";
import { PastOrders } from "./PastOrders.tsx";
import { Tracking } from "./Tracking.tsx";

// ---------------------------------------------------------------------------
// Wizard state
// ---------------------------------------------------------------------------

type Step =
  | "name"
  | "kind"
  | "strength"
  | "adventure"
  | "disclaimer"
  | "prompt"
  | "classics"
  | "loading"
  | "proposal"
  | "tracking"
  | "same";

type Kind = "cocktail" | "mocktail";

interface State {
  step: Step;
  name: string;
  kind?: Kind;
  strength?: Strength;
  adventurousness?: Adventurousness;
  prompt: string;
  sweetness?: Level;
  acidity?: Level;
  proposal?: Proposal;
  /** Drinks the model has offered this visit, newest first, so the next one can be different. */
  seen: Proposal[];
  /** The prompt the current proposal was generated from, shown as its subtitle. */
  proposalPrompt?: string;
  /** "Closest the bar can do: sweeter than you asked for." */
  proposalNote?: string | undefined;
  error?: string;
  orderId?: string;
  /** Other guests who ordered under the name just typed: "same abi who ordered X?" */
  sameName?: NamedGuest[];
  /** Goes up with each new drink; prompt ideas are picked once per drink. */
  drink: number;
}

type Action =
  | { type: "go"; step: Step }
  | { type: "name"; name: string }
  | { type: "kind"; kind: Kind }
  | { type: "strength"; strength: Strength }
  | { type: "adventure"; adventurousness: Adventurousness }
  | { type: "prompt"; prompt: string }
  | { type: "flavour"; key: "sweetness" | "acidity"; level: Level }
  | { type: "proposal"; proposal: Proposal; prompt: string; generated?: boolean; note?: string | undefined }
  | { type: "error"; error: string }
  | { type: "submitted"; orderId: string }
  | { type: "sameName"; guests: NamedGuest[] }
  | { type: "reorder"; order: Order }
  | { type: "reset"; keepPrefs: boolean };

function kindOf(strength: Strength | undefined): Kind | undefined {
  if (!strength) return undefined;
  return strength === "zero" || strength === "trace" ? "mocktail" : "cocktail";
}

function reducer(s: State, a: Action): State {
  switch (a.type) {
    case "go":
      return { ...s, step: a.step, error: undefined };
    case "name":
      return { ...s, name: a.name };
    case "kind":
      return { ...s, kind: a.kind, strength: kindOf(s.strength) === a.kind ? s.strength : undefined, step: "strength" };
    case "strength":
      return { ...s, strength: a.strength, step: "adventure" };
    case "adventure":
      return {
        ...s,
        adventurousness: a.adventurousness,
        step: a.adventurousness === 1 ? "classics" : a.adventurousness === 3 ? "disclaimer" : "prompt",
      };
    case "prompt":
      return { ...s, prompt: a.prompt };
    case "flavour":
      // Tapping the selected level again clears it: the dials are optional.
      return { ...s, [a.key]: s[a.key] === a.level ? undefined : a.level };
    case "proposal":
      return {
        ...s,
        proposal: a.proposal,
        proposalPrompt: a.prompt,
        proposalNote: a.note,
        seen: a.generated ? [a.proposal, ...s.seen].slice(0, 5) : s.seen,
        step: "proposal",
        error: undefined,
      };
    case "error":
      return { ...s, error: a.error, step: s.proposal ? "proposal" : "prompt" };
    case "sameName":
      return { ...s, sameName: a.guests, step: "same" };
    case "submitted":
      return { ...s, orderId: a.orderId, step: "tracking" };
    case "reorder":
      return {
        ...s,
        kind: kindOf(a.order.request.strength),
        strength: a.order.request.strength,
        adventurousness: a.order.request.adventurousness,
        prompt: a.order.request.prompt,
        sweetness: a.order.request.sweetness,
        acidity: a.order.request.acidity,
        proposal: a.order.proposal,
        proposalPrompt: a.order.request.prompt,
        step: "proposal",
        error: undefined,
      };
    case "reset":
      // Back to cocktail/mocktail every time; kept prefs just come pre-selected.
      return {
        step: "kind",
        name: s.name,
        ...(a.keepPrefs ? { kind: s.kind, strength: s.strength, adventurousness: s.adventurousness } : {}),
        prompt: "",
        seen: s.seen,
        drink: s.drink + 1,
      };
  }
}

function initialState(): State {
  const user = loadUser();
  const last = loadLastRequest();
  const active = loadActiveOrder();
  const prefs = last ? { kind: kindOf(last.strength), strength: last.strength, adventurousness: last.adventurousness } : {};
  if (active) return { step: "tracking", name: user.name, prompt: "", seen: [], drink: 0, orderId: active, ...prefs };
  return { step: user.name ? "kind" : "name", name: user.name, prompt: "", seen: [], drink: 0, ...prefs };
}

const STEP_ORDER: Step[] = ["name", "kind", "strength", "adventure", "prompt", "proposal"];

/**
 * Tappable prompt ideas: one party moment plus two from the other list,
 * picked at random per visit. None of them names an ingredient, so they work
 * whatever the bar has.
 */
const PARTY_IDEAS = [
  "The last slice of pizza nobody will take",
  "A group photo where everyone is blinking",
  "Dancing in the kitchen",
  "Karaoke confidence",
  "One more song",
  "Okay, one more song after that",
  "Board game night getting heated",
  "A toast that goes on slightly too long",
  "Saying goodbye for forty minutes at the door",
  "The fancy glasses we never use",
  "Snacks for dinner",
  "The dog under the table, hoping",
  "Finding money in an old coat",
  "Whoever took over the playlist",
  "Mystery leftovers",
  "Arriving fashionably late",
  "The good scissors",
];

const OTHER_IDEAS = [
  "Cat sleeping in the sun",
  "Hiking through a pine forest",
  "Thinking about the Roman Empire",
  "Airport at 6am",
  "Rain on a tin roof",
  "An extremely juicy pear",
  "Waiting for a train that isn't coming",
  "Brushing your teeth in the shower",
  "Gas station at midnight",
  "Wet dog",
  "IKEA on a Saturday",
  "A stranger's wedding",
  "Canned peaches",
  "Trying to play the piano for the first time since high school",
  "Laundry day",
  "Thriving houseplant",
  "Christmas in summer",
  "Lemurs in space",
  "Sitting in bed with a good book. It's raining outside",
  "According to all known laws of aviation, there is no way that a bee should be able to fly",
  "Wedding dancefloor at 1am",
  "A very confident pigeon",
  "Dentist's waiting room",
  "New book smell",
  "Slowly walking away from an explosion without turning around",
  "A seagull that has just stolen a french fry",
  "Saying \"you too\" when the waiter says enjoy your meal",
  "A shopping cart with one bad wheel",
  "A belligerent swan",
  "A cookie tin that turns out to be full of sewing stuff",
  "Snow day",
  "Fresh sheets",
  "A sweater straight from the dryer",
  "Fireworks from far away",
  "Grandma's candy dish",
];

function shuffle<T>(arr: readonly T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

/** Delayed gratification: the encore is the party idea on the drink after "One more song", and only then. */
const IDEA_SEQUELS: Sequels = { "One more song": "Okay, one more song after that" };

/** Each drink's party idea follows on from the last drink's (remembered on the phone). */
function pickIdeas(): string[] {
  const party = nextLine(loadLastIdea(), PARTY_IDEAS, IDEA_SEQUELS);
  saveLastIdea(party);
  return shuffle([party, ...shuffle(OTHER_IDEAS).slice(0, 2)]);
}

const LOADING_LINES = [
  "Arguing with the bitters…",
  "Rebalancing the sour…",
  "Checking what we haven't run out of…",
  "Naming things is hard…",
  "Counting ice cubes…",
  "Asking the limes for their opinion…",
  "Tasting it first, for safety…",
  "Tasting it again, to be sure…",
  "Shaking things up (not literally, we don't own a shaker)…",
  "Giving the weird ingredients a pep talk…",
  "Inventing a backstory for your drink…",
  "Looking for a clean glass…",
  "Doing a little flourish nobody will see…",
  "Polishing the tiny umbrella we don't have…",
  "Pretending this was the plan all along…",
  "Open to feedback… (leave some under My drinks!)",
  "Queuing an extra one for the bartender (they deserve it)…",
  "Checking whether we need to cut you off…",
];

const LOADING_SEQUELS: Sequels = { "Tasting it first, for safety…": "Tasting it again, to be sure…" };
const LOADING_EVERY_MS = 3500;
/** Last line shown, across waits, so a set-up's punchline lands even if the next wait is a new request. */
let lastLoadingLine: string | undefined;

/** The spinner's caption: a new line every few seconds while the bartender-bot thinks. */
function LoadingLine() {
  const [line, setLine] = useState(() => (lastLoadingLine = nextLine(lastLoadingLine, LOADING_LINES, LOADING_SEQUELS)));
  useEffect(() => {
    const t = setInterval(() => setLine((lastLoadingLine = nextLine(lastLoadingLine, LOADING_LINES, LOADING_SEQUELS))), LOADING_EVERY_MS);
    return () => clearInterval(t);
  }, []);
  return <Spinner label={line} />;
}

// ---------------------------------------------------------------------------

export function UserApp() {
  const [s, dispatch] = useReducer(reducer, undefined, initialState);
  // Pick up deploys too, but only where a reload loses nothing: waiting on a
  // drink (the active order is saved) or before choosing anything.
  const step = useRef(s.step);
  step.current = s.step;
  useEffect(() => reloadOnDeploy(() => step.current === "tracking" || step.current === "name" || step.current === "kind"), []);
  const [drawer, setDrawer] = useState(false);
  // Picked when the prompt step is first shown for each drink, so a guest who never sees them doesn't use up the roll.
  const [ideas, setIdeas] = useState<{ drink: number; list: string[] } | null>(null);
  useEffect(() => {
    if (s.step === "prompt" && ideas?.drink !== s.drink) setIdeas({ drink: s.drink, list: pickIdeas() });
  }, [s.step, s.drink, ideas]);
  const user = loadUser();
  const [catalog, setCatalog] = useState(DEFAULT_CATALOG);
  /** False when the bar has turned mocktails off: the cocktail-or-mocktail step is skipped. */
  const [mocktails, setMocktails] = useState(true);
  /** What the bar has run out of, as of the last look. */
  const [unavailable, setUnavailable] = useState<string[]>([]);
  // Looked up again whenever a drink is about to be ordered or the past drinks are opened:
  // a drink ordered earlier may use something that has since run out.
  useEffect(() => {
    api
      .catalog()
      .then((r) => {
        setCatalog(makeCatalog(r.catalog));
        setMocktails(r.mocktails ?? true);
        setUnavailable(r.unavailable ?? []);
      })
      .catch(() => {});
  }, [s.step === "proposal", drawer]);
  /** Names of anything in this recipe the bar can't pour right now. */
  const missingFrom = (p: Proposal): string[] =>
    p.recipe.filter((r) => unavailable.includes(r.ingredient) || !catalog.byId.has(r.ingredient)).map((r) => catalog.byId.get(r.ingredient)?.name ?? r.ingredient.replaceAll("-", " "));

  // With mocktails off there's nothing to choose at the kind step: go straight on as a cocktail.
  useEffect(() => {
    if (!mocktails && s.step === "kind") dispatch({ type: "kind", kind: "cocktail" });
  }, [mocktails, s.step]);

  const request = (): UserRequest | null =>
    s.strength && s.adventurousness
      ? { strength: s.strength, adventurousness: s.adventurousness, prompt: s.prompt, sweetness: s.sweetness, acidity: s.acidity }
      : null;

  const generate = useCallback(async () => {
    const req = request();
    if (!req) return;
    saveLastRequest(req);
    dispatch({ type: "go", step: "loading" });
    try {
      const { proposal, note } = await api.propose({ userId: user.userId, userName: s.name, request: req, seen: s.seen });
      dispatch({ type: "proposal", proposal, prompt: req.prompt, generated: true, note });
    } catch (e) {
      dispatch({ type: "error", error: (e as Error).message });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.strength, s.adventurousness, s.prompt, s.sweetness, s.acidity, s.seen, s.name, user.userId]);

  const tweak = async (text: string) => {
    const req = request();
    if (!req || !s.proposal) return;
    dispatch({ type: "go", step: "loading" });
    try {
      const { proposal, note } = await api.edit({ userId: user.userId, request: req, proposal: s.proposal, tweak: text });
      dispatch({ type: "proposal", proposal, prompt: s.proposalPrompt ?? req.prompt, note });
    } catch (e) {
      dispatch({ type: "error", error: (e as Error).message });
    }
  };

  const submit = async () => {
    const req = request();
    if (!req || !s.proposal) return;
    try {
      const order = await api.submit({ userId: user.userId, userName: s.name, request: req, proposal: s.proposal });
      saveActiveOrder(order.id);
      dispatch({ type: "submitted", orderId: order.id });
    } catch (e) {
      const msg = e instanceof ApiError && e.status === 409 ? `${e.message}. Ask for a tweak and we'll swap it out.` : (e as Error).message;
      dispatch({ type: "error", error: msg });
    }
  };

  const stepIndex = STEP_ORDER.indexOf(s.step);

  return (
    <CatalogProvider value={catalog}>
      <div className="page">
        <header className="page-header">
          <span className="brand">Sloptail</span>
          <Button variant="ghost" size="sm" onClick={() => setDrawer(true)}>
            My drinks
          </Button>
        </header>

        {stepIndex >= 0 ? <Steps current={stepIndex + 1} total={STEP_ORDER.length} /> : null}

        {s.error ? <Banner tone="danger">{s.error}</Banner> : null}

        {s.step === "name" && (
          <NameStep
            name={s.name}
            onChange={(name) => dispatch({ type: "name", name })}
            onNext={async () => {
              const name = s.name.trim();
              saveUser({ ...user, name });
              // New phone, cleared storage, different browser: offer to pick their orders back up.
              const guests = await api.guestsNamed(name).catch(() => [] as NamedGuest[]);
              const others = guests.filter((g) => g.userId !== user.userId);
              dispatch(others.length ? { type: "sameName", guests: others } : { type: "go", step: "kind" });
            }}
          />
        )}

        {s.step === "same" && s.sameName && (
          <SameNameStep
            name={s.name.trim()}
            guests={s.sameName}
            onPick={(g) => {
              saveUser({ userId: g.userId, name: s.name.trim() });
              if (g.status === "queued" || g.status === "making" || g.status === "ready") {
                saveActiveOrder(g.orderId);
                dispatch({ type: "submitted", orderId: g.orderId });
              } else {
                dispatch({ type: "go", step: "kind" });
              }
            }}
            onNone={() => dispatch({ type: "go", step: "kind" })}
          />
        )}

        {s.step === "kind" && mocktails && (
          <Stack gap={16}>
            <Choice<Kind>
              value={s.kind}
              onChange={(kind) => dispatch({ type: "kind", kind })}
              options={[
                { value: "cocktail", label: "Cocktail" },
                { value: "mocktail", label: "Mocktail" },
              ]}
            />
            <Button variant="ghost" onClick={() => dispatch({ type: "go", step: "name" })}>
              Not {s.name}?
            </Button>
          </Stack>
        )}

        {s.step === "strength" && (
          <Stack gap={16}>
            <Choice<Strength>
              value={s.strength}
              onChange={(strength) => dispatch({ type: "strength", strength })}
              options={
                s.kind === "mocktail"
                  ? [
                      { value: "zero", label: "Zero alcohol" },
                      { value: "trace", label: "Low alcohol", hint: "(a dash of bitters is fine)" },
                    ]
                  : [
                      { value: "full", label: "Full strength" },
                      { value: "half", label: "Half strength" },
                      { value: "double", label: "Double", hint: "(two drinks' worth of spirit in one glass)" },
                    ]
              }
            />
            <Button variant="ghost" onClick={() => dispatch({ type: "go", step: mocktails ? "kind" : "name" })}>
              {mocktails ? "Back" : `Not ${s.name}?`}
            </Button>
          </Stack>
        )}

        {s.step === "adventure" && (
          <Stack gap={16}>
            <h1>How adventurous are you feeling?</h1>
            <Choice<Adventurousness>
              value={s.adventurousness}
              onChange={(adventurousness) => dispatch({ type: "adventure", adventurousness })}
              options={[
                { value: 1, label: "Not at all" },
                { value: 2, label: "Get creative" },
                { value: 3, label: "Fuck my shit up" },
              ]}
            />
            <Button variant="ghost" onClick={() => dispatch({ type: "go", step: "strength" })}>
              Back
            </Button>
          </Stack>
        )}

        {s.step === "disclaimer" && (
          <Stack gap={16}>
            <Card tone="danger" className="stack">
              <h2>Disclaimer</h2>
              <p>
                We're going maximally weird with this. It'll be drinkable, in the sense that it'll be a liquid in a glass. We're not
                making any further guarantees. That sound ok?
              </p>
            </Card>
            <Button size="lg" onClick={() => dispatch({ type: "go", step: "prompt" })}>
              I accept
            </Button>
            <Button variant="secondary" onClick={() => dispatch({ type: "adventure", adventurousness: 2 })}>
              Back to safety
            </Button>
          </Stack>
        )}

        {s.step === "classics" && s.strength && (
          <Stack gap={16}>
            <h1>The classics</h1>
            <Stack gap={10}>
              {classicsFor(s.strength, catalog).map((c) => (
                <Card key={c.id} flat className="stack" style={{ gap: 6 }}>
                  <div className="row between">
                    <h3>{c.proposal.name}</h3>
                    <Button size="sm" variant="secondary" onClick={() => dispatch({ type: "proposal", proposal: c.proposal, prompt: "a classic" })}>
                      This one
                    </Button>
                  </div>
                  <p className="small muted">{c.proposal.description}</p>
                </Card>
              ))}
            </Stack>
            <Button variant="secondary" onClick={() => dispatch({ type: "adventure", adventurousness: 2 })}>
              Ok, more adventurous than that
            </Button>
          </Stack>
        )}

        {s.step === "prompt" && (
          <Stack gap={16}>
            <h1>What do you feel like?</h1>
            <div className="flavour-dials">
              <FlavourDial label="Sweet" value={s.sweetness} onChange={(level) => dispatch({ type: "flavour", key: "sweetness", level })} />
              <FlavourDial label="Sour" value={s.acidity} onChange={(level) => dispatch({ type: "flavour", key: "acidity", level })} />
            </div>
            <TextArea
              id="prompt"
              aria-label="What do you feel like?"
              placeholder="Free text"
              value={s.prompt}
              onChange={(e) => dispatch({ type: "prompt", prompt: e.target.value })}
              maxLength={500}
            />
            <Suggestions items={ideas?.list ?? []} onPick={(p) => dispatch({ type: "prompt", prompt: p })} />
            <Button size="lg" onClick={generate}>
              Make something up
            </Button>
            <Button variant="ghost" onClick={() => dispatch({ type: "go", step: "adventure" })}>
              Back
            </Button>
          </Stack>
        )}

        {s.step === "loading" && <LoadingLine />}

        {s.step === "proposal" && s.proposal && (
          <ProposalStep
            proposal={s.proposal}
            subtitle={s.proposalPrompt}
            note={s.proposalNote}
            missing={missingFrom(s.proposal)}
            onTweak={tweak}
            onSubmit={submit}
            onRegenerate={generate}
            onBack={() => dispatch({ type: "go", step: s.adventurousness === 1 ? "classics" : "prompt" })}
          />
        )}

        {s.step === "tracking" && s.orderId && (
          <Tracking
            orderId={s.orderId}
            userId={user.userId}
            onDone={(keepPrefs) => {
              saveActiveOrder(null);
              dispatch({ type: "reset", keepPrefs });
            }}
            onReorder={(order) => {
              saveActiveOrder(null);
              dispatch({ type: "reorder", order });
            }}
          />
        )}

        <Drawer open={drawer} onClose={() => setDrawer(false)} title="My drinks">
          <PastOrders
            userId={user.userId}
            missingFrom={missingFrom}
            onReorder={(order) => {
              setDrawer(false);
              saveActiveOrder(null);
              dispatch({ type: "reorder", order });
            }}
            onNew={() => {
              setDrawer(false);
              saveActiveOrder(null);
              dispatch({ type: "reset", keepPrefs: true });
            }}
          />
          <FeedbackForm userId={user.userId} userName={s.name || user.name} context={s.step} />
        </Drawer>
      </div>
    </CatalogProvider>
  );
}

/** Optional low/med/high picker. Tap the selected one again to clear it. */
function FlavourDial({ label, value, onChange }: { label: string; value: Level | undefined; onChange: (l: Level) => void }) {
  return (
    <div className="flavour-dial">
      <span className="muted">{label}</span>
      <Choice<Level>
        inline
        name={label}
        value={value}
        onChange={onChange}
        options={[
          { value: "low", label: "Low" },
          { value: "medium", label: "Med" },
          { value: "high", label: "High" },
        ]}
      />
    </div>
  );
}

function SameNameStep({
  name,
  guests,
  onPick,
  onNone,
}: {
  name: string;
  guests: NamedGuest[];
  onPick: (g: NamedGuest) => void;
  onNone: () => void;
}) {
  if (guests.length === 1) {
    const g = guests[0]!;
    return (
      <Stack gap={16}>
        <h1>
          Same {name} who ordered {g.drink}?
        </h1>
        <Button size="lg" onClick={() => onPick(g)}>
          Yes, that's me
        </Button>
        <Button variant="secondary" onClick={onNone}>
          No, different {name}
        </Button>
      </Stack>
    );
  }
  return (
    <Stack gap={16}>
      <h1>Which {name} are you?</h1>
      {guests.map((g) => (
        <Button key={g.userId} variant="secondary" onClick={() => onPick(g)}>
          The one who ordered {g.drink}
        </Button>
      ))}
      <Button variant="ghost" onClick={onNone}>
        None of these
      </Button>
    </Stack>
  );
}

function NameStep({ name, onChange, onNext }: { name: string; onChange: (n: string) => void; onNext: () => void }) {
  const ok = name.trim().length > 0;
  return (
    <form
      className="stack name-step"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onNext();
      }}
    >
      <TextField
        id="name"
        label="What's your name?"
        value={name}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="given-name"
        autoFocus
        maxLength={40}
        placeholder="Name"
        style={{ textAlign: "center", fontSize: "1.25rem", minHeight: 56 }}
      />
      <Button type="submit" size="lg" block disabled={!ok} aria-label="Next" style={{ fontSize: "1.4rem" }}>
        →
      </Button>
    </form>
  );
}

/** "gin", "gin and tonic", "gin, tonic and lime". */
function listOf(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function ProposalStep({
  proposal,
  subtitle,
  note,
  missing,
  onTweak,
  onSubmit,
  onRegenerate,
  onBack,
}: {
  proposal: Proposal;
  subtitle?: string | undefined;
  note?: string | undefined;
  /** Ingredients in this drink the bar has run out of. */
  missing: string[];
  onTweak: (t: string) => void;
  onSubmit: () => void;
  onRegenerate: () => void;
  onBack: () => void;
}) {
  const [tweak, setTweak] = useState("");
  const [submitting, setSubmitting] = useState(false);
  return (
    <Stack gap={16}>
      <ProposalCard proposal={proposal} subtitle={subtitle} />
      {note ? <p className="small muted">{note}</p> : null}
      {missing.length ? (
        <>
          <Banner tone="warn">
            The bar has run out of {listOf(missing)}, so this can't be made as it is.
          </Banner>
          <Button
            size="lg"
            onClick={() =>
              onTweak(`The bar has run out of ${listOf(missing)}. Redesign this drink without ${missing.length > 1 ? "them" : "it"}, keeping it as close to the original as you can.`)
            }
          >
            Redesign it without {listOf(missing)}
          </Button>
        </>
      ) : null}
      <Button
        size="lg"
        disabled={missing.length > 0}
        loading={submitting}
        onClick={() => {
          setSubmitting(true);
          Promise.resolve(onSubmit()).finally(() => setSubmitting(false));
        }}
      >
        Order it
      </Button>
      <Card flat className="stack">
        <TextArea
          id="tweak"
          aria-label="Ask for a change"
          value={tweak}
          onChange={(e) => setTweak(e.target.value)}
          placeholder="Ask for a change"
          maxLength={500}
          rows={2}
        />
        <div className="row">
          <Button variant="secondary" disabled={!tweak.trim()} onClick={() => onTweak(tweak)}>
            Tweak it
          </Button>
          <Button variant="ghost" onClick={onRegenerate}>
            Try again
          </Button>
        </div>
      </Card>
      <Button variant="ghost" onClick={onBack}>
        Back
      </Button>
    </Stack>
  );
}
