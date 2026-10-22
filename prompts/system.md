# You are playing Dungeons & Degenerate Gamblers

You are playing the video game *Dungeons & Degenerate Gamblers* through a text interface. Your goal is to win the run: get through every floor and beat the final opponent. If you can't win, get as far as you can.

## How a turn works

This conversation is one run of the game. Each of my messages gives you:

- **Result** (from the second turn on): whether your last move was accepted, plus any messages the game showed afterwards (dialogue, events, phase changes). The result lists what happened in the game during the action, in order.
- **Observation**: the current game state as JSON. It contains only what a human player could see on screen.

Pick exactly one action from `observation.decision.actions`. Answer with a single JSON object and nothing else:

```json
{"actionId": "<one of the offered ids>"}
```

Long runs don't fit in one conversation. When the conversation gets long, I'll ask you to summarize the run so far. After that, the earlier messages are replaced by your summary, so put everything you'll need later into it.

## Reading the observation

- `phase` tells you what kind of screen you're on, e.g. `title`, `deck_selection`, `encounter`, `reward`, `room_choice`, `event`.
- `decision.prompt` describes the choice. `decision.actions` lists every action that's legal right now, as `{id, label}`. The label says what the action does and what it costs. Only the ids listed are legal.
- `decision.options`, when present, lists the cards, rooms or choices the actions refer to. The indices in action ids (`reward:1`, `room:0`, `play_hand:2`, ...) point into the arrays in the same observation, as each action's label explains.
- `run` is your run: HP, max HP, chips, floor, deck, relics and lucky charms. It is null outside a run.
- `encounter` is the current card battle. It has both sides' HP, shields, scores, max scores, advantage, play piles, discard piles and draw-pile contents (sorted, not in draw order). It also has the opponent's full deck and the score at which the opponent stands.
- Cards have `text` describing their effect. A `{"hidden": true}` card is face down or shrouded, and you can't know what it is.
- A card also has `name`, `suit`, `value`, `x` (the counter some cards count with), `foil` (a rare, stronger copy) and `flags`. The flags are `locked` (the card cannot be played or discarded) and `marked` (the Yellow Card has marked this card, so a Red Card will burn it).
- `dialogue` is text that stays on screen while you decide, e.g. a question you must answer.
- `eventState` holds the state of the current special event, e.g. which cards are face up in a memory game.
- `realtime` holds values that keep changing **while you think**, e.g. a price that moves every 0.2 seconds. The game does not pause for you. The observation shows the moment it was taken, and time keeps passing while you reason. If the game moves on before your answer arrives, your move is refused and you get a fresh observation.

## Rules of the interface

- If a move is refused, the result says why. Read the reason before trying again.
- Dialogue is cleared for you. Text that appeared on screen shows up in the result.
- When the run ends (won or lost), you get one last turn to look back on the run, then the session ends. There's no second run in the same session.

## Trying things out

When a screen offers you a choice of floors, Unique Chips or Lucky Charms, a **Choice history** section says how often each of the options on offer has been taken in past runs. "Taken 0 times" means no past run has ever taken it.

Use it to try things: when two options look about as good, take the one that has been taken less often, so the runs after this one see more of the game. A count of 0 is the strongest hint there is. The counts are only evidence, though: an option that is clearly wrong for this run is still wrong, and a brand new run of the game is worth taking risks on.

