# D&DG Harness architecture

The harness lets an AI agent play *Dungeons & Degenerate Gamblers* (Godot 4.6.3, game v2.0.7) through JSON only.

```
┌──────────── game process (DnDG_64.exe) ────────────┐        ┌──────────── harness process (Node, TypeScript) ───────────┐
│ unmodified game scripts (from DnDG_64.pck)         │        │ Launcher ─ spawns the game, waits for the bridge           │
│   MacroController / GameController / ChoiceUI / …  │        │ BridgeClient ─ NDJSON request/response over TCP            │
│ HarnessBridge autoload (bridge/*.gd, this repo)    │◄──TCP──►│ CLI / smoke runner / agent loop (OpenRouter or DeepSeek)  │
│   observes live state, performs actions            │ NDJSON │ protocol types + runtime validation (src/protocol)        │
└────────────────────────────────────────────────────┘        └───────────────────────────────────────────────────────────┘
```

The real game is the only source of truth. There is no replica of the game logic.

Reverse-engineering notes: `E:\DegenerateGamblers\Notes\architecture.md`. Decompiled game: `E:\DegenerateGamblers\Decompiled`. Both are outside the repo, and decompiled game code must never be copied into it.

## 1. Repository layout

```
bridge/                  GDScript mod, loaded by absolute path from override.cfg
  Bridge.gd              autoload: TCP server, NDJSON framing, request dispatch, settle loop, act, frames
  Observer.gd            phase detection, run and encounter state (read-only)
  Views.gd               card, charm and relic views
  GameLog.gd             per-frame diffs into game log entries (§5.5 E)
  handlers/              one handler per core phase (§4)
    events/              one handler per event, named after the event script
src/
  protocol/              TS types and zod schemas for every message (single source of truth for the schema)
  bridge-client/         BridgeClient: connect, send, correlate responses, timeouts, frame events
  launcher/              launch-dir preparation, override.cfg, profiles, spawning, exit codes, script-error check
  cli/                   developer CLI: launch (REPL), smoke, event-test, agent, view
  agent/                 agent loop: prompt building, answer parsing, run artifacts (§5.1)
  chat/                  provider-neutral chat types, the stub model and shared transport helpers
  openrouter/            OpenRouter chat-completions client over fetch
  deepseek/              DeepSeek chat-completions client over fetch (§5.6)
  viewer/                live viewer and replay server (§5.2-5.4); web/ is the browser page
config/agent.json        agent loop configuration, the default (§5.1)
config/agent.openrouter.json  the OpenRouter variant of the same configuration
config/agent.memtest.json     the DeepSeek variant, for scratch runs (§5.6)
prompts/                 system prompt, game primer and summary prompt for the agent
scripts/launch.ps1       agent run with the viewer opened in a browser
docs/                    this document
output/                  logs and run artifacts (git-ignored, ESLint-ignored)
```

## 2. Launching

The install dir (`E:\SteamLibrary\steamapps\common\Dungeons & Degenerate Gamblers`) is never modified. The launcher prepares a **launch dir** (default `E:\DegenerateGamblers\Launch`):

- **Game files:** hardlinks to `DnDG_64.exe`, `DnDG_64.pck` and `steam_api64.dll` in the install dir. The launcher recreates a link if its size or mtime differs from the install file, for example after a game update. It may only delete files in the launch dir that it manages.
- **override.cfg,** rewritten on every launch:

  ```
  config_version=5

  [application]

  config/use_custom_user_dir=true
  config/custom_user_dir_name="DnDG_harness_<profile>"

  [autoload]

  HarnessBridge="*<absolute repo path, forward slashes>/bridge/Bridge.gd"
  ```

  `<profile>` defaults to `default`. Each profile is an isolated save and meta-progression (`%APPDATA%\DnDG_harness_<profile>`) and starts with zero unlocks. The user's real save (`%APPDATA%\Godot\app_userdata\Dungeons & Degenerate Gamblers`) is never read or written.
- **Command line:**

  ```
  DnDG_64.exe [--windowed] [--headless] [--time-scale <f>] -- --harness-port=<port>
  ```

  Engine args go before `--` and bridge args after it. The bridge reads its args from `OS.get_cmdline_user_args()`. The launcher picks a free port.
- **Steam:** the Steam client must be running. Achievements are allowed, so the bridge does not suppress Steam calls.
- **After spawning:**
  - The launcher redirects the game's stdout and stderr to `output/logs/game-<timestamp>.log`.
  - It retries the TCP connection until it succeeds or a timeout expires (default 60 s), then calls `hello`.
  - Disposing the launch handle closes the connection and kills the process.

## 3. Protocol (version 1)

- **Transport:** TCP on 127.0.0.1, newline-delimited JSON (one UTF-8 JSON object per line). The bridge accepts one client at a time, and a new connection replaces the old one. Requests are processed strictly in order, and the client sends one request at a time.
- **Messages:**

  ```ts
  type Request  = { id: number; method: string; params?: object };
  type Response = { id: number; ok: true; result: unknown }
                | { id: number; ok: false; error: { code: ErrorCode; message: string; details?: unknown } };
  type ErrorCode = "unknown_method" | "bad_params" | "illegal_action" | "action_rejected" | "timeout" | "internal";
  ```

| method | params | result |
|---|---|---|
| `hello` | – | `{ protocolVersion: 1, bridgeVersion: string, gameVersion: string, godotVersion: string }` |
| `observe` | `{ debug?: boolean }` | `Observation`, taken immediately; it may be unsettled |
| `wait` | `{ timeoutMs?: number }` | `Observation` once settled. On timeout, returns error `timeout` with the last observation in `details`. |
| `act` | `{ actionId: string, timeoutMs?: number }` | `{ observation: Observation, log: LogEntry[] }`. The observation is the next settled decision. |
| `configure` | `{ timeScale?: number, animationSpeed?: number }` | `{ timeScale, animationSpeed }`, the values now in effect |

- **`act` semantics:**
  - If the bridge isn't settled, or `actionId` isn't in the current `decision.actions`, it returns `illegal_action`.
  - Otherwise it executes the action and watches for the decision to change.
  - If nothing changes within a short grace period (default 30 frames), it returns `action_rejected`. Where the game shows an error message, `details` includes that text.
  - Otherwise it waits until the next settled decision, up to `timeoutMs` (default 60 000), and returns it with the log entries collected meanwhile.

