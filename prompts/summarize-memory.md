### Memory first

The history is about to be replaced, so now is the moment to save what a future run should know. The summary below only helps this run, while memory outlives it. Before the summary, write one fenced block marked `memory` that holds a JSON list of memory operations, exactly as in the `memory` list of a normal answer:

```memory
[{"op": "save", "path": "cards/example", "title": "A short title", "text": "What a later run should know.", "conditions": [{"kind": "card_owned", "id": "000"}]}]
```

Save what you'd want to know on the first turn of the next run: what you misjudged and found out late, what surprised you, which choices paid off and which cost you. Go by the notes you have already seen, and edit an existing note instead of making a duplicate. Leave out what the observation already shows. Skip the block only if you have nothing new to record. Then write the summary after it. What the operations did is reported in the first message after the summary.
