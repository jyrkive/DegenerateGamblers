## Game API

```ts
// State globals: read-only, always the latest settled state, null when they do not apply now. Their objects are
// frozen. A method called on an object read before the last action throws StaleState.
type Phase = "title" | "deck_selection" | "encounter" | "encounter_choice" | "event_choice" | "reward" | "room_choice"
  | "event" | "land_card_choice" | "run_won" | "run_lost";
declare const phase: Phase;
declare const prompt: string | null;
declare const dialogue: string | null;
declare const event_state: Record<string, unknown> | null;
declare const actions: { id: string; label: string }[];
declare const options: Option[] | null;
declare const shown_cards: { label: string; cards: VisibleCard[] }[] | null;
// times_taken counts past runs and this one; null for card and foe offers.
declare const offers: { kind: "card" | "chip" | "charm" | "floor" | "foe"; id: string; name: string; times_taken: number | null }[] | null;
declare const run: { floor: string; encounter_count: number; hp: number; max_hp: number; chips: number; advantage: number; room: Room | null } | null;
declare const deck: VisibleCard[] | null;
declare const relics: Relic[] | null;
declare const charms: Charm[] | null;
declare const player: Side | null;
declare const foe: Foe | null;
declare const hand: VisibleCard[] | null; // the sleeve
declare const play_pile: Card[] | null;
declare const foe_play_pile: Card[] | null;
declare const draw_pile: VisibleCard[] | null; // sorted, not in draw order; null when hidden
declare const foe_draw_pile: VisibleCard[] | null;
declare const discard_pile: VisibleCard[] | null; // most recent first
declare const foe_discard_pile: VisibleCard[] | null;
declare const next_draw: VisibleCard | null; // only when the game shows it
declare const foe_next_draw: VisibleCard | null;
declare const foe_deck: Card[] | null;
declare const play_order_reversed: boolean | null;
declare const moves: Move[]; // this run's actions
declare const rounds: Round[]; // this run's finished rounds

type Card = VisibleCard | HiddenCard;
interface HiddenCard { hidden: true }
interface VisibleCard {
  hidden: false; id: string; name: string; suit: string | null; value: number | null; x: number | null;
  foil: boolean; description: string; flags: string[];
  // Picker options only: where the card is.
  source?: { owner: "player" | "foe"; zone: "play_pile" | "discard_pile" | "hand" | "draw_pile" | "burn_pile" | "deck"; is_origin: boolean };
  play?: Ability; // cards in hand
  exploit?: Ability; // cards with an effect you can trigger in play
}
interface Relic { id: string; name: string; description: string; activate?: Ability }
interface Charm { id: number; name: string; x: number | null; description: string; state?: string; activate?: Ability }
interface Room { id: string; name: string; type: string }
interface TextOption { name: string; description: string; cards?: VisibleCard[] }
type Option = Card | Room | TextOption;
interface Side {
  hp: number; max_hp: number; shield: number; chips: number; score: number | null; max_score: number;
  advantage: number; stood: boolean; busted: boolean | null;
}
interface Foe extends Side { name: string; room_id: string; stands_at: number | null; charms: Charm[] }
interface Move { seq: number; phase: Phase; action_id: string; label: string; log: string[] }
interface Round {
  seq: number; floor: string; foe: string; foe_id: string; encounter: number; round: number;
  max_hp: { you: number; foe: number };
  hits: { busted: boolean; shrouded: boolean }[];
  stands: { score: number | null; max_score: number; shrouded: boolean; sleeve: number; sleeve_access: "none" | "playable" | "buyable" | "locked" }[];
  advantage: { plays: number; foil_plays: number; exploits: number; bargaining: number; chipotle: number; chips_spent: number; hp_spent: number };
  budget: { held: number; gained: number; lost: number; spent: number } | null;
  decisions: number[];
  result: {
    winner: "you" | "foe" | null; damage: number; blackjack: boolean; you_score: number; foe_score: number;
    you_busted: boolean; foe_busted: boolean; spades: number; diamonds: number; hearts: number; everything: number;
    additional: number; multiplier: number;
  } | null;
  damage: { you: { gross: number; recovery: number; net: number }; foe: { gross: number; recovery: number; net: number } };
}

// Actions. Each performs one offered action, waits until the game settles and resolves to the log lines it caused, which the script's output already shows.
// It throws ActionUnavailable when the action is not offered now. One action at a time: await each.
// Action id `name` is `name()`, `name:<i>` is `name(option)`. Renamed: continue → continue_run, switch → switch_pick,
// package:<i> → choose_package(option), deck:<id> → choose_deck(id).
// on_choice answers a picker the action opens, unless the action ended the encounter: return an option or its index
// to choose it, null to go back, undefined to leave the picker open.
interface Picker { prompt: string | null; options: Option[]; shown_cards: { label: string; cards: VisibleCard[] }[] | null; can_go_back: boolean }
type Choice = Option | number | null | undefined;
type OnChoice = (picker: Picker) => Choice | Promise<Choice>;
type Ability = (on_choice?: OnChoice) => Promise<string[]>;
type Action = (on_choice?: OnChoice) => Promise<string[]>;
type PickAction = (option: Option | number, on_choice?: OnChoice) => Promise<string[]>; // number: position in options
type MaybePickAction = (option?: Option | number, on_choice?: OnChoice) => Promise<string[]>;
type ValueAction = (value: number | string, on_choice?: OnChoice) => Promise<string[]>;
declare const hit: Action, stand: Action, back: Action, skip_reward: Action, leave: Action, skip: Action, reroll: Action,
  swap_chip: Action, buy_all: Action, spin: Action, grab: Action, wallet: Action, remove: Action, burn: Action,
  print: Action, damage: Action, open: Action, take: Action, drink_1: Action, drink_2: Action, forfeit: Action,
  roll: Action, sticker: Action, setup: Action, sell: Action, jiggle: Action, stay: Action, switch_pick: Action,
  replay: Action, left: Action, right: Action, new_game: Action, continue_run: Action, confirm_deck: Action,
  random_deck: Action, confirm_draft: Action, main_menu: Action, try_again: Action, rejoice: Action, grieve: Action;
declare const choose: PickAction, room: PickAction, reward: PickAction, land: PickAction, event: PickAction,
  relic: PickAction, charm: PickAction, pick: PickAction, choose_package: PickAction, ask: PickAction,
  want: PickAction, draft: PickAction;
declare const buy: MaybePickAction, flip: MaybePickAction; // no argument: the action without an index
declare const select: ValueAction, swap: ValueAction, experiment: ValueAction, launch: ValueAction,
  difficulty: ValueAction, choose_deck: ValueAction;
declare function act(id: string, on_choice?: OnChoice): Promise<string[]>; // any id in actions

declare class ActionUnavailable extends Error {} // not offered now; says why when the state shows it
declare class StaleState extends Error {}
declare class RunOver extends Error {}
declare class RunStopped extends Error {}

// A fresh read for real-time events. It may be unsettled and does not change the globals.
declare function observe(): Promise<{
  settled: boolean; seq: number; phase: string; event_state: Record<string, unknown> | null; dialogue: string | null;
  realtime: { elapsed_ms: number; values: Record<string, unknown>; history?: unknown[] } | null;
}>;
declare function sleep(ms: number): Promise<void>; // capped
// Says a line as Max: generates its voice with OmniVoice and shows the line on the stream; resolves when both are ready.
// `emotion` is an id from the Max emotions list. Text may hold OmniVoice tags like [laughter] (stripped on screen).
// An unknown emotion, empty text, or text that is only tags throws RangeError.
declare function speak(text: string, emotion: string): Promise<void>;
declare const console: {
  log(...values: unknown[]): void; info(...values: unknown[]): void; warn(...values: unknown[]): void;
  error(...values: unknown[]): void; debug(...values: unknown[]): void;
};

type Condition = {
  kind: "always" | "floor_offered" | "foe_offered" | "foe_playing" | "card_offered" | "card_owned" | "card_in_foe_deck"
    | "chip_offered" | "chip_owned" | "charm_offered" | "charm_owned" | "charm_foe_owned";
  id: string | null;
};
// Applied at once; each throws on an error.
declare const memory: {
  save(path: string, title: string, text: string, conditions?: Condition[]): void;
  edit(path: string, old_text: string, new_text: string): void;
  conditions(path: string, change: { add?: Condition[]; remove?: Condition[] }): void;
  delete(path: string): void;
  link(path: string, target: string): void;
  load(path: string): { path: string; title: string; text: string; conditions: Condition[]; children: { path: string; title: string; link?: string }[] };
  list(path: string, pattern?: string): { path: string; title: string; conditions: Condition[]; link?: string }[]; // link: the path it points to
};
// Your stored top-level declarations.
declare const env: {
  list(): { name: string; kind: "data" | "function" | "class"; bytes: number; broken: boolean; updated_at: string }[];
  forget(name: string): boolean;
};
```