- **Dev methods (testing only).** These exist only when the game is launched with the user arg `--harness-dev`. The launcher passes it only with `--dev` on the CLI, and never for agent runs. Without that flag they return `unknown_method`. Their purpose is to reach adapters for live testing that a trivial policy would rarely reach. They are not an agent capability, and the agent loop must never enable them.

  | method | params | effect |
  |---|---|---|
  | `dev_goto_room` | `{ roomId: string }` | Only in phase `room_choice`. It replaces the pending choice with `roomId` exactly as if that room card had been clicked: the cards are cleared and `next_room_chosen` is emitted. Then it behaves like `act`. Unknown ids return `bad_params`. It does not change the floor (`macro_controller.floor_name`), so an event that checks its floor in `_ready` can stall. Known case: ChangeDirection (`vip_area_event_change_direction`) needs the VIP area or casino floor, so it is not testable through this method. |
  | `dev_set_chips` | `{ chips: number }` | Only when settled outside an encounter. It sets the run's chips through the game's own setter. |
  | `dev_add_card` | `{ id: string }` | Only when settled outside an encounter, with a run in progress. It adds the card with that id (e.g. `305`, RSVP) to the run deck through `MacroController.logically_add_card_to_deck`, as the game's own add does. Unknown ids return `bad_params`. `event-test --add-card <id>` (repeatable) calls it at the first room choice (§5.5 E testing). |
  | `dev_add_charm` | `{ id: number }` | Same preconditions as `dev_add_card`. Gives the player the lucky charm with that id (an integral key of `LuckyCharmList.LUCKY_CHARM_DICTIONARY`; e.g. 31 Dark Medal, 51 Broken Mirror). It does what the game's debug charm picker does: append `{ID, X_VAL}` (X_VAL from the dictionary entry) to `macro.player_lucky_charms`, then `macro.lucky_charm_controller.initialise_lucky_charms(macro.player_lucky_charms)`, which rebuilds every charm node (old node references go stale). Collection stats (`MetaProgression`) are not touched. Pickup effects: Broken Mirror (51) runs its real `enact_lucky_charm_taken_effect(macro, charm)` on the new charm node, and the result waits (bounded) for its `lucky_charm_taken_effect_completed` signal before the settled observation, so the run gets the game's own 7 cards "161" and the hidden Card nodes that come with them. The other pickup effects (Black Spot 62 and White Elephant 2 open card pickers, Cereal 40 chains more grants) are skipped, and the result says so in `skippedEffect: true`. Unknown ids, non-integral ids and ids already held return `bad_params` (the game's lookups return the first match, so duplicates would be mis-indexed). `event-test --add-charm <id>` (repeatable) calls it at the first room choice, after any `--add-card`. |
  | `dev_list_rooms` | – | `{ rooms: { id, type, floor }[] }` from `RoomList`, so the test tooling can enumerate event rooms. |

### 3.1 Observation

```ts
interface Observation {
  seq: number;                  // incremented each time a new settled decision is reached
  settled: boolean;
  phase: Phase;
  decision: Decision | null;    // non-null iff settled
  run: RunState | null;         // null outside a run
  encounter: EncounterState | null;
  dialogue: string | null;      // dialogue text currently on screen (plain text), e.g. Interrogation questions
  realtime: RealtimeView | null; // live values that change without agent action (see §4.1); null otherwise
  eventState: Record<string, JsonValue> | null; // slow-changing event state the agent acts on (see §4.1); null otherwise
  debug?: unknown;              // only when observe({debug:true}); never used by the agent
}

interface RealtimeView {
  elapsedMs: number;            // adapter-defined game time: Crypto Bro since the buy, Pachinko since the press (0 when not pulled)
  values: Record<string, JsonValue>;  // live values, e.g. { currentValue, tickCount, ... } or { pullFrame, ball, ... }
  history?: JsonValue[];        // adapter-defined visible history, e.g. the Crypto Bro tick list
}

// eventState differs from realtime: it changes only when the game or the agent acts, so it is not a clock. It is
// read from the event adapter's optional event_state(); adapters without one report null.

type Phase =
  | "boot" | "title" | "deck_selection" | "encounter" | "encounter_choice" | "event_choice" | "reward"
  | "room_choice" | "event" | "land_card_choice" | "run_lost" | "run_won" | "busy" | "unknown";

interface Decision { phase: Phase; prompt: string; actions: LegalAction[] }
interface LegalAction { id: string; label: string }
```

**Action ids.** The id is the stable contract; the label is human-readable text for the agent. Indices refer to arrays in the same observation.

| phase | action ids |
|---|---|
| title | `continue` when a saved run exists (`TitleScreen.show_continue`); otherwise `new_game`. With a save, `new_game` is never offered: the game would abandon the run and record a loss without confirmation. |
| deck_selection | `deck:<deckId>`, `difficulty:<0-4>`, `confirm_deck`, `random_deck`, `back`. High Stakes custom starting-deck draft (`CustomStartingDeck.gd`, same phase): `draft:<i>` (index into the three offered cards; ten picks), then `confirm_draft` once the splayed deck is confirmable. |
| encounter | `hit`, `stand`, `play_hand:<i>` (index into `encounter.player.hand`; free for foil cards, otherwise costs 1 Advantage; conditional cards need their condition), `activate_play:<i>` / `activate_opponent_play:<i>` (into `player.playPile` / `opponentSide.playPile`; a clicked effect costs 1 Advantage, always the human's; needs the effective card's `can_be_clicked`), `activate_charm:<i>` (into `player.luckyCharms`; only charms with a conditional click, e.g. Genie Lamp; no cost; needs a non-empty draw pile; opponent charms are not offered), `activate_relic:<i>` (into `player.relics`, the live relic controller list, §3.1 Offers; only 001 Bargaining Chip, which costs 10 chips, and 002 Chipotle Pepper, which costs its damage in HP; Chipotle is offered at any HP, including lethal). Every encounter action needs the encounter to wait for input with no picker or preview open. The encounter is not ready while a relic effect is still in progress. |
| encounter_choice | `choose:<i>` (index into `decision` choices), `back` if dismissable |
| event_choice | `choose:<i>`, `back` if dismissable. The same `ChoiceController` card picker as `encounter_choice`, but opened outside an encounter as a direct child of MacroController (e.g. the Black Spot / White Elephant pickup effects). One bridge handler serves both phases. Options are read from the controller's on-tree display cards, never from `controller.choices` (off-tree). |
| reward | `reward:<i>`: a shrouded (mystery) card is first revealed for its chip cost (`Reveal the mystery card (costs N chips)`, offered only when chips cover it), then taken with a second `reward:<i>`; masked cards are never named before the reveal. `skip_reward` |
| room_choice | `room:<i>`. Only the selectable cards are offered; the greyed history/future cards are not. Under the High Stakes hidden-room modifier the options are `{ hidden: true }` and the labels say "unknown room". |
| event | `event:<k>` for simple choice events (1-based index into the choice cards). Unique-UI events use the ids below, all with 0-based `<i>` indices into the event's options (`decision.options`). Each event is one handler file in `bridge/handlers/events/`. |
| event (SimpleChoiceEvent, generic) | `event:<k>` offered only when the game would accept the click: not `card_locked`, and the per-event gate in `SimpleChoiceEvent.gd` passes (chip gates use the live cost vars on the event node with `chips >= cost`, the counterfeiter Flip and Sticker use strict `chips > cost`, Increase/Decrease needs a valid deck target, Distract needs a deck card, Reject needs a lucky charm). `leave` whenever the event's `SkipEventButton` or `LeaveButton` is usable (performed through the same button method the game connects). Repeatable events re-present their choices after each pick. |
| event (EventRelicReward) | `relic:<i>` (take the `i`-th relic still offered), `reroll` (only while the reroll button is shown and `chips >= reroll cost`; the relic set is rerolled and the chip cost is paid). No skip. |
| event (EventFortuneTellerOne / Two / Three) | `flip:<i>` while fewer than three cards are flipped (each flip heals and reveals a face-down card; flipped cards are not offered). Once all three are flipped, `pick:<i>` takes card `i` (One and Two add it to the deck, Three steals it). Face-down cards are `{ hidden: true }` in options. |
| event (EventShopStandard / SpecialOnly / Unchosen) | `buy:<i>` (index into the shop's remaining cards, offered only when the price is affordable), `leave` (shop finish button, when shown). |
| event (EventShopRerollable) | `spin` (offered only when shown and `chips >= spin price`), `buy_all` (offered only when shown and `chips >= buy price`), `leave`. |
| event (EventShopCardRemoval, hosted by SimpleChoiceEvent) | `event:<k>` for an unlocked removal tier that the player can pay for with a non-empty deck (tier costs read from the live node), `leave`. |
| event (unique, Batch 2) | Each row is one handler in `bridge/handlers/events/`. Every action is offered only when the game would accept it: the gates are listed per row. Chip gates use the live cost. Strict gates (chips must exceed the cost) are marked. Leave uses the event's own skip or leave button when usable. |
| event (EventSofaSleeper) | `grab`, `wallet`, `remove` (one card each, offered when the card is shown and its button is connected), `leave`. |
| event (EventCollectorHeal) | `burn` (only while `skip` is still usable, since the skip button is disabled as soon as a burn or the skip starts), `skip`. |
| event (EventCardPrinter) | `print` (choice one), `damage` (choice two). |
| event (EventLootBox) | `open` (opens the box for its chip cost; needs chips and no rewards left), `take` (the reward card), `drink_1` / `drink_2` (the healing potions, while clickable), `forfeit` (skip the rest of the rewards), `leave`. |
| event (EventRoulette) | `spin` (chips >= spin cost, a ready spin button, and at least one standard card in the deck), `leave`. |
| event (EventCrownAnchor) | `select:<suit>` (chips >= the symbol cost; not already selected or won), `roll` (at least one symbol selected), `leave`. The win pickers are handled by the shared `choose:<i>` picker. |
| event (EventTradeOffer) | `swap:<1-3>` (one column; once each, while both cards of the column are shown), `leave`. |
| event (EventCounterfeiterFlip) | `flip` (strict: chips > current flip cost, and a card of the chosen kind exists), `leave`. |
| event (EventCounterfeiterSticker) | `sticker` (strict: chips > current sticker cost, and an unstickered deck card exists), `leave`. |
| event (EventRatMaze) | `setup` (opens the experiment panel), `experiment:<1-3>` (each of the three experiment cards, once, while the panel is up), `leave` (only before race preparation starts; the skip handler has no guard of its own). The race has no actions and no realtime payload, so the bridge waits on it as busy. |
| event (EventCryptoBro) | `buy` (PLAYING, the buy card shown and wired, chips >= the coin cost, not yet bought), `sell` (PLAYING, coin held and not yet sold; performed through the sell button's own method), `skip` (PLAYING and skip usable; the skip button hides on buy). |
| event (EventPachinko) | `package:<0-2>` (PLAYING, no package chosen yet, affordable, card still wired; index 3 is the debug-only test package and is never offered), `launch:<k>` (PLAYING, lever ready, a ball in play, no pull in progress; k is one of 6, 12, ..., 66 and is the number of physics frames (1/60 s of game time) to hold the lever before the bridge releases it; the bridge fuzzes k, see §4.1), `jiggle` (a ball in play, lever idle, the game's jiggle gate open), `skip` (PLAYING and skip usable). Tulip pickers use the shared `choose:<i>` / `pick:<i>` picker. |
| event (EventMemory) | `flip:<slot>` (0-based, the card grid's slot order; PLAYING, the card face down and in play, its handler wired, fewer than two cards up, attempts left above zero), `skip` (PLAYING, no card face up, skip usable). |
| event (EventGoFish) | `ask:<i>` (index into the player's hand; PLAYING, no dialogue up, card face up and still wired), `leave` (skip reward usable, no dialogue, and PLAYING or the hand is empty). The opponent's ids and the draw pile are hidden; their counts are in eventState. |
| event (EventMontyHall) | `pick:<i>` (first pick among the three teleporters), `stay` / `switch` (second pick: keep the first teleporter or take the other closed one), `replay` (play-again card, chips >= replay cost), `leave` (before the first pick or on the replay offer, skip usable). The bridge keeps the first pick itself, because the game drops the connections on it. |
| event (EventThreeCardMonte) | `want:<slot>` (slot 0-2, left to right, the face-up card the agent wants; PLAYING, start button usable, chips >= cost; pays and starts the shuffle, and the bridge then picks for the agent, see §4.1), `skip` (PLAYING and skip usable; the label shows the HP cost). There is no agent pick action. |
| event (EventInterrogation) | `left` / `right` (answer option A or B; PLAYING, both option titles set, the button clickable). No skip. The answers are judged from hidden state, so the adapter never reads `correct_button`, `both_correct` or MetaProgression. |
| land_card_choice | `land:<i>` (index into the choosable cards in display order; split-mode history cards that are no longer wired to the handler are not offered) |
| run_lost / run_won | `main_menu`, `try_again` |

**Phases with extra data.** `encounter_choice`, `event_choice`, `reward`, `room_choice`, `event`, `deck_selection` and `land_card_choice` carry the offered options in `decision.options: OptionView[]`. An option is a `CardView`, a room `{ id, name, type }`, or a text choice `{ name, text }`. In `encounter_choice` and `event_choice`, each card option also carries `source: OptionSource | null`. The label gets a matching suffix: `Choose Ace of Hearts (foe's play pile)`, `Choose Dis-Card (this card, your play pile)`.

```ts
// Where the picked card is. The picker shows copies in a fan, and each copy flies out of its source's spot on the
// table, so a human can tell whose card it is. All piles involved are public or viewable (Notes/observation-and-actions.md 2b.10).
interface OptionSource {
  owner: "player" | "opponent";
  zone: "playPile" | "discardPile" | "hand" | "drawPile" | "burnPile" | "deck"; // SideState field names; "deck" = run deck (event_choice)
  isOrigin: boolean;            // the card whose effect opened this picker (e.g. Dis-Card offering itself)
}
```

- `source` is null when the option is not an existing card: created-from-id options, action pickers such as Rules Card or Scratchcard, or a source card found in none of the piles.
- The bridge resolves `controller.choices[position]`, where `position` is the display card's bound index, by identity (`Array.has`) on both sides' `play_pile`, `discard_pile`, `sleeve_pile`, `draw_pile` and `burn_pile`. It never calls Card methods on the source, because draw- and burn-pile cards are off-tree.
- In `event_choice`, card sources are `{ owner: "player", zone: "deck" }`.
- No index within the zone is exposed, because pile order is hidden in the in-game viewers.

**Offers (milestone 9, batch B; spec §5.7).** `decision.offers?: Offer[]` with `Offer = { kind: "card" | "chip" | "charm" | "floor" | "foe"; id: string; name: string }` lists what an action on this screen would add to the run or enter, so memory conditions (§5.7) can key on stable ids. Rulings:

- Only what a human sees on screen. Hidden rooms, shrouded or face-down cards, and random results (Roulette, Taxes, Rat Maze, Card Printer's three random cards, Surrounded's new charm, the Go Fish miss draw) are never listed. Affordability and locks are ignored. Absent or empty means nothing is offered.
- `card` ids are `CardView.id`. `chip` ids are relic ids (`"001"`...). `charm` ids are the lucky charm's integer id as a string. `foe` is the room id of a room option of type `opponent` or `boss` (the same id as `encounter.opponent.roomId`). `floor` is the floor id that `run.floor` will take, mapped from the land card's `card_name`:

  | `card_name` | floor id |
  |---|---|
  | FLOOR_NAME_LOUNGE, VIP_AREA, HEAD_OFFICE, LABORATORY, APATHY, BASEMENT, UNDERGROUND_CASINO, DUNGEON, SURVEILLANCE, ANXIETY, LANDLORDS_OFFICE | the lower-case key without the prefix: `lounge`, `vip_area`, `head_office`, `laboratory`, `apathy`, `basement`, `underground_casino`, `dungeon`, `surveillance`, `anxiety`, `landlords_office` |
  | FLOOR_NAME_UPWARD ("Hope") | `upward` |
  | FLOOR_NAME_DOWNWARD ("Despair") | `downward` |

  Only the land cards the game wires as choosable are listed. Their option ids in `decision.options` stay `"073"` (the card default); `offers` is where the floor is named.
- By handler: `land_card_choice` offers floors, `room_choice` foes, `reward` the revealed cards, the shops (Standard, SpecialOnly, Unchosen, Rerollable) their shown cards, `EventRelicReward` its three chips, `EventLuckyCharmReward` its charms plus the swap's chip (`unique_chip.this_relic_id`, label "Swap your unique chip..."), the Fortune Tellers their face-up cards, `EventGoFish` the cards in the player's hand (a match gives a copy of the asked card), `EventSofaSleeper` the top grabbable card, `EventTradeOffer` the Collector's cards, `EventThreeCardMonte` the face-up cards before the shuffle, `EventMemory` the currently face-up cards, `EventLootBox` the reward card once opened, `EventPachinko` its prize card, `EventCardPrinter` its fixed cards (`259` Misprinted Card, `262` Throwing Card), `EventHaveADrink` `149` (Loyalty Card) and `EventSurrounded` the `random_card_id` its first choice names. `event_choice` pickers offer cards only when the handler can tell the pick adds to the deck (Black Spot, White Elephant, Crown & Anchor wins); a picker that removes, or whose direction is unknown, offers nothing. `encounter_choice` pickers offer nothing: they act on the hand and piles, not the deck.
- Loot Box and Trade Offer text options also carry the `cards` of what they give (§5.5 G), so the agent can read the ids there too.
- **Known gaps (batch B):** `MacroChoice` (Black Spot, White Elephant, Crown & Anchor) offers nothing, because ChoiceController's signals don't say whether a pick adds or removes. Not reached live: Fortune Teller Two and Three (their cards only exist after One in the same run, so a direct `dev_goto_room` stalls), the Pachinko prize, boss `foe` offers, the Lucky Charm swap's chip offer, and Old Block's copied chips (no dev route gives that chip). The game's exit code is 1 in every harness run, because the launcher ends the game with `taskkill /F`; it is not a crash indicator (`beforeDispose: false`).

**Chips during an encounter.** `SideState.relics: RelicView[]` is the side's live relic controller list (`relic_array[i].this_relic_id`), in controller order: the player's list holds the difficulty chip and the starting chip, and with Chip off the Old Block (`012`) the two chips it picked in place of `012` (`run.relics` keeps showing `012`, because the game never updates `macro.player_relics`). The opponent's controller is never initialised, so its list is empty. `activate_relic:<i>` indexes this list (not `run.relics`) during an encounter. The read is guarded with `is_instance_valid`, and Old Block rebuilds the list at the start of each encounter, so nodes are re-read every frame.

**State types:**

```ts
interface CardView {
  id: string; name: string;
  suit: string | null; value: number | null; x: number | null;
  foil: boolean;
  text: string;                 // rendered description (§5.5 H)
  flags: string[];              // e.g. "locked", "marked" (the Yellow Card marked it), "clickable", "distressed", "grimy", "counterfeit"
}
interface HiddenCard { hidden: true }  // face-down or shrouded card: identity not exposed

interface RunState {
  seed: string; floor: string; encounterCount: number;
  hp: number; maxHp: number; chips: number;
  deck: CardView[];             // master deck
  relics: { id: string; name: string; text: string; clickable: boolean }[]; // clickable: 001 or 002 (static capability)
  luckyCharms: { id: number; name: string; x: number | null; text: string }[];
  room: { id: string; name: string; type: string } | null;
}

interface SideState {
  hp: number; maxHp: number; shield: number; chips: number;
  score: number | null;                 // null while the side is moon-shrouded (UI shows "?")
  maxScore: number; advantage: number;
  hand: CardView[];                     // sleeve pile; always empty for the opponent (it has no hand)
  playPile: (CardView | HiddenCard)[];  // HiddenCard when card_shrouded (or persistently face-down)
  discardPile: CardView[];              // sorted like the in-game viewer (see below)
  drawPile: CardView[] | null;          // contents only, sorted like the in-game viewer; null while the viewer is disabled (shroud)
  drawCount: number;
  nextDraw: CardView | null;            // only when foresight reveals draw_pile[0] (DeckDisplay.foresight_active)
  luckyCharms: { id: number; name: string; x: number | null; text: string; clickable: boolean }[];
  relics: { id: string; name: string; text: string; clickable: boolean }[]; // live relic controller list; empty for the opponent
  lastTurnResult: string;               // "", "hit", "stay", "no_input_possible"
}
interface EncounterState {
  opponent: {
    name: string;                       // tr() of the ID-card name key
    roomId: string;
    standsAt: number | null;            // IntentIndicator: opponent stands at this score or higher
    deck: (CardView | HiddenCard)[];    // full opponent deck
  };
  player: SideState; opponentSide: SideState;
  playOrderReversed: boolean;
}

type LogEntry = { kind: "dialogue"; text: string } | { kind: "phase"; from: Phase; to: Phase } | { kind: "note"; text: string }
  | { kind: "game"; event: GameLogEvent; text: string };   // §5.5
type GameLogEvent = "card" | "stand" | "bust" | "round" | "hp" | "shield" | "chips" | "advantage" | "score"
  | "deck" | "effect_blocked" | "damage" | "charm" | "lock";
```

**Visibility rule (hard requirement).** A normal observation may only contain information a human player could see on screen or through the in-game pile and deck viewers:

- Draw piles are given as sorted contents, never in draw order. Draw and discard piles use the in-game viewer order: stable sort by `CARD_DICTIONARY[id].collection_order`, with ties broken by card id (the game breaks ties by pile order, which leaks). Opponent viewers show the reverse of that order.
- Face-down and shrouded cards are `HiddenCard`.
- The 4th (mystery) reward card's id is hidden until it is revealed, or while foresight is active.
- RNG state and opponent AI internals are never exposed.

Text: all names and descriptions are English plain text. The bridge sets `TranslationServer.set_locale("en")` at startup; a fresh profile otherwise inherits the OS locale. Live Card nodes use `get_card_name()` / `get_card_description()`. Charms, relics and BBCode stripping follow Notes/observation-and-actions.md §2.

`observe({debug:true})` may expose everything for testing, but the agent loop must never request it.

## 4. Bridge design (GDScript)

- **Bridge.gd:**
  - `extends Node`, `process_mode = PROCESS_MODE_ALWAYS`.
  - Listens with `TCPServer.listen(port, "127.0.0.1")` and polls in `_process`. It buffers incoming bytes, splits lines, parses with `JSON.parse_string`, and puts requests on a queue.
  - Requests are handled one at a time by an async loop: `wait` and `act` are coroutines that `await get_tree().process_frame`.
  - Every response is written as a single line.
  - Before writing, unknown values are replaced by safe JSON (nulls or strings). `JSON.stringify` of Node references or NaN must never happen.
- **Game references:** obtained from the scene tree (`get_tree().current_scene`, autoload singletons via `/root/<Name>`). Access is duck-typed and defensive.
  - GDScript has no try/catch, and a runtime error aborts the current function. So check `is_instance_valid(x)` and `"prop" in x` before every access to game objects, and never assume a node exists because the phase looked right one frame earlier.
- **Speed:** `configure` sets `Engine.time_scale` and calls `PlayerSettings.set_setting("animation_speed", v)`. This is safe because the profile is isolated.
- **Dialogue:** the bridge clears dialogue itself.
  - When `dialogue_manager.showing_dialogue and can_clear_dialogue`, it records the text as a `dialogue` log entry and calls `clear_dialogue_text()`.
  - Dialogue is never a decision for the agent.
- **Phase handlers.** Each phase or event is handled by one script, and the bridge only knows these scripts through the interface below. Handlers live in `bridge/handlers/` for core phases and `bridge/handlers/events/` for event adapters (named after the event script, e.g. `EventCryptoBro.gd`). Each one `extends RefCounted` and implements:

  ```
  func matches(ctx: Dictionary) -> bool          # this handler owns the current screen
  func is_ready(ctx: Dictionary) -> bool         # interaction allowed (phase-specific InteractionState etc.)
  func decision(ctx: Dictionary) -> Dictionary   # {prompt, actions:[{id,label}], options?:[...]}
  func perform(ctx: Dictionary, action_id: String) -> bool   # false = id not recognised
  func fingerprint(ctx: Dictionary) -> String    # phase-specific state summary (see below)
  func realtime(ctx: Dictionary) -> Variant      # RealtimeView or null
  func event_state(ctx: Dictionary) -> Variant   # optional; Dictionary or null, see §4.1. Only read when the method exists
  func error_text(ctx: Dictionary) -> String     # visible error feedback after a rejected action, "" if none
  func tick(ctx: Dictionary) -> String           # optional; called once per process frame for the matched handler,
                                                 # before the frame is computed. Performs harness-driven follow-up
                                                 # actions (Pachinko timed release, Monte auto-pick). Returns a note
                                                 # text for the log ({kind:"note"}), or "" if it did nothing
  ```

  `ctx` holds the current scene, MacroController, GameController and other node references, re-resolved every frame. The handlers are tried in a fixed order and the first match wins. If an event node has no adapter, the phase is `unknown` and a diagnostic dump is produced.
- **Fingerprint.** The decision signature is phase + action ids + option ids + the handler's `fingerprint()`. The fingerprint holds the numbers an action can change without changing the action list, such as advantage, chips, HP, scores, pile sizes and revealed-card flags. Live real-time values are excluded. `act` detects success as a signature change, which covers actions like `activate_relic` that keep the same decision. If an action's visible effect only appears after a long animation (longer than the grace period), the fingerprint must include something that changes immediately, e.g. `InteractionState.current_state` (room choice goes PLAYING to NO_INTERACTION on the click frame).
- **Settledness.** Each frame, the bridge computes `phase` and the decision signature. It is **settled** when all of the following hold:
  - the phase is a decision phase;
  - the decision offers at least one action. An empty action list means the game is mid-transition (e.g. a lucky-charm pickup effect running with every charm hidden and no leave button), and is treated as busy.
  - `InteractionState.current_state` permits interaction for that phase;
  - `InteractionState.debouncing` and `NavigationController.debouncing` are false;
  - no clearable dialogue is pending (`showing_dialogue and can_clear_dialogue`). Non-clearable dialogue, like Interrogation questions, can remain on screen during a decision and is exposed in `observation.dialogue`.
  - the signature has been identical for `SETTLE_FRAMES` consecutive frames (default 3).
  - **Dialogue clearing.** The bridge clears a clearable dialogue only after the same text has been continuously shown for `DIALOGUE_MIN_FRAMES` frames (default 10), and only while `InteractionState` and `NavigationController` are not debouncing. The counter resets whenever the text changes or nothing is showing. Dialogue is cleared no sooner than a human could, which avoids races with events that defer state changes after showing a dialogue (ChangeDirection defers NO_INTERACTION in its `_ready`).

  `seq` increments when a settled signature differs from the previous settled one. Live real-time values are not part of the signature.
- **Acting:**
  - Actions call the same handlers the UI calls (see the decision-point tables in Notes/architecture.md §6). For cards, emitting `card.card_clicked` is acceptable where the handler is bound to that signal.
  - The bridge never mutates game state directly, except through `configure`.
- **Unknown phase:**
  - `phase:"unknown"` with no decision, and `observe({debug:true})` includes a diagnostic dump: current scene, MacroController children with their groups and scripts, and visible nodes in group `choices`.
  - The smoke runner logs these dumps so new adapters can be written.
- **Scene changes:** the bridge is an autoload under `/root`, so it survives scene changes (run lost or won → title, try again → new MacroController). It must never cache references to scene nodes across frames without re-validating them.
- **Illegal clicks in events** usually produce no state change, only feedback such as a "not enough chips" error. The `act` grace-period rule turns them into `action_rejected`.
- **Style:** static typing everywhere (`var x: int`, typed function signatures); Godot style guide naming (snake_case, tabs); no comments that just repeat the code.

### 4.1 Real-time elements

The user's decision is that real-time mechanics are exposed faithfully and never frozen or neutralised. If the agent struggles with them because of model latency, that's acceptable. The known cases (details in Notes/events.md):

- **EventCryptoBro:**
  - The value updates every 0.2 s of game time. The bridge records each tick after the game's own tick handler (a timeout connection made after the scene's), so `realtime.history` lists every tick as `{ tick, value, direction }`.
  - Actions: buy, then sell, with skip usable while PLAYING. The skip button hides on buy, so it is offered only before the purchase.
  - `realtime` has `elapsedMs` (game time since the buy, 0 before it), `values` (the current value, tick count, cost, the held/sold state, chart end, seconds to the next tick, and `highestValue` and `soldValue` after the sale) and the top-level `history`. Live values are never part of the fingerprint. Crypto Bro has no `eventState`.
- **EventPachinko:**
  - **User ruling (2026-10-16): timed release with fuzz.** One action, `launch:<k>`, pulls the lever and the bridge releases it after a hold of k physics frames. The offered k are 6, 12, ..., 66 (0.1 s to 1.1 s; the lever cycle is about 1.1 s, so longer holds repeat). On perform the bridge draws an offset uniformly from -3..+3 frames with its own `RandomNumberGenerator` (randomized, never the game's RNG) and holds `max(1, k + offset)` frames, counted with `Engine.get_physics_frames()` and released from the handler's `tick()`. The offset is never exposed, so the agent cannot memorise a perfect frame. While the lever is held nothing is legal, so the bridge is busy and `act` returns once the ball is in play. The pending release is dropped if the event instance changes or the lever is no longer held. No launch-strength prediction is exposed (`launchStrengthIfReleasedNow` is not). Very short holds can launch with the stale strength of the previous ball; that is a game quirk and is kept.
  - `realtime` has `elapsedMs` (`msSincePress` while the lever is held, else 0) and `values`: the lever frame and animation (`pullFrame`, `leverAnimation`, `leverBeingPulled`, `leverCanBePulled`), the ball position and velocity while a ball is in play (null otherwise), `jiggleReady` and `jiggleCooldownMs` (3 s cooldown). It has no history.
  - `eventState` has the slow state: the packages (name, cost, affordable, chosen), the tulips (type, name, description, position), `prizeCardId`, `ballsRemaining`, `skipAvailable`, and `lastLaunch` (`{ requestedFrames, releasePullFrame }` for the most recent launch of this event instance, else null; `releasePullFrame` is the lever depth at release, which a human sees, not the fuzzed hold).
  - The game does not guard its package cards, so a second click would charge again. The bridge therefore marks the package as chosen on perform, per event instance, and also treats a ball in play or a queued ball as chosen. While a ball is in play with nothing legal, the decision is empty and the bridge is busy.
  - The game re-enables the lever on any later dialogue clear (`_on_MacroController_dialogue_cleared` is not one-shot). This is a game quirk. The bridge does not work around it.
- **User ruling (2026-10-16): Three card monte is a declared wish with a 2/3 chance.** The swap log made the event too easy, so the agent no longer tracks or picks. At the start stage it sees the three face-up cards and chooses `want:<slot>` (or `skip`). On perform the bridge records the wanted card node for this event instance, rolls its own `RandomNumberGenerator` (randomized, never the game's RNG): with probability 2/3 the target is the wanted card, otherwise one of the other two, chosen uniformly. It then presses Start. The shuffle runs as busy. Once the pick is legal (PLAYING and every card wired to `_on_Card_clicked`), the handler's `tick()` emits `card_clicked` on the target card and logs a note. If no wish is recorded for the event instance at pick time, the target is uniformly random. The game then reveals, burns and adds the cards as usual. `eventState` carries `stage`, `cards` (the face-up ids by slot, recorded before Start) and `wantedCardId` (null before the wish). Nothing about the shuffle is exposed. Three card monte has no `realtime`.
- **Harness ruling: Interrogation question.** The question text is the observation's `dialogue` field. It is non-clearable (`can_clear` stays false during the question, so the bridge never clears it). `eventState` carries the question number, the total, and options A and B as `{ letter, title, description }`. The answers are judged from hidden state, which is never exposed.

While a real-time element is active, its decision stays settled as the values change. `act` returns as soon as the action has been applied and the decision is settled again; it doesn't wait for the clock.

## 5. TypeScript side

- **Toolchain:** Node 22, TypeScript (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), ESM.
  - ESLint uses the repo config, which can be made stricter but never looser.
  - Tests use Vitest; `tsx` runs the CLI directly.
  - zod validates every message coming from the bridge, so nothing typed `any` crosses the boundary.
  - Dependencies are pinned to exact versions.
- **Main modules:**
  - `BridgeClient`: `connect(port)`, `request(method, params, timeoutMs)`, typed wrappers `hello()`, `observe()`, `wait()`, `act()`, `configure()`, `close()`. It rejects pending requests when the socket closes.
  - `launchGame(options)`: returns `{ client, process, dispose() }`.
  - CLI subcommands:
    - `launch` keeps the game running and opens an interactive prompt that prints observations and accepts action ids.
    - `smoke` plays until the run ends or N decisions pass, logging every observation to `output/runs/`. `--policy first` (default) takes the first safe action (hit below 17, the first relic, the first choice). `--policy random --seed <n>` draws uniformly among the offered actions with a seeded generator, never `main_menu` or `try_again`; without `--seed` the run picks and logs a seed. At the end it prints action coverage (accepted actions by kind) and every rejected action with its error text. A debug dump is recorded when the run stops with no decision offered, in an unknown phase, or after a bridge timeout.
- **Agent loop:** see §5.1.

### 5.1 Agent loop (milestone 4)

User decisions (2026-10-16): the model is Xiaomi MiMo V2.6 Flash (`xiaomi/mimo-v2.6-flash` on OpenRouter), observations are shown as raw JSON, the reasoning level is a config knob starting at `high`, and the user judges the play. User decision (2026-10-17): DeepSeek (`deepseek-flash`) becomes the default backend; the OpenRouter configuration stays available in `config/agent.openrouter.json` (§5.6). User decision (2026-10-20): the default config's *model* is a free temporary one that the user changes as better models appear, so the default is a moving target — nothing in the harness may depend on which model `config/agent.json` names. Both backends stay, and each of the three committed configs names one. Everything else below is a harness ruling.

- **Modules:** `src/agent/` holds the loop. `src/chat/` holds the provider-neutral chat types, the stub model and the shared HTTP/SSE transport. `src/openrouter/` and `src/deepseek/` each hold a minimal chat-completions client over Node's global `fetch`, with no SDK dependency. They deliberately do not share a base class: their request bodies, deltas and usage differ in exactly the parts that matter. The CLI subcommand is `agent`.
- **Config file:** `config/agent.json` (the committed default), `config/agent.openrouter.json` (the OpenRouter variant) and `config/agent.memtest.json` (the DeepSeek variant, for scratch runs), all validated with zod against the same schema. Unknown keys are an error. The default's model changes as the user finds better models, so only the *backend* is a stable fact about it. `--config <path>` selects one, e.g. `npm run cli -- agent --config config/agent.openrouter.json`. CLI flags override only `--config <path>`, `--runs <n>`, `--profile <name>` and `--max-decisions <n>`. Fields and defaults (the second value is the OpenRouter config's):

  | field | default | meaning |
  |---|---|---|
  | `backend` | `"openrouter"` | `"openrouter"` or `"deepseek"`; selects the client. Required, with no default in code. The default config's value changes with the model, so nothing may depend on it beyond the two choices |
  | `model` | the user's current model (`"xiaomi/mimo-v2.6-flash"` in the OpenRouter config) | model id for the selected backend. The default config's value changes as the user switches models, so nothing may depend on it |
  | `reasoningEffort` | the user's choice (`"high"` in the OpenRouter config) | sent as DeepSeek's `reasoning_effort` (mapped, §5.6) or OpenRouter's `reasoning: { effort }`. One of `max`, `xhigh`, `high`, `medium`, `low`, `minimal`, `none` |
  | `maxOutputTokens` | `65536` | `max_tokens` per request (reasoning and answer share it) |
  | `temperature` | `null` | omitted from the request when null |
  | `providerRouting` | `{ "require_parameters": true, "ignore": ["DeepInfra"] }` | passed through as OpenRouter's `provider` object; ignored by DeepSeek |
  | `apiKeyEnv` | the backend's key (`"OPENROUTER_API_KEY"` for the OpenRouter backend, `"DEEPSEEK_API_KEY"` for the DeepSeek one) | name of the env var holding the key (see `envFile`). The key is never written to config, logs or run artifacts |
  | `envFile` | `".env"` | repo-relative file loaded with `process.loadEnvFile` if it exists. Variables already in the environment win. The file is git-ignored |
  | `summarizeAtTokens` | `262144` | once a response reports `usage.prompt_tokens` at or above this, the history is summarized before the next move (a quarter of the 1M context) |
  | `summaryMaxOutputTokens` | `16384` | `max_tokens` for a summary request |
  | `summaryPromptFile` | `"prompts/summarize.md"` | the instruction sent to ask for a summary |
  | `finalTurnPromptFile` | `"prompts/final-turn.md"` | the instruction for the final reflection turn at a won or lost run (§5.1, Final turn). `null` turns the final turn off |
  | `structuredOutput` | the model's own setting (`"auto"` in the OpenRouter config) | `true`, `false` or `"auto"`. With `true`, move requests always send a per-decision `response_format` (OpenRouter: a strict `json_schema`; DeepSeek: `json_object`, §5.6); with `false`, never. `"auto"` (user decision, 2026-10-16) sends it until a schema request comes back empty, then switches it off and resends that request without the schema. It stays off until the next summary reset, and the first move after each reset tries it again. Reason: the Io Net provider returns empty content for every schema request (found 2026-10-16), and parsing doesn't need the schema. A model that does not enforce schemas properly needs `false` |
  | `stream` | `true` | stream responses (`stream: true`, server-sent events) so the viewer shows reasoning as it arrives (§5.3). `false` uses the plain JSON response. The loop's behaviour and artifacts are the same either way |
  | `includeReasoningInHistory` | the model's own setting (`true` in the OpenRouter config, `false` for DeepSeek) | when true, each assistant message in the history also carries the `reasoning` text the model returned. The DeepSeek client never sends it back to the API even when set (§5.6), so the DeepSeek config turns it off |
  | `maxInvalidRetries` | `3` | re-asks per decision after an unparseable answer or an id that is not offered |
  | `maxConsecutiveRejections` | `5` | consecutive `action_rejected`/`illegal_action` results before the run stops |
  | `maxDecisions` | `3000` | accepted actions per run before it stops |
  | `stopAfterFloor` | `null` | a floor id; the run ends with outcome `floor_complete` once the player has been on that floor and leaves it (or reaches `land_card_choice` while still on it). No model request is spent on that screen and there is no final turn. For short test runs |
  | `maxCostUsdPerRun` | `5` | the run stops once the summed `usage.cost` reaches this. Only OpenRouter reports a cost, so the budget is inert on DeepSeek (§5.6) |
  | `requestTimeoutMs` | `600000` | per HTTP request |
  | `httpRetries` | `5` | retries on network errors, 408, 429 and 5xx, with exponential backoff from 2 s (honouring `Retry-After`) |
  | `promptFiles` | `["prompts/system.md", "prompts/game-primer.md", "prompts/memory.md"]` | concatenated in order into the system message |
  | `profile` | `"agent"` | launcher profile (`DnDG_harness_<profile>`) |
  | `freshProfile` | `false` | delete the profile before each run (via the launcher's guarded delete) |
  | `unlockAll` | `false` | set `unlock_all` in the profile's player settings before the game starts, which unlocks every deck, High Stakes and all five difficulty chips. It only ever touches `%APPDATA%\DnDG_harness_*` (§5.9) |
  | `startingDeck` | `{ "mode": "model", "priority": [], "difficulty": 0 }` | how the starting deck is chosen (§5.9). `mode: "model"` leaves the deck selection to the model; `mode: "harness"` makes the loop choose, and then `priority` must not be empty |
  | `timeScale`, `animationSpeed` | `1`, `null` | passed to `configure`; null leaves the game setting alone |
  | `windowed` | `true` | |

- **User decision (2026-10-16): one growing chat history per run**, to maximize prompt caching. Cache reads for this model cost 2% of the uncached input price. The history is append-only between summaries, so every request extends the previous one and the whole prefix stays cacheable:
  1. `system`: the prompt files, unchanged for the whole run.
  2. `user` (first move): `## Observation` followed by the observation as `JSON.stringify(observation, null, 2)` in a ```json fence, then the answer instruction line `Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.`
  3. `assistant`: the model's `content` exactly as returned. If `includeReasoningInHistory`, the message also carries `reasoning: <text>`.
  4. `user` (each later move): `## Result`, then one line: `Accepted: <actionId> (<label>)`, `Refused (illegal_action): <text>` or `Refused (action_rejected): <text>`. Then each log entry from that `act` as `- <text>` (phase entries as `- phase <from> -> <to>`), or `- (no messages)`. Then `## Observation` and the answer instruction line as in step 2. After a refusal, the observation is the fresh one from `wait()`.
  5. Steps 3 and 4 repeat.

  Observations are sent raw and in full every time, unmodified.
- **Summarization (user decision, 2026-10-16).** After any model response whose `usage.prompt_tokens >= summarizeAtTokens`, the loop summarizes before sending the next move:
  - The summary request is the full history plus one `user` message containing the text of `summaryPromptFile`.
  - It has no `response_format`, and its `max_tokens` is `summaryMaxOutputTokens`.
  - The answer is plain text. An empty answer is retried up to `maxInvalidRetries` times, then the run stops with `agent_error`.
  - The history is then replaced by: `system` (unchanged); then one `user` message holding `## Summary of the run so far`, the summary text, and the pending `## Result` / `## Observation` section that would have been sent next.
  - Each later summary therefore folds in the earlier ones.
  - When the provider reports no `prompt_tokens` (e.g. the stub), the loop estimates it as the total characters of the history divided by 4.
- **Answer format:** the answer is a JSON object `{ actionId }`, as the prompt instructs. When the schema is on (`structuredOutput` true, or `"auto"` and not switched off), an OpenRouter request also carries `response_format: { type: "json_schema", json_schema: { name: "move", strict: true, schema } }`. That schema is built per decision: `{ actionId: enum of the offered ids }`, required, no extra properties. DeepSeek has no `json_schema` mode and is sent `{ type: "json_object" }` instead (§5.6). Parsing doesn't depend on the provider honouring the schema: the client takes `message.content`, strips a code fence if present, `JSON.parse`s the first balanced JSON object and validates it with zod.
- **Invalid answers:**
  - An empty `content` (null or whitespace only) is retried by resending the identical request. Nothing is added to the history, so the history never holds empty assistant messages.
  - A parse failure or an `actionId` not in `decision.actions` triggers a re-ask. The re-ask appends the assistant's bad content and a `user` message: `Your answer was invalid: <error>. Valid ids: <ids>. Answer again with one JSON object.` Both stay in the history.
  - Both kinds count toward `maxInvalidRetries` for the decision. In `"auto"` mode, the first empty answer to a schema request switches the schema off. The resend without it doesn't count toward `maxInvalidRetries`.
  - Every turn record carries `structuredOutput: boolean`, saying whether that request sent the schema. The loop logs a line whenever auto mode switches the schema off or back on.
  - After `maxInvalidRetries` failed re-asks the run stops with outcome `agent_error`. The harness never picks an action on the agent's behalf.
- **Acting:** the loop calls `act(actionId)`. `illegal_action` (e.g. the decision changed during model latency in a real-time event) and `action_rejected` are reported in the next `## Result` with their text. Then the loop calls `wait()` for a fresh settled observation and asks again. Real time is never frozen while the model thinks (§4.1).
- **Observation source:** only `wait()` and `act()` results. `observe({debug:true})` is called only when a run stops abnormally (bridge timeout, unknown phase, a stall). Its dump goes to the run artifacts and is never shown to the agent. Dev methods are never enabled (§3).
- **Run start and end:** launch the game (fresh profile if configured), `configure`, then play from the title screen. The agent chooses `new_game`, the deck, everything. A run ends at phase `run_won` or `run_lost` (outcome `won` or `lost`), and the agent is not asked to choose `try_again`/`main_menu`. Other outcomes are `floor_complete` (`stopAfterFloor`), `max_decisions`, `budget`, `agent_error`, `rejections`, `bridge_error` and `interrupted` (Ctrl+C: finish the current write, dispose the game, exit 130). `--runs <n>` plays n runs in sequence, each with its own launch and fresh profile.
- **Final turn (user request, 2026-10-17: give the agent one last turn to reflect, for the stream).**
  - **When.** At phase `run_won` or `run_lost` the loop asks the model once more before it ends the run, unless `finalTurnPromptFile` is null. It isn't asked for any other outcome, and not when `maxCostUsdPerRun` has already been reached. The usual summarization rule applies first.
  - **The action.** It matches the central card of the game's end screen: `rejoice` (label "Rejoice") when won, `grieve` (label "Grieve") when lost. The user remembered "celebrate"; the game says "Rejoice".
  - **The message.** It is the usual `user` move message (`## Result` for the last act, then `## Observation`). The observation's `decision` is replaced by `{ prompt: <the final-turn prompt text>, actions: [the one action] }`, the one place the loop alters an observation, so the model never sees the bridge's `main_menu`/`try_again`. Then comes the answer instruction line. The text of `finalTurnPromptFile` replaces `decision.prompt` and goes nowhere else. Its `{outcome}` placeholder becomes `won` or `lost`.
  - **The request.** It is a normal move request (same model settings, a schema with the single id in auto/true mode), so the model's reasoning streams to the viewer as usual.
  - **Answers.** The answer rules (empty, invalid, re-ask, `maxInvalidRetries`) are the same. The answer is never sent to the bridge (the game's card only opens a deck preview).
  - **Records.** The turn record has `kind: "final"`. Its tokens and cost count in the totals, but it isn't an accepted decision.
  - **Outcome.** It stays `won` or `lost` whatever happens in the final turn. A failure there (exhausted retries, HTTP error, Ctrl+C) is logged as a notice and ends the run with the summary message noting it. Ctrl+C still exits 130.
  - **Viewer.** The viewer shows it as an ordinary decision card (reasoning, then the chosen label), followed by `run_finished`. The card's observation event carries the altered observation, so it shows the final prompt. The card doesn't count in the viewer's decisions tile. The bridge's RunEnd handler is unchanged.
  - **As built.** A budget stop reached by the final turn's own cost reads as a final-turn failure. The outcome still stays `won`/`lost`.
- **Artifacts** (for the user's judging). Since milestone 9 (§5.8) the records below live in the log database `output/logs.sqlite`, under the run id `<UTC timestamp>-<run index>`; only the decision frames stay files, in `output/agent-runs/<run id>/frames/`. `runs export <run id>` writes them back out as the files named here. The names below are the record types:
  - `config.json`: the effective config (without the key), the prompt file hashes, the bridge `hello`, and the git commit (`git rev-parse HEAD`, or null).
  - `turns.jsonl`: one line per model request, with `kind: "move"` or `"summary"`. It holds `seq`, phase, `attempt`, the serving `provider` and the generation `id` from the response (null if absent), the history length in messages, the messages appended for this request (the full observation is inside them), the model's raw `content` (for a summary, the summary text), its `reasoning` text when returned, `finish_reason`, `usage` (prompt, cached, completion and reasoning tokens, `cost`), latency in ms, the chosen `actionId` (or the parse error), and the `act` result (`log` entries or the error).
  - `summary.json`: the outcome, the final run state (floor, HP, chips, encounters won if available), decisions, re-asks, rejections, summaries, tokens (including cached), cost and wall time. It is also printed at the end.
- **Cost:** OpenRouter is asked for `usage: { include: true }`; cost comes from `usage.cost` when present, else 0, with a warning logged once. DeepSeek's API reports token usage but no cost, so every DeepSeek reply has `costUsd: null`, counts as $0 and logs the same warning once; its budget never triggers. Cost stays in `turns.jsonl` and `summary.json`, but it is no longer shown in the viewer (user request, 2026-10-17, §5.2).
- **Bridge stalls:** a `timeout` from `act` or `wait` is followed by up to 3 more `wait({timeoutMs: 60000})` calls, because long busy stretches such as the Rat Maze race are legitimate. After that, or on phase `unknown`, the run stops with `bridge_error` and a debug dump.
- **Stub model (testing only):** `--stub-model first|random` replaces the selected backend's client with a local stub. The stub answers in the same JSON text format, choosing the first offered id or a seeded random one (never `main_menu`/`try_again`), For a summary request (no schema) it answers `stub summary of <n> messages`. A live game run therefore exercises the whole loop, including parsing, summarization (with a low `summarizeAtTokens` in a test config) and artifacts, at no API cost. Artifacts record `model: "stub:<kind>"`.
- **Testing:** the chat model is an interface (`ChatModel`), so the loop is unit-tested with a scripted fake model and a fake bridge. The tests cover retries, re-asks, the budget stop, the exact history shape (append-only prefix), summarization and the history reset, and a key that never appears in the artifacts. The live test is one real run with the configured model.

### 5.2 Viewer (milestone 5)

User request (2026-10-16): an HTML page that shows the agent's reasoning and the game view side by side, in the style of the GPT Plays Pokémon stream overlay. The minimum is the reasoning feed and the game view; the rest of this section is a harness ruling. The viewer is for humans only. The agent never receives frames, and nothing in the viewer feeds back into the loop. Any viewer failure (frame capture, HTTP, a closed browser tab) is logged and never stops or slows a run.

- **Frames from the bridge.**
  - New request `frames({ fps })` (protocol stays version 1; an optional capability). `fps: 0` stops the stream. It returns `{ ok: true }` immediately.
  - While enabled, `Bridge.gd` captures the root viewport (`get_viewport().get_texture().get_image()`) at most `fps` times per real second (at most 60, §5.5 F; wall clock, independent of `timeScale`). The game uses stretch mode `viewport` with a 640×360 base and integer scaling, so the root viewport texture is the native pixel-art frame whatever the window size. It is never resampled. It is encoded losslessly as PNG (`save_png_to_buffer()`) and pushed over the existing socket as an unsolicited line `{"event":"frame","t":<unix ms>,"width":w,"height":h,"png":"<base64>"}`. The line has no `id`. User question (2026-10-16): PNG, not JPEG. The game is pixel art, JPEG smears it, and a 640×360 PNG is small.
  - The capture is an asynchronous RenderingDevice readback (`texture_get_data_async` on the viewport's RD texture; the game uses Forward+), because the synchronous `get_image()` stalled the main thread for 31–34 ms per capture. It falls back to `get_image()`, logged once, when no RenderingDevice or no known format is available. The push is done in `_process`, outside the request queue, so frames keep flowing while an `act` or `wait` is pending. If encoding costs too much frame time, the encode may move to `WorkerThreadPool`; the capture itself stays on the main thread. At most one frame is in flight: a capture is skipped while the previous encode hasn't been sent.
  - Every step is guarded. A failed capture or encode skips that frame and pushes nothing.
  - `BridgeClient` accepts lines with an `event` field and no `id`, validates them with zod and emits them to `onEvent` listeners. Unknown events are ignored, never an error. Responses keep working as before.
- **Viewer server** (`src/viewer/`): Node `http` only, no new dependencies, bound to `127.0.0.1` only.
  - `GET /` serves the page. `GET /assets/*` serves the built page files from `dist/viewer-web/`. Paths are normalized, and anything outside that directory is a 404.
  - `GET /stream` is a `multipart/x-mixed-replace` stream of the latest PNG frames (`Content-Type: image/png` per part), so the page shows it with a plain `<img>`. Each client gets the latest frame at once, then every new one. A slow client drops frames instead of buffering them.
  - `GET /events` is Server-Sent Events. On connect it replays every event of the current run, then streams new ones. A run boundary is an event, so a tab kept open across `--runs n` follows along.
  - `GET /frames/<seq>.png` serves a saved decision frame of the current run.
- **Viewer events.** One typed union in `src/viewer/events.ts`, shared by the server and the page (the page imports types only). Each event carries `t` (unix ms) and a `type`:
  - `run_started`: the run dir name, model, reasoning effort and `summarizeAtTokens`.
  - `observation`: `seq`, the full observation, and `frame` (the saved frame's file name, or null).
  - `request_started`: `seq`, `kind` (`move`/`summary`), `attempt`, `structuredOutput`.
  - `reply_delta` (§5.3): `seq`, `kind`, `attempt`, `httpAttempt`, and the new `reasoning` and `content` text. Live only: never written to `events.jsonl`.
  - `reply`: `seq`, `kind`, `attempt`, `reasoning`, `content`, `usage`, `latencyMs`, `provider`.
  - `answer`: `seq`, `actionId`, `label` (from the observation's actions), or `invalid` with the parse error.
  - `act_result`: `seq`, `accepted` or `refused` (with the refusal kind and text), and the rendered log lines (exactly the `## Result` lines the agent sees).
  - `summary`: the summary index and its text.
  - `notice`: loop log lines that matter to a watcher (schema switched off or on, retries, bridge stall waits).
  - `run_finished`: the outcome, the message and the totals from `summary.json`, except cost (removed from the viewer, 2026-10-17).

  The loop emits these through an optional `ViewerSink` dependency (`emit(event)`). The default sink does nothing, so the loop tests don't change. Each event is also appended to `events.jsonl` in the run dir, so the replay mode reads the same stream.
- **Decision frames.** When an observation with a decision arrives, the latest frame (if one came within the last 2 s) is written to `frames/<seq>.png` in the run dir. Its file name goes into the `observation` event. A run of 300 decisions is a few tens of MB.
- **Replay.** `npm run cli -- view <run id or run folder>` serves the same page for a finished run from its `events` (log database, §5.8) and `frames/`, with no game and no model. The page shows the whole feed. Clicking a decision in the feed shows that decision's frame and its observation panels; with no selection the newest is shown.
- **Page** (TypeScript under `src/viewer/web/`, compiled by a separate `tsconfig.web.json` with the DOM lib to `dist/viewer-web/`; plain DOM, no framework, no CDN, no web fonts, so it works offline). It's a dark theme, a 16:9-friendly layout for a 1920×1080 browser window, and it degrades to a single column below 1100 px.
  - **Header:** the title "<model name> (<reasoning effort>) plays Dungeons & Degenerate Gamblers". Stat tiles: agent status (`STARTING`, `THINKING`, `ACTING`, `SUMMARIZING`, `FINISHED: <outcome>`), run time, decisions, thinking time (summed latency), tokens (total and cached %) and context used (the last prompt tokens as a % of `summarizeAtTokens`). There is no cost tile (user request, 2026-10-17: DeepSeek reports no cost, so cost is no longer shown anywhere in the viewer; it remains in the run artifacts).
  - **Left column (about 1/3), the reasoning feed:** one card per decision, oldest at the top. A card shows the time, `#seq`, a phase chip, the reasoning text (Markdown, see below), the chosen action as `→ <label>` (highlighted), then the `dialogue` and `note` log entries (dialogue in italics). User decision (2026-10-16), to cut clutter: acceptance is the default and is not marked, so only a refusal shows (a red row with its kind and text), and the raw answer JSON is never shown. A reply without reasoning has no reasoning block. Phase transitions are hidden; `act_result` carries the structured entries next to the rendered lines. Re-asks, empty answers and notices appear as small warning rows inside the card. Summaries are full-width cards with a distinct accent, collapsed to the first lines and expandable. The feed autoscrolls while the user is at the bottom and stops when they scroll up; a "jump to latest" button appears. While a request is pending, the bottom bar shows "<model> is thinking… <elapsed>s".
  - **Centre, the game view:** the stream `<img>` at exactly 640·s × 360·s with `image-rendering: pixelated`, never a fractional scale (in replay, the selected decision's frame). `s` is the largest integer with `640·s ≤ viewportWidth − 480` and `360·s ≤ viewportHeight − headerHeight − 120`, at least 1, so a maximized 1080p window gets 2× and 1440p gets 3×. When s ≥ 2 the layout is two columns: the feed on the left takes the rest of the width, and the game is on the right with the status table and the Deck & Relics pane side by side under it. Panels that overflow scroll internally. Otherwise the page is a single column. It shows "no signal" when no frame has come for 3 s, and hides it again as soon as frames come back. Live, the page does not point the `<img>` at `/stream`, because an `<img>` showing a multipart stream does not report each new part, so the page could not tell frames were arriving (found 2026-10-16: the overlay stayed up while the stream worked). Instead it reads `/stream` with `fetch`, splits the parts with a pure parser (`src/viewer/multipart.ts`, using each part's `Content-Length`, tolerant of any chunk split, resyncing on the next boundary after garbage), shows each PNG through a blob URL (revoking the previous URL once the new one has loaded), and counts a frame as arrived when its part is complete. When the stream ends or fails it reconnects after 1 s, for as long as the page is open. Below it is the status from the latest observation (user decision, 2026-10-16: per-side values go in a table). One line gives the floor and room. Then a table has one row per side ("You", and the foe's name during an encounter) with the columns HP (the bar, current HP and `/maxHp` as three aligned sub-columns), Score (`score/maxScore`, `?` when shrouded) and Chips. Numbers use tabular numerals, and columns are sized to their content (user decision, 2026-10-16: no "stands at" here; the game view shows it). Shield and Advantage columns appear only when a side has a non-zero value. Outside an encounter only the You row is shown, filled from `run`.
  - **Deck & Relics pane:** the deck size, the relics (name and text) and the lucky charms (name and text). The game holds the difficulty chip as a relic (ids "100".."104", e.g. "Play It Safe"). The pane leaves it out (user decision, 2026-10-17). The observation and the agent still see it in `run.relics`. User decision (2026-10-16): there is no decision panel. The feed already shows each choice, and the space goes to this pane.
  - **Markdown** (user request, 2026-10-18): the model's own text is rendered as Markdown: the reasoning of a decision card and of the provisional summary card, the summary text of both summary cards, and the one-line preview of a collapsed summary (stripped of its markup). Game text (dialogue, notes, game entries), refusals, warnings, memory rows and notices stay plain text. The parser is hand-written (no dependency) in `src/viewer/markdown.ts`, pure and total: it never throws, and cut-off input degrades gracefully because it runs again on every streamed delta (an unclosed fence is a code block to the end of the text; an unclosed `**` or backtick stays literal). It supports ATX headings, fenced code, bullet and ordered lists (nested by indentation), blockquotes, rules, GFM tables, bold, italic, strikethrough, inline code, links (including bare URLs) and backslash escapes. Single newlines stay visible line breaks (the models write chat-style). Raw HTML and images are not supported and show as text; a link is kept only for `http:`, `https:` and `mailto:`, and any other scheme becomes plain text. `src/viewer/web/markdown.ts` builds DOM nodes with `textContent` only (never `innerHTML`), so the text cannot inject markup; links open in a new tab and do not select the card. The caret of streaming text goes at the end of the last text-bearing block. A fenced block gets JSON syntax highlighting (`src/viewer/json-highlight.ts`, a lenient lexer that keeps every input character and works on partial or invalid JSON) when its language is `json`, `jsonc`, `json5`, `jsonl` or `ndjson`, or when it has no language and starts with `{` or `[`; other fences are plain monospace and scroll sideways. The token colours are the `--syn-*` tokens in `styles.css`, with a light set.
- **Config:** a `viewer` object in the agent config (`config/agent.json` by default, or the file given with `--config`): `{ "enabled": true, "port": 47800, "fps": 60, "saveDecisionFrames": true }` (fps was 5 until §5.5 F). User order (2026-10-16): the viewer working is a requirement, so a port that is taken (or any failure to start the server) is an error that stops the command before the game is launched. The agent command prints `viewer: http://127.0.0.1:<port>/` at start. `view` takes `--port`.
- **Build:** `npm run build:web` compiles the page. The `cli` script runs it first, so `npm run cli -- agent` always serves a fresh page. ESLint covers `src/viewer/web/` with browser globals and the same rules.
- **Testing:** unit tests for the event stream and replay, multipart stream framing, static path normalization, the frame line parsing in `BridgeClient`, and the feed's pure formatting helpers. The live checks are a stub agent run with the page open (verified by fetching `/events` and `/stream`, and by saving one frame for the orchestrator to look at) and the frame-rate cost of capture (the game's FPS with frames at 0 and at 5).

### 5.3 Streaming replies (milestone 6)

User request (2026-10-16): see the agent's reasoning as it comes in. The rest of this section is a harness ruling. Streaming changes only what the viewer shows and when. The history, the parsing, the retries, `turns.jsonl`, `events.jsonl` and `summary.json` are the same as without it.

- **Request.** `ChatRequest` gains `stream: boolean`, set from the config's `stream`. When true, `buildChatBody` adds `stream: true`. Nothing else in the body changes; OpenRouter's `usage: { include: true }` stays, so the final chunk carries the usage and cost. DeepSeek instead adds `stream_options: { include_usage: true }`, without which its stream carries no usage (§5.6).
- **`ChatModel.complete(req, signal?, onDelta?)`.** `onDelta(delta)` gets `{ httpAttempt, reasoning, content }`: the text that arrived in one chunk (either may be `""`; a chunk with both empty is not reported). `httpAttempt` starts at 1 and goes up with each of the client's HTTP retries, so a listener knows to throw away the partial text of a failed attempt. A throwing `onDelta` is caught and ignored; it never fails the request. The resolved `ChatResult` is the same as for a plain request: `content` and `reasoning` are the concatenated deltas (null when nothing arrived), with `finishReason`, `usage`, `provider` and `generationId` from the chunks, and `raw` is the assembled response in the non-streaming shape: `{ id, provider, choices: [{ message: { content, reasoning }, finish_reason }], usage }` with the wire `usage` object of the last chunk that had one.
- **Parsing the stream** (`src/openrouter/` and `src/deepseek/`, sharing `src/chat/transport.ts`; the OpenRouter wire names are below, DeepSeek's are in §5.6):
  - A non-2xx status is read as a JSON body and handled exactly as today (no stream starts).
  - A 2xx response whose `content-type` is not `text/event-stream` is parsed as a plain JSON response (as today), with no deltas.
  - Otherwise the body is read as UTF-8 server-sent events: lines are split on `\n` with a trailing `\r` dropped, lines starting with `:` are comments (OpenRouter sends `: OPENROUTER PROCESSING` keep-alives) and are skipped, `data:` lines are joined into one payload per event, and a blank line ends the event. `data: [DONE]` ends the stream. A chunk boundary can split a line or a multibyte character anywhere.
  - Each payload is camelized and validated like a response: `{ id?, provider?, error?, choices?: [{ delta?: { content?, reasoning? }, finishReason?, error? }], usage? }`, everything nullish and loose. `choices` may be empty (the usage chunk). A payload that is not JSON or fails the schema is skipped, counted, and named in the error if the stream then ends without a result.
  - A chunk with `error` (top level or in the choice), or with `finishReason: "error"`, is a mid-stream failure. It is retried like a network error unless its code is a number from 400 to 499 other than 408 and 429, which throws the client's error (`OpenRouterError` or `DeepSeekError`).
  - The stream ending (with or without `[DONE]`) before any chunk carried a `finishReason` is retried as `stream ended early`. A network error or a timeout while reading is retried as today. An abort through the caller's signal throws the abort error at once.
  - `requestTimeoutMs` still bounds a whole attempt, the body included. The API key is scrubbed from every message as today.
- **Loop.** `callModel` passes an `onDelta` that emits `reply_delta` with the request's `seq`, `kind` and `attempt` plus the delta's `httpAttempt`, `reasoning` and `content`. Nothing else in the loop changes.
- **Stub model.** When `req.stream` is true and `onDelta` is given, the stub reports a reasoning text in two deltas before resolving (`stub reasoning: ` then `picked <id>`, or `writing a summary` for a summary request), and returns the same text as `reasoning`. When `stream` is false its reasoning stays null. A stub run thus exercises the whole streaming path in the viewer at no cost.
- **RunViewer (coalescing).** Deltas arrive per token, so `RunViewer` merges consecutive `reply_delta` events with the same `seq`, `kind`, `attempt` and `httpAttempt` (concatenating their texts) and publishes the merged event at most every 100 ms (a `deltaIntervalMs` option, timers unref'd). Before any other event is recorded, the pending merged delta is published first, so order is kept. A delta for a different request publishes the pending one at once. `reply_delta` events go to the hub as transient events and are never appended to `events.jsonl`, because the following `reply` holds the full text.
- **Hub.** `publishTransient(event)` sends a `reply_delta` to the listeners without adding it to the run's events. The hub also keeps the current request's partial text: a delta for the same `seq`/`kind`/`attempt`/`httpAttempt` is appended to it, any other delta replaces it, and any `publish` (a non-transient event) or `beginRun` clears it. `snapshot()` returns the run's events followed by the partial as one merged `reply_delta` when there is one, so a page opened in the middle of a request sees what has arrived so far. Replay never has deltas.
- **Feed and page.**
  - A `move` delta goes to the decision card of its `seq`. The card gains `streamKey` (`"<attempt>/<httpAttempt>"`, or null when not streaming). A delta with a new key replaces the card's reasoning with the delta's reasoning text; the same key appends to it. The card shows the reasoning block as it grows (an empty string shows no block) with a blinking caret at its end while `streamKey` is set. Move content is never shown, as before. The `reply` sets `streamKey` to null and the reasoning to the reply's reasoning (or keeps the shown text when the reply has none).
  - A `summary` delta goes to one provisional summary card (key `"ps"`, at the bottom of the feed, styled as a summary card with the heading "Summarizing…"). It shows the streamed reasoning (dimmed) and the streamed summary text, with the same reset rule and caret. It is removed when the `summary` event arrives (the real summary card takes its place) and on `run_finished`. The page removes the element of a touched key that is no longer in the feed.
  - The feed keeps autoscrolling while the user is at the bottom as a card grows, not only when a card is added.
  - The status tile and the "is thinking… <elapsed>s" bar are unchanged.
- **Testing.** Client unit tests with a fake `fetch` whose body is a `ReadableStream` that splits the SSE text at awkward places (inside a line, inside `data:`, inside a multibyte character): assembly of content, reasoning, usage, provider, id and finish reason; comments and blank lines; the `[DONE]` end; a retryable mid-stream error retried with `httpAttempt` 2; a 4xx mid-stream error thrown; an early end retried; the JSON fallback; abort; a throwing `onDelta`; `stream: true` in the body only when requested. Viewer unit tests for the feed (reset by key, append, reply ends streaming, the provisional summary card added and removed), the hub (partial merge, snapshot with partial, cleared by publish and beginRun) and RunViewer (coalescing with fake timers, order kept, deltas never stored). The loop test checks that `reply_delta` events carry the request's `seq`/`kind`/`attempt`. Live checks: a stub run with the page open (the `/events` stream shows `reply_delta` events before each `reply`), then a short real run (`--max-decisions 5`) to confirm OpenRouter streaming end to end, with the reasoning in `turns.jsonl` matching the streamed text.

### 5.4 Viewer for manual play

User request (2026-10-16): the launch script (`scripts/launch.ps1`) opens the viewer in Vivaldi; the user chose to give `launch` its own viewer. The rest of this section is a harness ruling.

- **CLI.** `launch` starts a live viewer server before the game, like `agent`. The port and fps come from the `viewer` object in `config/agent.json` (only that object is read; `enabled` and `saveDecisionFrames` are ignored). `--viewer-port <n>` overrides the port, and `--no-viewer` skips the viewer. As with `agent`, a port that is taken stops the command (exit 2) before the game is launched. It prints `viewer: http://127.0.0.1:<port>/` and, after the launch, asks the bridge for frames at the configured fps (a failure is logged once, never fatal). `quit` stops the frames, closes the game, then closes the server.
- **No run folder.** Manual play writes no `events.jsonl`, no decision frames and no artifacts. The hub works without a run directory (`/frames/<seq>.png` is a 404).
- **Events.** `run_started` gains an optional `driver: "agent" | "manual"` (absent means `agent`, so old `events.jsonl` files replay unchanged). Manual play sends `run_started` with `driver: "manual"`, an empty `model` and `reasoningEffort`, and zeros for the numbers. The REPL keeps a `seq` that starts at 1:
  - Every observation the REPL receives (`observe`, `debug`, `wait`) is published as an `observation` event with the current `seq` and `frame: null`. A later observation for the same `seq` replaces that card's observation and the status panes; it does not add a card.
  - `act <id>` publishes `answer` (the id and the label from the latest observation's actions, or the id alone when it is not listed) and then `act_result` with the bridge's result, in the same shapes the loop uses. An accepted act increments `seq`.
  - `quit` publishes `run_finished` with outcome `interrupted`, the message `manual session ended`, zero totals and `wallMs` as the session's elapsed time.
  - Implementation rulings: `actions` also publishes its observation. The observation an `act` returns is not published, so the panes update on the next `observe`/`wait`. `--viewer-port` with `--no-viewer` is a usage error. The browser tab title is unchanged.
- **Page.** When `driver` is `manual`, the title is "Manual play: Dungeons & Degenerate Gamblers", the status tile shows `MANUAL` (then `FINISHED` after `run_finished`), and the model tiles (thinking time, tokens, context) are hidden. Decision cards have no reasoning block; they show the chosen action and the result lines as usual.
- **Launch script.** `scripts/launch.ps1` passes `-ViewerPort` through as `--viewer-port`. Unless `-NoBrowser` is given, it starts a background job that polls `http://127.0.0.1:<port>/` (every 250 ms, for up to 60 s) and then opens it with `-Browser` (default `F:\Vivaldi\Application\vivaldi.exe`) through `Start-Process`. The job is removed when the script ends. It never closes the browser. If the page never answers, the job writes a warning and opens nothing.
- **Testing.** Unit tests for the CLI flags, the `driver` field in the feed (title, tiles, status), the same-`seq` replacement in the feed, and the hub without a run directory. Live check: run the script with `-NoBrowser`, fetch `/events` and `/stream` during an `observe`/`act` session, then run it once with the browser to see Vivaldi open.

### 5.5 Fixes from the first full run (milestone 7)

User report (2026-10-17), after the first full agent run (`output/agent-runs/20261016T173204Z-1`, won on the lowest difficulty). The items and goals are the user's: correct HP, no stale shop or deck data, shops offering their cards, a full action log so the agent can see what each card did, a frame stream that pauses while the view is unchanged, and the highest frame rate possible. User order: ignore the DeepInfra provider, which returned no reasoning for 48 of 49 requests (done in `config/agent.json`: `providerRouting.ignore: ["DeepInfra"]`; that setting now lives in `config/agent.openrouter.json`, §5.6). The causes come from the reverse-engineer's report and the rest is a harness ruling.

- **A. Run HP and chips during an encounter.** `run.hp`, `run.maxHp` and `run.chips` came from `MacroController._player_hitpoints` (and the macro's chips), which the game syncs from the encounter only at its end. So they were the encounter-start snapshot (seq 270–298: run 96 while the real HP went 96 → 93 → 100). While an encounter's GameController and its player side exist, `build_run_state` takes `hp`, `maxHp` and `chips` from that player side (`hitpoints`, `max_hitpoints`, `chips`), the same values as `encounter.player`. Everything derived from them (the charm text's `missing_hp`) uses the same values. Outside encounters nothing changes.
  - **The same ruling now covers `run.deck[].x` (found by the bug sweep, 2026-10-21).** `macro.player_x_values` is rewritten from the live cards only at the encounter's end (`MacroController.gd:941-957`), so during an encounter a card whose counter grows (Loyalty Card's stamps, `CardEffect149`) showed two different x values in one observation: the deck's stale one and the play pile's live one. The agent's own words in run `20261020T152846Z-1` (turn 322): "Observation deck x10 yet when play x became1/2 ... deck x10 displayed inconsistent? ... **We should avoid.**" While an encounter is running, the deck's x now comes from the live card node behind that deck slot (`DeckController.deck_storage`, which holds one node per deck entry in order), matched by id and foil and never by index alone, because a shred erases a card from the storage mid-encounter and shifts what is left. A card with no live node keeps the run-level value. Outside an encounter nothing changes.
- **B. No decision on an event that is leaving.** After `leave`/skip, Card Removal, the Unchosen shop and Go Fish stay in PLAYING with the node in the tree during their exit animation, so a stale decision without `leave` settled for one turn (seqs 64, 227, 331) and the next action was refused. Rulings:
  - Generic: when an event handler performs an action that ends the event (its leave/skip/finish action), the bridge records that event node's instance id. A handler never reports ready for a recorded instance. The record is dropped when the node is freed.
  - Generic: an event node that `is_queued_for_deletion()` or is not inside the tree is never ready.
  - The adapters of those three events are also not ready once their leave/skip button is disabled (`is_disabled`), which also covers an exit the game starts by itself.
- **C. Shops offer their cards.** EventShopStandard (8 cards) and EventShopSpecialOnly (4 cards) hide their cards and wire their clicks only at frame 12 / 14 of the intro animation, after the bridge's dialogue clear has already set PLAYING, so only `leave` was legal (seqs 333, 392). Their adapters are ready only when `shop_cards.visible`, not `ending_event`, and every card in `card_array` has `card_clicked` connected to the event's `_on_Card_clicked`. EventShopUnchosen deals its cards one by one; its adapter is ready only once all of them are shown and no card's movement tween is running. Affordability never gates readiness.
- **D. No stale deck.** Remove a Card, Sofa Sleeper's remove and Go Fish change `MacroController.player_deck` only after a deck animation, while the game is already in PLAYING (seqs 62, 232, 326–331). Ruling: a generic "deck idle" condition joins settledness for every non-encounter decision phase. The deck is idle when the deck display is at its rest position (`SystemParameters.DECK_DISPLAY_POSITION`), no card animation copy is parented to the MacroController, and no card movement tween is running. The code-writer may refine these terms to whatever reliably holds through the three flows, checked live; the deck size is part of the signature in those phases. In a remove flow, the adapter also stays not ready from the pick until `card_remove_animation_completed` (and the deck lowering) has fired.
  - As built: the rest position varies with context ((6,265) at deck selection, (0,420) in events), so the absolute term was dropped. The deck is idle when no deck display tween is running, no Card is a child of the MacroController, and the deck display position has not changed for 3 frames. Card Removal and Sofa Sleeper wait for `card_remove_animation_completed` after the pick, and Go Fish waits for `card_add_animation_completed` after an ask. If the signal never comes, a fallback clears the wait after 30 consecutive frames with the deck idle, PLAYING and no dialogue showing, and logs a note. It has not fired in the live checks.
- **E. Game log.** The agent could not tell whether RSVP worked (it fires only from the play pile when the foe has not stood, and its failure is a UI bubble only), because the `## Result` held only dialogue, phase and note entries. New log entries `{ kind: "game", event, text }` (§3.1 `LogEntry`) are recorded in order from the start of an `act` until it returns, alongside the existing entries. They are derived only from what the visibility rule allows: a shrouded or face-down card is "a hidden card".
  - **Diffs.** Each frame during an encounter, the bridge compares each side's HP, max HP, shield, chips, advantage, score and max score, and which pile each card instance is in, with the previous frame. Each change becomes one entry: `hp` ("Foe HP 45 -> 37 (-8)"), `shield`, `chips`, `advantage`, `score` ("Your score 14 -> 21"), and `card` for a pile move ("You: Ace of Spades draw pile -> play pile", "Foe: a hidden card hand -> play pile"). Several cards moving in one frame are listed one by one. Outside encounters the run's HP, max HP, chips and deck are diffed the same way (`hp`, `chips`, `deck`: "Deck: removed Five of Clubs (16 -> 15 cards)", "Deck: added RSVP").
  - **Signals**, connected per GameController and its states with every connection guarded: a stand (`InputStand.has_stood`) gives `stand` ("You stood; the foe had not stood"), the bust-limit signals of ScoreUpdate give `bust`, and `AfterRoundPhase.damage_determined` gives `round` with the breakdown it carries (damage, multiplier, the suit parts and additional damage). The code-writer may drop a signal whose payload proves unusable and say so; the diffs carry the effects regardless.
  - **Blocked effects.** A card's custom error bubble (`Card.show_custom_error`, `Utilities.show_custom_error`; e.g. `CARD_RSVP_ERROR`, "Foe has already stood!") gives `effect_blocked` with the card's name and the bubble's text, as a human reads it. The bridge finds the bubbles by polling the scene each frame (no game script is changed); one bubble gives one entry.
  - **Rendering.** In the `## Result` section a game entry is `- <text>`, in log order with the others. The viewer feed shows game entries in the decision card under the dialogue lines, smaller and dimmed. `prompts/system.md` gains one sentence saying that the result lists what happened in the game during the action, in order.
  - Real time and fairness are unchanged: the log reports what the screen showed, never hidden state.
  - As built: a value that changes several times within one act becomes one "from -> to" entry. The player's stand entry is recorded by the bridge when it performs `stand`, before that act's other entries, so a stand effect's damage follows it; the foe's stand comes from the signal. Continuation lines of a multi-line entry are indented two spaces under its bullet. Entries from a refused act carry over into the next act's result. Verified live: card moves, stands, busts, round damage, HP/chips/advantage/score, deck adds, and RSVP's 8 damage. The `effect_blocked` detection is not verified live, because no blocked bubble was reachable (the bridge only performs clicks it judges legal, and RSVP's failure case did not come up in 5 encounters).
  - **Follow-up from the second full run** (user report, 2026-10-17: the Manager played a seven, which triggered the player's Queen of the Stone Age, and the log didn't show it clearly). Harness rulings:
    - A moved card is named as it is visible after the move, and by the source pile's view only when the destination hides it. It is "a hidden card" only when hidden at both ends. Previously every face-up draw was logged as "a hidden card draw pile -> play pile".
    - Only score and max score are coalesced within an act. HP, max HP, shield, chips and advantage give one entry per change, in the frame it happens (the game applies each damage instance to `hitpoints` at once).
    - **Damage attribution (`damage`).** The game has no generic "effect fired" signal. Effects are dispatched per trigger type through shared per-id effect resources, and most have no animation of their own. But every damage instance with an origin shows a flying sword from the origin to the victim's ID card (`<GameController>/Player|Opponent/IDCard/FlyingDamageSword`). Each frame the bridge detects a sword being shown, including a re-show right after it hides, or its `damage_label.text` changing while it stays visible; each is one damage instance. A sword moving while visible with the same text is not a new instance (a jump of about 122 px in one frame gave a duplicate entry). It reads the final amount from its `damage_label.text`, the victim from the ID card's side, and the origin from its `global_position` on the first visible frame. The origin is matched against each play-pile card's centre (`global_position + SystemParameters.CARD_CENTRE_OFFSET`) and each lucky charm's position, on both sides. The entry is "Queen of the Stone Age (yours) dealt 3 damage to the foe", or "a card/charm" when it matches none. It is "the stake cost dealt N damage to you" when it matches `HighStakesUtils.get_modifier_chip_center()`. Round damage has no sword and stays the `round` entry. Reflected (quick) damage uses the reflect sprite and reads "reflected N damage". The `hp` entry of the same instance follows it.
    - **Charm activations (`charm`).** A lucky charm's `play_activation_animation()` plays its `spiral_back` / `spiral_front` sprites. The bridge detects the animation changing from `default`, and a restart (the frame going back), on every charm of both sides: "Your charm <name> activated" or "The foe's charm <name> activated". Charms whose effect plays no animation stay silent; their effects still show in the diffs.
    - **Locks (`lock`).** User report, 2026-10-17: the agent took an unlocked Queen of Chess for still locked, because the log never said it unlocked. The card's `locked` flag (`Card.card_locked`, set by `lock_card()` and cleared by `unlock_card()`) was correct throughout. The bridge diffs `card_locked` on every encounter card on both sides, each frame. It gives "Foe: Queen of Chess locked" or "You: SD Card unlocked", named by the card's visible view ("a hidden card" when hidden). A lock that comes with a move is logged after that move's entry. A card that stays in the play pile at round end because it is locked gives "You: Queen of Chess stays in play (locked)". Each locked card is logged once per round end, when the round-end `DiscardPhase` begins (its state entry, before any discard; three card effects discard mid-round, so a discard move is not the trigger). It comes before the start-of-round unlocks that the same phase runs, so a Queen of Chess reads "stays in play (locked)" then "unlocked". Every lock change during an encounter is logged, whatever caused it. Locks outside encounters (shops, removal, deck choice, which lock cards only as a display) are not logged; they only show in the flag.
    - Effects that are neither damage nor a charm activation (tokens, value changes, burns, heals) are not attributed. Their results show in the diffs and card moves.
- **F. Frame stream.**
  - **Pause while unchanged.** After each readback the bridge compares the raw bytes with the previous capture's (exact equality, before encoding). An identical frame is not encoded and not sent. While frames are being skipped the bridge sends `{"event":"frame_idle","t":<unix ms>}` at most once per second. A `frames` call with fps > 0 clears the previous capture, so the first frame after it is always sent. The stream stays PNG (lossless pixel art, user decision 2026-10-16).
  - **Downstream.** `BridgeClient` validates and emits `frame_idle`. The hub records the time of the latest frame or idle and sends a transient `frame_idle` SSE event (never stored in `events.jsonl`). The page resets its "no signal" timer on a frame or a `frame_idle`. The decision-frame rule of §5.2 counts the latest frame as current when a frame or a `frame_idle` came within the last 2 s (an idle stream means the latest frame still shows the screen).
  - **Frame rate.** The code-writer measures, at viewer fps 5, 15, 30 and 60 with the bridge cap raised to 60: the game's own FPS, the delivered frame rate, and the bridge's per-stage times (readback, compare, encode, send). The default `viewer.fps` becomes the highest of those settings where the game's FPS drops by 5% or less and at least 90% of the requested frames arrive in a busy scene (an encounter with animations). If encoding is the limit, up to two encodes may be in flight, and frames are still sent in capture order. The measurements are written into this section.
  - As built: the capture is pipelined, with up to 3 readbacks and 2 encodes in flight. Captures are numbered and sent in capture order, and a readback that has not returned after 500 ms is dropped. The first build (one capture at a time) peaked at about 14 frames/s, because each frame waited for the readback (about 32 ms) and then the encode (about 13 ms). Ruling: a frame skipped as unchanged counts as delivered, since skipping is the intended behaviour. Measured in a busy scene (encounters at timeScale 4, animationSpeed 3; the game runs at 59.6 FPS with no frames):

    | viewer fps | game FPS | frames/s at client | sent + unchanged / requested |
    |---|---|---|---|
    | 15 | 59.7 | 13.7 | 95% |
    | 30 | 59.6 | 24.1 | 90% |
    | 60 | 59.6 | 43.4 | 89% |

    Readback latency is about 31 ms, the PNG encode about 12.5 ms on a worker, the send about 0.25 ms on the main thread, and the compare about 30 µs. On a still title screen at 60 fps, the bridge does about 56 readbacks/s, all unchanged. None is encoded or sent, a `frame_idle` goes out about once a second, and the game stays at 60 FPS. The 90% rule would pick 15 by a hair, but the game's FPS never dropped and 60 delivers three times the real frames, so the user's goal (the highest rate) decides: the default `viewer.fps` is 60, which is also the cap.
- **G. Cards shown by simple choice events** (user report, 2026-10-17: at Layoffs the agent saw only "Keep Left / Mass Layoffs / Keep Right" and their texts, chose blind, and lost its only Jack. After the choice the same three options were offered for one more turn, and the repeated pick was refused).
  - **Per-option cards.** A text option may carry `cards?: CardView[]`, the deck cards that choosing it removes. Schema: `textOptionViewSchema` gains an optional `cards: z.array(cardViewSchema)`. The bridge builds the views with `views.card_view(card, true)` from the hosted event's Card instances. Instances that are invalid or queued for deletion are skipped. Layoffs (`EventLayoffs`: `left_set`, `right_set`, mapped by the option card's `card_name`, not its index): Keep Left gets the right set, Keep Right gets the left set, and Mass Layoffs gets both. The option text is unchanged.
  - **Shown cards.** Other simple choice events whose on-screen cards matter but aren't tied to one option put them in `decision.shownCards?: { label: string; cards: CardView[] }[]`:
    - EventTrolleyProblem: `cards_to_lose`, labelled "Cards at risk".
    - EventTaxes and EventCounterfeiterCursed: `cursed_cards`, labelled "Cards on offer (one is taken at random)".
    - The other events in the reverse-engineer's list keep their current view.
  - **Readiness.** Layoffs deals its sets one card at a time after the option cards are live, and nothing signals the end. The event is ready only when `left_set.size() + right_set.size()` equals min(6, the non-tarot non-foil cards in `macro.player_deck`), and every set card is still (the existing tween test). Trolley, Taxes and Cursed: their array is non-empty, and every card in it is still. The decision fingerprint includes the set sizes.
  - **No re-offer after a choice.** After an `event:<k>` action on a SimpleChoiceEvent, that event node is not ready again until its decision fingerprint differs from the one the choice was made from. A multi-step event that deals new choices passes; the leftover option cards of a finished event don't. This complements `ends_event` and works for every hosted event. As built, the key is the option card instance ids plus chips, not the fingerprint, because the Keep click drops the deck size at once and would pass a fingerprint test. **Backing out of a picker** (run 20261018T070045Z-1, seq 67): Increase/Decrease opens a dismissable picker, and `back` pays nothing, so chips and option cards are unchanged and the key still matched. The event stayed "chosen", never became ready, and the act timed out. `SimpleChoiceEvent.perform` now connects the hosted event's `choice_controller.preview_dismissed` (one-shot), and the handler clears the chosen marker when it fires. Not yet run live: it needs a launch, which waits for the stream to end.
  - **Act results start fresh (all phases).** Seq 450-451 showed that the act result reused the pre-action settled decision, because the frame it used did not yet reflect the click. After any performed action, the settled decision is discarded. The act result waits for a new settle whose stable frames all come after the perform frame, and the old signature never counts as settled.
- **H. Live charm values and run-deck text** (user report, 2026-10-17: IX The Hermit, "deal 1 damage", took the foe from 17 to 8 HP. The cause was Dark Medal: its text says "You deal 1 extra damage", but its `extra_damage` had grown to 8 through "+1 extra damage this encounter" stacks. Advantage plays no part in damage).
  - **Charm state.** A lucky charm view (run and encounter sides) gains `state?: string`. It holds the charm's live value wherever that value differs from its printed text or isn't in it:
    - Dark Medal: "Currently +N extra damage", from `effect_resource.extra_damage`.
    - Spilled Milk: "Currently +N extra damage", only when `extra_damage` > 0.
    - Walking Under Ladder: "Currently +N extra damage", computed from missing HP with the LuckyCharmParameters constants (1 + one per 21 missing HP).
    - Alligator Teeth: "+3 damage while the foe has shield".
  - The bridge must never call `Utilities.get_damage_with_adders` to compute these: it plays charm activation animations as a side effect. The values come from the charm's resource and the constants.
  - Other charms with growing internal counters can be added the same way when found; their absence is not a bug.
  - **Run-deck text.** `Views.card_view_from_id` (used for `run.deck`) rendered `text: ""` for every card. It now renders the description from `CardList.CARD_DICTIONARY[id]` (`description`, `description_format`), keyworded the same way as `card_view_from_data`. `flags` stays empty there, since a deck entry has no live card.
  - **Spec fix.** The `text` comment in §3.1 ("" until the text renderer milestone) is obsolete: `text` is always the rendered description.
- **State at the 2026-10-17 commit (time-boxed before a stream).**
  - **Event crashes.** Trolley and Taxes crashed silently (0xC0000005) on some runs. The bisect over commits was intermittent: 26a8f4f passed, and ecb03c7 (which added the deck-idle tween test) and later commits crashed at least once. Tween guards (`is_instance_valid`, `is Tween`) were added before every tween method call in `Observer.deck_idle` and `Views.is_card_moving`. Trolley, Taxes and a plain encounter then ran clean once each. The cause is not confirmed.
    - **Resolved as game-side (reverse-engineer, 2026-10-17).**
      - **The race (inferred from timing and code):** a choice clicked while the event's `_ready` is still awaiting its card `movement_completed` (for Trolley, also the deck-lower animation) can crash the game.
      - **Quiet bridge (no per-frame reads):** clicking 0.5-1.5 s after the event appeared crashed 4 of 32 runs. Every crash came at the click or at the deck pick right after it. Clicking at 12 s crashed 0 of 10.
      - **Full bridge (6062d63):** 0 crashes in 22 runs. It offers no choice until the shown cards are still (G, readiness).
      - **Earlier harness crashes:** they predate that gate.
      - **Ruling:** the still-card gate is the fix. No bridge read was at fault.
  - **Post-stream follow-up (2026-10-17, done).**
    - Damage attribution follows E: the jump trigger is gone, and unmatched swords are logged with the "A card or charm" fallback. Live: one entry per RSVP hit, no duplicates.
    - Hardening: card snapshots and `_moves` hold instance ids, resolved with `instance_from_id` + `is_instance_valid`. Card bubbles are walked only during an encounter (harness ruling; group labels are still scanned everywhere). Event set cards are read with plain `get()`, and cards that are invalid, off-tree, queued for deletion or not visible in the tree are skipped before any view is built.
    - The Reward fingerprint now includes `InteractionState.current_state` and the skip button's `is_disabled`. It was listed as built at the earlier commit but had not been written.
    - Live checks: the Queen of Chess sequence (both sides: "locked", "stays in play (locked)", "unlocked") passes. Spilled Milk's `state` rises as its counter grows. Trolley and Taxes ran 3 times each, with clean exits and no 0xC0000005. The crash cause is still not confirmed.
  - **`dev_add_charm` follow-up (2026-10-17).** Live: Broken Mirror's 7 cards "161" are added and the post-encounter reward screen settles with no stall. Charm `state` matches H for Walking Under Ladder (+3/+4/+5 at 60/72/91 missing HP), Spilled Milk (absent at 0, then +1 to +3), Alligator Teeth and Dark Medal (base +1).
    - **Ruling on charm `state` sides.** `state` is read from the live charm node. A run-side view with no live node (outside an encounter) has no `state`; that is not a bug.
    - **Known gap: crash after a dev rebuild.** Two of four runs crashed silently (0xC0000005) at the charm pick in `event_lucky_charm_reward` when the sequence was: a natural charm pick, then `dev_add_charm` (which rebuilds every charm node), then another charm pick. Dev-only sequences did not crash. The cause is not confirmed. It may be the same intermittent event crash as Trolley/Taxes. Normal play never calls `dev_add_charm`.
      - The reverse-engineer's runs with every bridge per-frame read disabled still crashed, so this is game-side or caused by the rebuild itself, not a bridge read. The suspected mechanism, inferred from code only, is that `NavigationController.currently_focused_node` still points at a charm freed by the rebuild.
      - `_dev_add_charm` now calls `NavigationController.clear_currently_focused_node()` before the rebuild, as the game's own debug charm picker does.
      - Measured with the event-test sequence (dev add 31, then a pick): 0 crashes in 10 runs with the clear and 1 in 7 without. That does not separate the rates, so the fix is unproven.
    - **Not tested live.** The `skippedEffect: true` path (62, 40, 2), Dark Medal growth, Walking Under Ladder at exact multiples of 21, and the `bad_params` cases (covered by unit tests only).
- **I. The Collector's heal named the wrong card (user report, 2026-10-21).** The agent believed it was losing a different card than it did. The action label said "Burn Trap Card" while the game's log said "Deck: removed 7 of Hearts"; likewise "Burn X Wheel of Fortune" against "4 of Hearts", "Burn Card Sleeve" against "RSVP Card", and "Burn Sweep the Leg" against "Lucky 7". The heal amounts always matched, so only the card identity was wrong.
  - **Cause.** The handler looked the card up in the **live** run deck with the **event-start** index: `macro.player_deck[event.player_deck_card_indexes[position]]`. The game indexes a **snapshot** instead: `player_instanced_deck[player_deck_card_indexes[i]]` (`events/EventCollectorHeal.gd:79`), where `player_instanced_deck` is the deck as it was when the event started (line 34). Every burn calls `MacroController.logically_remove_card_from_deck`, which does `player_deck.remove_at` (line 1378), so the live deck shrinks while the index array still refers to the original positions. The handler also used the card's position in the **current** trade-card list (which shrinks too, since a burned card is hidden and freed at `on_Card_burn_complete`) as that index. Both errors bite from the **second** burn on; the first burn is right, because nothing has been removed yet.
  - **Ruling: name the card from the node.** The trade-card node is the ground truth. The game copies the real card into the trade card (`Utilities.initialise_copy_of_instanced_card` calls `set_card_id`, which sets `card_name` and `original_card_id`) and only afterwards overwrites `card_id` with the "175" Action Card placeholder (`events/EventCollectorHeal.gd:95`). The name survives, and the game's own hover shows `top_card.get_card_name()` (`HoverController.gd:60`). The handler therefore reads `card.get_card_name()` and `card.get("original_card_id")` from the node, with no index arithmetic at all, and the option carries the real card's `cards` view (§5.5 G) so the agent can see which deck card it is about to lose. The placeholder "a deck card" is kept for a name that cannot be resolved.
  - The other handler that reads a deck index, `EventTradeOffer`, names its cards from the card node and is unaffected. `EventCollectorHeal` was the only handler mapping a position into a deck.
  - The agent memory that recorded this mismatch as a property of the game ("Trade Offer labels and removed cards can differ") was deleted: the room shown as "Trade Offer!" is `vip_area_event_collector_heal` (the Collector's heal), not the real Trade Offer (`basement_event_trade_offer`). The memory was an `always` one, so it was in the prompt of every later run and would have kept telling the agent that a card it named was not the card it lost. No run happened between its last update (2026-10-20 20:34) and its deletion, so it did no actual harm yet.
- **J. Burned and shredded cards were never named (user report, 2026-10-21: the model was confused about Red Card's effect).** The log only ever said that a card "leaves the play pile" — never that it was burned, never that it was shredded, and never which card did it. A real run shows `You: Gerald from Riviera leaves play pile`, where Gerald is the card that burns the foe's scored card, and `Foe: I The Magician leaves play pile`, where The Magician burns itself. No entry in the log database said "burned" or "shredded" at all.
  - **What the game does.** `DeckController.burn_card` (line ~590) takes the card out of its pile, plays the burn animation and appends it to `burn_pile` (line 703). For a **shred** it also erases the card from `deck_storage` (lines 700-701), which is the run's card list; `shred_card` is `burn_card(card, true, true)` (line 730). So a card in `burn_pile` that is still in `deck_storage` was **burned** (out for the encounter, still in the run deck) and one that is not was **shredded** (out of the run deck for good). `deck_storage` is rebuilt from `macro.player_deck` at the start of every encounter (`GameController.gd:120`), so during an encounter it is exactly the run deck.
  - **Ruling.** A card that leaves a tracked pile and appears in the side's `burn_pile` is reported as a burn or a shred, not as a plain move: "Foe: Red Card burned 21 of Spades (gone for this encounter)" or "You: Trump Card was shredded (gone from your deck for good, 14 cards left)". "You" and "Foe" name whose card it was, as everywhere else in the log. A shred gives the count because the deck is one card shorter and the run deck is only diffed outside an encounter (the game rewrites `macro.player_deck` at the encounter's end, so the diff cannot see a mid-encounter shred). Each side counts its own deck: the player's is the run's deck, the foe's is the deck it was dealt, because the foe's cards are never in the run's deck and counting them together would call a foe's card shredded from the run's deck. A foe's shred says "gone from the foe's deck for good" with the foe's count. The cause is named only when it can be established: **the game records no cause of its own** (there is no `burned_by` anywhere in the decompiled project), so the bridge credits the card the other side played in the same act, and only when the burned card was in that side's play pile, which is what a card that burns another's played card targets. Three rules keep the guess sound:
    - The burn's text is written at the end of the act, not when the burn is first seen: the game fires the play effect a frame or two before the card's move shows up in the play pile, so the cause is not known at that moment.
    - A card the game burns on discard (the game's own `burns` flag in `CardList.CARD_DICTIONARY`, which `DeckController._burn_discarding_cards` acts on) was burned by the game, not by another card, so no cause is named for it.
    - A cause the agent cannot see is not given a name: a card played face down has no name to give, so the entry says "a hidden card burned Red Card". That tells the agent a card did it without inventing a name it cannot know, which is what a human player sees on the screen.
    When the cause cannot be established at all the entry says the card was burned, without naming a cause: a wrong cause is worse than none, because the agent would act on it.
    - **Known gap: the BURN_IS_SHRED modifier.** The high-stakes modifier 22 (`HighStakesParams.Modifier.BURN_IS_SHRED`) makes a plain burn erase the card from `deck_storage` as well, so the bridge reports it as a shred. The card really is gone from the run deck, so the report is true, but the game called it a burn. The modifier is off by default and the harness has no dev route to it.
    - **A card's value can be more than its printed value, and the log shows the live one.** The observation's card `value` is the card's live `card_value`, which is not always the number in `CardList.CARD_DICTIONARY`. Two game mechanics do this. A **hit** fires the card's *play* effect (`states/InputHit.gd:161`), so a card whose text reads "On play: +5 value" is worth 5 after a hit, not its printed 0. And a non-flexible card keeps its value when it is discarded and shuffled back into the draw pile (`DeckController.gd:479` restores only flexible cards), so a second hit adds 5 to the value it already has: 5 then 10, then 10 then 15. The score really counts that value, so the log's "Your score 14 -> 24" is right and the card really was worth 10. A new encounter resets it, because the deck is rebuilt from the printed values (`MacroController.gd:954` persists only the id, the x value and the art). The harness reports the live value faithfully; the agent memory that had generalised this into "treat it as a 10-point brick" was corrected to the rule instead.
  - **The primer.** `prompts/game-primer.md` had one line saying burned cards leave for the encounter and shredded cards leave for good, and nothing at all about Red Card. The piles section now ties the distinction to what the log says, and a new "Yellow Card and Red Card" section explains the pairing: Yellow Card (1) marks one of the foe's played cards with a small yellow icon and puts a Red Card (2) into your draw pile; Red Card burns every marked card in the foe's play pile, does nothing when nothing is marked (the log says it was blocked), and burns itself when discarded. Marking and firing take two turns, so a mark is wasted if the round ends first.
  - **The Origin keyword.** The game shows a card's origin in its keyword bubble as "Created by {card_name}." (`KeywordBubbleController.gd`), which is how a player knows that the Red Card in their draw pile came from the Yellow Card. The bubble is not part of the card's own description, so the bridge never showed it and the agent had no way to connect the two cards. The origin is now part of the card's `text` (`Views.card_text`): a card the game created reads "Created by I The Magician." and the Red Card the Yellow Card makes reads "Created by Yellow Card." The origin is read from the live card's `origin_card_id`; the game's other origins (the difficulty chips, the Dealer, the charms) are not cards and are left out.
  - **The Yellow Card's mark.** The game shows the mark as a tiny yellow icon on the bottom of the marked card (`CardTinyIconController.set_marking_icon`), so a player can see which card the Red Card will burn. The bridge never reported it, so the agent had no way to tell that the Red Card had a target. A card the Yellow Card marked now carries the `marked` flag (the card's `yellow_carded` is set by `Card.set_card_marking("189")`), and the foe's play pile is already in the observation, so the target is visible where it matters.
  - **The agent's memories.** A memory is deleted when it states something **false**; a memory that is true but that the harness failed to support is a log problem, not a memory problem, and the log is what was fixed. So `cards/4_of_a_kind` ("it only burns if discarded": card 307 has the game's `burns` flag), `cards/jackhammer` ("the card burns": `CardEffect222` calls `burn_card`), `cards/monterey_jack` ("shreds it permanently": `CardEffect225` calls `shred_card`) and `cards/trump_card` ("on discard it is shredded": `CardEffect161` calls `shred_card`) were all **kept**. `cards/yellow_red` was **deleted**: it says "Yellow Card was a Foil", and every card view of the Yellow Card in the run that wrote it (`20261020T184006Z-1`) shows `"foil": false`. A reward card *can* be foil (`ChoiceUI.gd:154` rolls for it), so the claim was plausible from the source alone; the run's own log settled it. `opponents/rocker` was kept: its Red Card sentence is true.
- **K. A created card could be reported as a shred (workflow finding, 2026-10-21).** The bridge decided "shredded" by counting the deck's cards by id: a card in the `burn_pile` was a shred when the deck still held a card of its id that the game had not taken. That test cannot tell a card the game **created** during the encounter from a deck card of the same id, because a created card was never in the deck and so is not in `deck_storage` either. The game creates cards whose ids the deck also holds: `CardEffect125` creates an Ace of Hearts ("040") and the Hearts deck holds one, `CardEffect154` creates "207"-"210" and `CardEffect128` creates "146"/"040"/"128", all with `card_does_burn = true`, so they reach the `burn_pile`. A created card could therefore be reported as "shredded (gone from your deck for good)" and could wrongly decrement the run deck's count of that id. No run had hit the case when it was found: the 7 shred and 73 burn entries in the log database were all event tests naming real deck cards.
  - **Ruling: a shred is a card that left the deck.** The game adds a card to `deck_storage` only when it builds the deck (`DeckController.gd:216`) and removes one only when it is shredded (`DeckController.gd:737`, via `_remove_card_from_deck`, which `burn_card` calls only for a shred). So the bridge keeps the card nodes each side's `deck_storage` has held during the encounter, and a card in the `burn_pile` is a shred when it was in that set and is no longer in `deck_storage`. A created card was never in `deck_storage` and so never enters the set, so it can only be a burn. The set is forgotten with the encounter, because the next encounter's deck is a different set of cards.
    - The set **grows** rather than being taken once, because a card can join the deck during the encounter: the Baseball Card shreds itself and puts a Card Sleeve and an Old Baseball Card into `deck_storage` (`CardEffect182.gd:53, 66`), and those really do join the run deck (the game rewrites `macro.player_deck` from `deck_storage` at the encounter's end, `MacroController.gd:954`). A one-shot snapshot would have missed them, so a shred of one of them would have been reported as a plain burn. It is the only card that adds to `deck_storage` during an encounter.
    - `deck_storage` is the game's only record of the difference: a burn and a shred play the same animation, land in the same `burn_pile`, emit the same signal, and set no flag on the card. The bridge's inference reads the only signal the game exposes.
  - `origin_card_id` is **not** used for this. The game sets it for cards a card created, but also for the Dealer's cards ("the_dealer"), the Triple Down and High Stakes cards, and the Lucky Charms, so it is not a "was created" marker. It is also empty for some created cards (`CardEffect324`'s Booster Pack) and set only after the card has moved for others (`CardEffect128`, `CardEffect226`, `CardEffect123`, `CardEffect188`), so it is unreliable in both directions. There is no other per-card marker: `Card.gd` has no `is_created` field, and `original_card_id` is the card's own id for every card. The deck membership is the sound test.
  - The foe's deck is its own, so a foe's shred says so: "gone from the foe's deck for good" with the foe's count, not "gone from your deck".
  - **The other things the game does with a burn are not signals.** A burn and a shred play the same animation, land in the same `burn_pile`, emit the same `burn_completed` signal, and set no flag on the card; `num_cards_burned` counts both. The Barnstar charm can cancel a plain burn but never a shred (`DeckController.gd:610-615`), and a cancelled burn never reaches the `burn_pile`, so the bridge correctly sees nothing.
  - **The two cases the game forces on the bridge.** The High Stakes modifier `BURN_IS_SHRED` ("Highly flammable", `DeckController.gd:699`) turns every burn into a shred, so the bridge reports a shred where the game called it a burn; the card really is gone from the run deck, so the report is true, and the modifier is off by default with no dev route to it. The Raven charm shreds duplicate cards at the very start of the encounter (`StartOfEncounterActions.gd:159-213`); that happens after the dialogue is cleared, so the cards are still in `deck_storage` when the bridge first sees them and are correctly reported as shreds.
  - Checked live: an encounter with the Red Card and the 4 of a Kind in the deck logged `Foe: Red Card was burned (gone for this encounter)`, a card the Yellow Card created, correctly named as a burn and not a shred. The Empress's created Ace of Hearts was tracked as "draw pile -> play pile -> discard pile" and never called a shred.
- **L. The default config's model moves, and two things assumed it would not (2026-10-21).** The default config was switched to a temporary free OpenRouter model (commit `fe48d15`) because the old one was paid for, and the user changes that model as better ones appear.
  - The config test asserted the default was the DeepSeek configuration, so it failed as soon as the model changed. The test now asserts only what does not change with the model (the backend is one of the two, the key matches the backend, the model is a non-empty string, the effort is one of the allowed set, and the shared defaults), and the two named configs are checked for their own values. The default's model is never asserted.
  - `npm run cli -- import-logs` scrubs the API keys out of the legacy per-run files it imports, and it gathered them from a hand-kept list of config files. `config/agent.memtest.json` was not on that list, so the DeepSeek key was never scrubbed. The list is now the `config/` directory itself: every `*.json` in it is loaded as an agent config and the key its `apiKeyEnv` names is collected, so a config added later cannot leak its key. A file that is not a valid agent config contributes nothing.
- **Testing.** Bridge changes are checked live with the reverse-engineer's seqs as the cases: an encounter where HP changes (run HP equals encounter HP), Card Removal, Sofa Sleeper, the Unchosen shop, Go Fish, the 4-card and 8-card shops (dev room jumps through `event-test`). The game log is checked live on an encounter with a stand, a bust, damage and an RSVP blocked bubble if one can be arranged. Unit tests cover the new `game` entries in the `## Result` rendering and the feed, the `frame_idle` line in `BridgeClient`, the hub's idle event and decision-frame rule, and the page's no-signal reset. No SCRIPT ERROR in the game log.
  - **A live run is the only gate that catches every parse error.** A syntax-only GDScript parse check (gdtoolkit's `gdparse`) exits 0 on a file with a **duplicate function** and on one that calls an **undefined method** — both are parse errors the engine reports, and either one stops the whole bridge from loading. The launcher fails the handshake on the `SCRIPT ERROR` in the game log, so the live run is what catches them. A duplicate function and a call to a helper that lives on another object (`Views._prop` called as if it were the caller's own) both reached the game this way while a parse check passed.

### 5.6 DeepSeek backend (milestone 8)

User decision (2026-10-17): DeepSeek is a second backend (`DEEPSEEK_API_KEY` in `.env`); cost disappears from the viewer because DeepSeek reports none. It was the default for `agent` runs until 2026-10-20, when the default config moved to a temporary free OpenRouter model; it now lives in `config/agent.memtest.json`. The rest is a harness ruling. The client is `src/deepseek/client.ts`. The provider-neutral pieces (the `ChatModel` types, the stub, the transport helpers) moved to `src/chat/`. Each client keeps its own request-body builder, envelope schema and stream assembler: the APIs differ in exactly the parts a base class would try to share.

- **Config.** `config/agent.memtest.json` is the DeepSeek configuration: `backend: "deepseek"`, `model: "deepseek-flash"`, `apiKeyEnv: "DEEPSEEK_API_KEY"`, `providerRouting: {}`, `includeReasoningInHistory: false`, with the same loop and viewer settings as before. It also uses its own scratch profile (`profile: "memtest"`, `freshProfile: true`, `unlockAll: true`, its own memory database), so a memory test never touches the main profile or the real memories. `config/agent.openrouter.json` holds the Xiaomi/OpenRouter values with `backend: "openrouter"`, and `config/agent.json` is the default the user changes the model in. No new CLI flag: `npm run cli -- agent --config config/agent.memtest.json` runs the DeepSeek backend. `scripts/launch.ps1 -Config <path>` passes the file through and reads its `viewer.port`.
- **Endpoint and headers.** `POST https://api.deepseek.com/chat/completions`; `Authorization: Bearer <key>` and `Content-Type: application/json` only (no OpenRouter attribution headers).
- **Request body.** `model`; `messages` reduced to `{ role, content }` (a `ChatMessage.reasoning` is never sent back, because DeepSeek rejects input that carries `reasoning_content`; the DeepSeek config also turns `includeReasoningInHistory` off); `max_tokens`; `reasoning_effort` mapped from the config's effort set: `max`→`max`, `xhigh`/`high`/`medium`→`high`, `low`/`minimal`→`low`, `none`→`none` (an unknown effort throws); `temperature` only when non-null; `stream: true` plus `stream_options: { include_usage: true }` when streaming (without it a stream carries no usage); `response_format: { type: "json_object" }` whenever a response schema is requested, because DeepSeek has no `json_schema` mode. The answer instruction already contains the word "JSON", which is DeepSeek's JSON-mode requirement. `providerRouting` is not a DeepSeek field and is ignored.
- **Response.** `message.content`, `message.reasoning_content` → `reasoning`, `finish_reason`, `id` → `generationId`, `provider: null`. Usage: `prompt_tokens`, `completion_tokens`, `completion_tokens_details.reasoning_tokens`, and `cachedTokens = prompt_cache_hit_tokens ?? prompt_tokens_details.cached_tokens ?? 0`. DeepSeek reports no cost, so `costUsd` is always null; the loop counts it as $0, warns once, and the budget never triggers.
- **Retries and errors.** The same policy as OpenRouter: retry network errors, 408, 429, 500 and 503 with exponential backoff from 2 s and `Retry-After`; final on 400/401/402/422 and other 4xx. Errors are parsed from the OpenAI-style `{"error": { message, type, code }}`, and the key is scrubbed from every message.
- **Streaming.** The same SSE reader as OpenRouter. `data: [DONE]` ends. `delta.content` and `delta.reasoning_content` are concatenated. The usage chunk has empty `choices`. Early ends, mid-stream error chunks and the finish reasons `insufficient_system_resource` and `aborted` are retried; a 4xx stream error is final. The assembled `raw` uses the non-streaming shape with `reasoning_content`. A caller abort wins over a server-reported `aborted`.
- **Viewer.** Cost was removed from the viewer entirely (the tile, the totals and the event fields), because DeepSeek reports none. Cost remains in `turns.jsonl` and `summary.json`.
- **Testing.** `src/deepseek/client.test.ts` mirrors the OpenRouter client tests, plus the DeepSeek-specific body mapping (effort, `json_object`, `stream_options`, no reasoning in the messages) and usage (`prompt_cache_hit_tokens`, null cost). `src/chat/transport.test.ts` covers the moved retry-after parsing. `src/agent/config.test.ts` loads all three committed config files, and asserts the default's model-independent fields only, so the user's model changes do not break the test. The live check is a short real DeepSeek run; the OpenRouter path is checked with the stub model.

### 5.7 Memory (milestone 9)

User request (2026-10-17): the agent saves text memories that later runs recall. Memories form a hierarchy. The agent sets the conditions that load a memory; a memory with none is loaded by hand. User decisions: the children's titles are always listed, and loading a parent never loads its children; the agent may write on any turn, and the final turn asks for lessons; saving over an existing path overwrites it, deletes are hard, and no history is kept. The rest is a harness ruling.

- **Store.** `src/memory/store.ts`, SQLite file `data/memory.sqlite` (git-ignored, separate from the log database so wiping logs never touches memories). Table `memories(path TEXT PRIMARY KEY, title, text, conditions JSON, created_at, updated_at, author_run_id, author_model)`.
  - A path is 1 to 6 `/`-separated segments, each `[a-z0-9][a-z0-9_-]*`, at most 120 characters. The parent is the path prefix.
  - Saving a child creates any missing ancestors as empty notes (text "", no conditions, title from the segment), in the same transaction and only if the save itself is valid (user decision, 2026-10-18: a real run's eight saves all failed on missing parents). Deleting a memory with children is refused.
  - `title` is at most 100 characters, `text` at most `memory.maxTextChars`.
- **Conditions.** A memory has a list of `{ kind, id }`, combined with OR. An empty list means hand-loaded only. `activeConditions(observation)` (`src/memory/conditions.ts`) is pure and yields keys such as `card_owned:305`.

  | kind | true when |
  |---|---|
  | `always` | always (no id) |
  | `floor_offered`, `foe_offered`, `card_offered`, `chip_offered`, `charm_offered` | `decision.offers` (§3.1) has an entry of that kind and id |
  | `foe_playing` | `encounter.opponent.roomId` |
  | `card_owned` | `run.deck[].id` |
  | `card_in_foe_deck` | the visible `encounter.opponent.deck[].id` (encounters only, by the visibility rule) |
  | `chip_owned` | `run.relics[].id` plus `encounter.player.relics[].id` (the second set covers Chip off the Old Block's copies) |
  | `charm_owned` | `run.luckyCharms[].id` |
  | `charm_foe_owned` | `encounter.opponentSide.luckyCharms[].id` |

  Ids are the ones the agent sees in observations. Saving checks the id format per kind (three digits for cards and chips, an integer for charms, a snake_case key for foes and floors); there is no catalogue to check against.
- **Answer format.** `{"actionId": "...", "memory": [ops]}`; `memory` is optional (nullable in the strict schema). Ops: `save` (`path`, `title`, `text`, `conditions`; creates or overwrites), `edit` (`path`, `old`, `new`; `old` must occur exactly once in the text, and the title and conditions stay), `conditions` (`path`, optional `add` and `remove` lists of `{kind, id}`; user request, 2026-10-18, so a forgotten condition can be fixed later: `remove` applies first, then `add`; adding a present condition is a no-op; removing an absent one is an error and changes nothing; the list may end up empty; title, text and author are unchanged). `delete` (`path`), `load` (`path`). Ops run after parsing and before `act`. They are independent of the action: a bad op never invalidates the move, and a refused act does not undo ops.
- **What the agent sees.**
  - **System prompt:** a `## Memory index` (every path with its title and conditions, one line each), then the full text of every `always` memory. It is built once at run start so the prefix stays cacheable.
  - **Auto-load:** before each move message, memories with an active condition that are not yet loaded in the current history go into a `## Memories` section ahead of `## Observation`. Each shows its path, title and text, not the condition that fired (user decision). The loaded set is cleared at a summary reset, so memories that are still active load again. A memory saved this run counts as loaded. The post-summary message carries a fresh index if it changed.
  - **Result:** the next `## Result` gets a `## Memory` block with one line per op (`saved foes/bard`, `error in op 2: ...`). A `load` puts the memory's full text there.
- **Final turn.** `prompts/final-turn.md` asks the agent to record lessons as memory ops. If any op fails, the agent is asked once more with the errors (this counts toward `maxInvalidRetries`). The action stays `rejoice`/`grieve` and the outcome never changes.
- **Summary turn.** The history is about to be replaced, so the summary request (user decision, 2026-10-18: a real run summarised without writing a single memory) carries `summaryMemoryPromptFile` (`prompts/summarize-memory.md`) after the summary prompt when memory is enabled. The reply may open with one fenced block marked `memory` holding a JSON list of the same ops as an answer. The harness parses the first such block (`src/agent/summary.ts`), removes it from the summary text, and applies the ops only once the summary is accepted (an empty summary is retried without applying them). A malformed block gives one error result and the summary is still used. The results go into the `## Memory` block of the reset message, in the order summary, `## Memory`, the index (if the ops changed it), then the pending move. `TurnRecord.content` of a summary turn is the raw reply, block included. With memory disabled the block is not parsed.
- **Config.** `memory: { enabled, database, maxTextChars }` (`true`, `"data/memory.sqlite"`, `2000`) in both agent configs. With `enabled: false` there is no index and no auto-load, and `memory` in an answer is ignored with a notice.
- **Memory browser** (user request, 2026-10-18: a way to read what the agents wrote). `npm run cli -- memory view [--port <n>]` serves `memories.html` from `dist/viewer-web` on `127.0.0.1`, by default at `viewer.port + 1` so it never clashes with a run's live viewer. It is a server of its own (`src/viewer/memory-server.ts`, run by `memory-view.ts`), with no hub, game or model. `GET /api/memories` returns `{ database, memories }` and reads the store on every request; the page (`web/memories.ts`) polls it every 5 s, so a memory saved by a running agent appears without a reload. The page has a search over path, title, text, author and conditions, a Tree/Recent sort, and a detail pane with the conditions, author model and run, timestamps, the text as Markdown (or raw) and links to the parent and children; the selection is kept in the URL hash. The list logic is pure and tested (`memory-browse.ts`). It is read-only: the page itself edits or deletes nothing (the CLI's `memory delete` can).
- **Deleting a memory** (user request, 2026-10-21: a memory that records a harness bug misleads every later run, and `memory clear` would throw away all the others with it). `npm run cli -- memory delete <path> [<path> ...]` deletes the named memories through the same `MemoryStore` the agent uses, so the store's own rules apply: a memory with children is refused, and an unknown path is reported. Each path is reported on its own line, and the exit code is 1 when any path was not deleted. A memory that encodes a harness bug is removed this way rather than edited, because the agent wrote it and the harness has no better answer than the truth it can observe.
- **Records.** The viewer gets a `memory` event `{ seq, loaded: [{path, title}], ops: [{op, path, ok, error?}] }`, stored in `events`. The feed shows small rows naming the memory only, with no reason it loaded. `TurnRecord` gains `memoryOps` and `memoryLoaded`.

### 5.8 Log database (milestone 9)

User request (2026-10-17): the JSONL logs are too large, so they move into SQLite. A full run was 14 MB of `turns.jsonl` plus 8 MB of `events.jsonl`, with the observation stored in both. Engine: `node:sqlite` (`DatabaseSync`), built into Node 22.23, so there is no new dependency. The one `ExperimentalWarning` it raises is filtered in the CLI.

- **File.** `output/logs.sqlite` (`LOGS_DB_PATH`), WAL mode, schema versioned with `PRAGMA user_version`. Payloads are JSON compressed with `zlib.zstdCompressSync`.
- **Tables.** `runs` (id, kind `agent|smoke|event-test`, started/ended, model, outcome, `config`, `summary`, `debug`, `frames_dir`); `turns` (run, n, plain columns for kind, seq, phase, action, tokens, cost and latency, plus the full `TurnRecord` as `record`); `events` (run, n, t, type, seq, `body`); `records` (smoke and event-test lines); `game_logs` and `game_log_chunks` (the game's stdout and stderr, in order). A run's id is its former folder name, or `smoke-<iso>` / `event-test-<iso>`.
- **Writers.** `LogStore` (`src/logs/store.ts`) implements `RunRecorder`, `RunEventStore` and the config and summary writes, replacing the file writing in `RunArtifacts`. Every payload goes through `scrub()`, so the API key never reaches the database. Decision frames stay PNG files in `output/agent-runs/<id>/frames/`. The launcher pipes the game's stdout and stderr into `game_log_chunks`, always drained, and records the exit code. `findScriptErrors` reads the text from the database.
- **Readers.** `view` takes a run id or a run folder (the basename is used) and replays from `events`. `runs list` and `runs export <id> [--out dir]` (writes the old JSONL files back for inspection) are new. `import-logs` is idempotent: it loads `output/agent-runs/*/`, `output/runs/*.jsonl` and `output/logs/game-*.log`, skips run ids already present, deletes nothing, and prints row counts.

### 5.9 Harness-chosen starting deck (milestone 9)

With `startingDeck.mode = "harness"` (agent config), the model is never asked about `deck_selection`: the agent loop acts on that screen itself, with no model request and no change to the history. The steps follow what a human does (found by reading the game, 2026-10-18):

1. Click the first deck of `startingDeck.priority` that the screen offers as `deck:<id>`. If none is offered, take `random_deck`, else the first `deck:` action. Only unlocked decks are ever offered.
2. After the next settle (the deck has splayed): `difficulty:<n>` for `startingDeck.difficulty` if that chip is offered, else the lowest offered chip (a `null` difficulty means that too), else `confirm_deck` (a profile with no difficulty chips yet shows a confirm button instead). `back` is never used. More than 6 automatic actions in a row fail the run (`agent_error`).
3. The model's first message after this carries a `## Setup` line naming the chosen deck and difficulty. A viewer event `setup` `{seq, actionId, label, reason}` is stored with the other events and shows as a small row in the feed. These actions are not counted in `maxDecisions`.

`mode = "model"` is the old behaviour. A profile with a saved run offers `continue` on the title and never reaches deck selection, so nothing happens there.

Unlocks: the decks and their conditions are in `singletons/DeckList.gd` (`get_deck_unlocked_status`). A fresh profile only has Hearts (and no difficulty chips). The three other suits unlock once a Hearts run has been started, and the rest need wins (Nothing: any suit; Glitched: Nothing; Random and Signature Glitched: Glitched). The default priority runs from the most chaotic deck down: `glitched_signature` (13 Glitched Cards, each of which becomes a random obtainable card when played), `glitched` (4 of them plus Nothing cards), `random` (13 random cards), then the odd small decks (`wizard`, `fortune_teller`, `giant_rat`, `birthday`) and `nothings`. `unlockAll: true` makes the launcher set `unlock_all=true` under `[Settings]` in the harness profile's `player_settings.cfg` before the game starts, which unlocks every deck, High Stakes and all five difficulty chips. It is meant for scratch profiles (`config/agent.memtest.json`); it only ever touches `%APPDATA%\DnDG_harness_*`.

## 6. Milestones

1. **Scaffold and observation.** Repo tooling, protocol types and schemas, BridgeClient, launcher, and Bridge.gd with `hello`, `observe` (phase detection plus run state) and `configure`. Done when the CLI launches the game and shows `phase:"title"`.
2. **Core actions.** Title, deck selection, encounter (hit, stand, hand, play pile, charms), encounter choices, rewards, room choice, simple choice events and run end. Adds settledness, `wait`, `act` and the smoke runner. Done when a trivial policy plays from new game through several encounters without manual help.
3. **Long tail.** Adapters for unique-UI events, land card choice, rendered card and relic text, and error-message capture for rejected actions.
4. **Agent loop** on OpenRouter.
5. **Viewer** (§5.2): bridge frames, the live page and replay.
6. **Streaming replies** (§5.3): reasoning shown in the viewer as it arrives.
7. **Fixes from the first full run** (§5.5): correct run HP, no stale shop or deck data, shops ready only when stocked, the game log, and the paused, faster frame stream. Done in three batches: A–D, E, F.
8. **DeepSeek backend** (§5.6): the shared `src/chat/` layer, a DeepSeek client, DeepSeek as the default backend, and the viewer without a cost tile.
9. **Memory and log database** (§5.7, §5.8). Done in three batches: A the log database, B the bridge ids the conditions need (`offers`, `encounter.player.relics`, §3.1), C the memory system.

## 7. Milestone 2b deviations and decisions

- **Opponent charms are not offered.** The recipe does not verify that a human can click an opponent's charm, so `activate_opponent_charm:<i>` is omitted.
- **Cardinal charm reward reveal is not handled.** Its foresight text is code-read only; the card stays shrouded until a reveal is chosen.
- **Facedown reward cards** (facedown but not shrouded) are offered as `Take the face-down card`. This behaviour is code-read only and not runtime-tested.
- **Hit and stand labels are unchanged** (`Hit: draw a card`, `Stand: end your turn`). Hit is refused by the bridge while Jimbo blocks plays, as the game does.
- **Relic clickable flag is static.** In the run state it reports whether the relic can be clicked at all (001, 002); whether a click is possible now is in the encounter actions.
- **Opponent deck** is read from `original_deck_data` without opening the preview, so the shown cards are the deck's build order, not the shuffled draw order. Cards whose description depends on the live deck controller may differ slightly from the in-game text.
- **Encounter error text** is read in this order: card error labels on both play piles and the hand, the advantage and chip counters, the no-cards label, then any shown `error_label` group node.
- **Settledness.** An observation or action only reports a decision that matches the settled frame, so a phase is never paired with a decision from an earlier frame. The smoke runner re-decides (up to three times) when an action is refused as not settled.
