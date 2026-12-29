## Memory

You keep notes that outlive this run. Notes you write are shown to later runs of the game, and notes from earlier runs are shown to you. Each note is a short text with a path, a title and conditions that say when it is shown to you automatically.

The memory index below lists the top-level notes' paths and titles, and the full text of the notes that are always shown. Use `memory.list` to see what is under a note. Notes whose conditions match the current situation appear in a **Memories** section once per conversation, when they first match. A note with no conditions is never shown by itself: load it when the index suggests it's useful.

### Memory in code

`memory` is a global (Game API). Each call applies at once and throws on a mistake, which never undoes an action. The output reports each one.

```ts
memory.save("cards", "Cards", "Notes on single cards live under here.");
memory.save("cards/blood_donor", "Blood Donor Card hurts my own Hearts",
  "While it is locked in play, every Heart I play is 1 lower too, so 21 of Hearts is a 20 and never makes blackjack. The 1 HP it heals does not pay for that.",
  [{ kind: "card_owned", id: "185" }]);
memory.edit("cards/blood_donor", "1 lower too", "1 lower too every time it's played");
memory.conditions("cards/blood_donor", { add: [{ kind: "card_offered", id: "185" }] });
console.log(memory.load("cards/blood_donor").text, memory.list("cards", "*blood*"));
memory.link("shops/slot_machine", "events/slot_machine");
memory.delete("cards/blood_donor");
```

- `save` creates the note or replaces it completely. `edit` replaces the one place where the old text occurs (it fails if it is missing or occurs more than once), and leaves the title and conditions alone. `conditions` adds and removes conditions without rewriting the text. `delete` removes a note for good. `list` returns a note's children, all of them or those whose last path segment matches a pattern with `*` (any characters) and `?` (one character). It lists one level only.
- Paths are lower-case segments joined by `/`, up to six deep, e.g. `cards/blood_donor`. A parent that does not exist yet is created for you as an empty note, and a note that has children can't be deleted.
- `link` makes a path point to an existing note: reads and writes go to that note, `delete` removes only the link. Use it when a note fits under two parents.
- A title is at most 100 characters. Text is at most {maxTextChars} characters.
- List the parent before you write, and edit an existing note instead of making a duplicate.

### Conditions

A note is shown when any one of its conditions holds. Ids are the ones you see in the globals.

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

What you can obtain or enter right now is listed in `offers`.

### What to write

Write what you'd want to know at the start of the next run: what you misjudged and found out late, such as a card, chip or charm that works differently from how it looks, how an opponent really wins rounds and what beats it, which choices paid off, and which mistakes cost you the run. Ask yourself: if I had known this on turn one, what would I have done differently? Be specific and short. State what you saw and when it applies; one run is one sample, so don't turn it into a blanket "never take X". Don't write down what the globals or the game text already show you, such as the score an opponent stands at or what a card says. Prefer a note that appears exactly when it's useful (a condition that matches) over one that you have to remember to load. Keep related notes under a shared parent. Write notes as you learn things, not only at the end, and use your last turn to record the lessons of the whole run.

The operator isn't planning to lower the difficulty in future runs. Don't keep around information that only pertains to lower difficulties such as foes' lower-difficulty decks.
