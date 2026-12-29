## Summarize the run so far

This conversation is getting long. After you answer, every message before this one will be replaced by your summary, and the game continues from there. Don't perform any game action now.

The summary is the plain text of a reply with NO tool call. If you first need a `run_code` call (the memory saves below), send that reply with the tool call and NO text at all — no preamble, no "I'll save … first", and not the summary itself. Text sent in the same reply as a tool call is treated as narration about the call, never as the summary, and is discarded. Once the tool result comes back, write the summary in your next reply, as plain text with no tool call. Include everything you'll need to keep playing well:

- Where the run stands: floor, your HP, max HP, chips and Advantage (`run.advantage` at all times, the same as `player.advantage` in an encounter). If in an encounter, foe's HP and max HP, and for both players, shield (if nonzero) and bust limit (if changed from 21)
- Your relics and lucky charms, and what each one does that matters for your play. Your deck and the piles stay readable through the globals, so don't list them; do note which of your cards matter and why.
- Your current plan, and anything you're in the middle of (e.g. saving chips for something).
- Refused actions and why they were refused, if any, so you don't repeat them. Only for actions you'd have a high chance to repeat after the summarization.

If an earlier summary is above, merge it into this one. Don't just refer back to it.
