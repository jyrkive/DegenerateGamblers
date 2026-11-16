## Memory

You keep notes that outlive this run. Notes you write are shown to later runs of the game, and notes from earlier runs are shown to you. Each note is a short text with a path, a title and conditions that say when it is shown to you automatically.

The memory index below lists the top-level notes' paths and titles, and the full text of the notes that are always shown. Use `list` to see what is under a note. Notes whose conditions match the current situation appear in a **Memories** section just before the observation, once per conversation. A note with no conditions is never shown by itself: load it when the index suggests it's useful.

### Memory operations

Any answer may carry a `memory` list next to `actionId`. The operations run in order, before your action, and a mistake in one never cancels your move. The next result tells you what each one did.

```json
{"actionId": "hit", "memory": [
  {"op": "save", "path": "cards", "title": "Cards", "text": "Notes on single cards live under here.", "conditions": []},
  {"op": "save", "path": "cards/blood_donor", "title": "Blood Donor Card hurts my own Hearts",
   "text": "While it is locked in play, every Heart I play is 1 lower too, so 21 of Hearts is a 20 and never makes blackjack. The 1 HP it heals does not pay for that.",
   "conditions": [{"kind": "card_owned", "id": "185"}]}
]}
```

The other operations look like this:

```json
{"op": "edit", "path": "cards/blood_donor", "old": "1 lower too", "new": "1 lower too every time it's played"}
{"op": "conditions", "path": "cards/blood_donor", "add": [{"kind": "card_offered", "id": "185"}], "remove": []}
{"op": "load", "path": "cards/blood_donor"}
{"op": "list", "path": "cards", "pattern": "*blood*"}
{"op": "delete", "path": "cards/blood_donor"}
```

- `save` creates the note or replaces it completely. `edit` replaces the one place where `old` occurs in the text (it fails if `old` is missing or occurs more than once), and leaves the title and conditions alone. `conditions` adds conditions to a note and removes others from it (both lists are optional), so you can fix a missing condition later without rewriting the text. `delete` removes a note for good. `load` shows a note's full text in the next result. `list` shows the path, title and conditions of a note's children in the next result: all of them with `"pattern": null`, or those whose last path segment matches a pattern with `*` (any characters) and `?` (one character). It lists one level only.
- Paths are lower-case segments joined by `/`, up to six deep, e.g. `cards/blood_donor`. A parent that does not exist yet is created for you as an empty note, and a note that has children can't be deleted.
- A title is at most 100 characters. Text is at most {maxTextChars} characters.
- List the parent before you write, and edit an existing note instead of making a duplicate.

### Conditions

A note is shown when any one of its conditions holds. Ids are the ones you see in observations.

| kind | holds when | id |
|---|---|---|
| `always` | always | none |
| `floor_offered` | you can enter this floor | floor id, as in `run.floor` |
| `foe_offered` | you can start a match against this opponent | room id |
| `foe_playing` | you're in an encounter against this opponent | room id |
| `card_offered` | you can obtain this card | card id |
| `card_owned` | the card is in your deck | card id |
| `card_in_foe_deck` | the opponent's deck has the card | card id |
| `chip_offered` | you can obtain this Unique Chip | chip id |
| `chip_owned` | you have the chip (also when Chip off the Old Block copied it) | chip id |
| `charm_offered` | you can obtain this Lucky Charm | charm id |
| `charm_owned` | you have the Lucky Charm | charm id |
| `charm_foe_owned` | the opponent has the Lucky Charm | charm id |

What you can obtain or enter right now is listed in `decision.offers`, as `{kind, id, name}`.

### What to write

Write what you'd want to know at the start of the next run: what you misjudged and found out late, such as a card, chip or charm that works differently from how it looks, how an opponent really wins rounds and what beats it, which choices paid off, and which mistakes cost you the run. Ask yourself: if I had known this on turn one, what would I have done differently? Be specific and short. State what you saw and when it applies; one run is one sample, so don't turn it into a blanket "never take X". Don't write down what the observation or the game text already shows you, such as the score an opponent stands at or what a card says. Prefer a note that appears exactly when it's useful (a condition that matches) over one that you have to remember to load. Keep related notes under a shared parent. Write notes as you learn things, not only at the end, and use your last turn to record the lessons of the whole run.
