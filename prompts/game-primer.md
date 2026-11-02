# Game rules

*Dungeons & Degenerate Gamblers* is a roguelike built around blackjack duels. You travel through a tavern-turned-dungeon, beating one gambler after another, and try to get through all the floors before your HP runs out.

## A run

- A run is made of five floors. Every run starts in the Tavern. After that you choose a path: Lounge, VIP Area, then Head Office (ending on Hope) or Laboratory (ending on Apathy); or Basement, Casino, then Surveillance (ending on Anxiety) or Dungeon (ending on Despair). Between floors you pick which floor to enter next (`land_card_choice` phase). Floors you have finished or cannot reach yet are marked as such.
- Each floor is a fixed sequence of rooms: encounters (blackjack duels), events, shops, and rewards of a Unique Chip or Lucky Charm. Sometimes you pick one of several rooms ("Pick your poison"). The floor's last room is a boss.
- You win the run by beating the boss of the final floor. Winning the run ends it with a victory screen.
- You lose the run when your HP reaches 0: "The house always wins... Better luck next time."
- Before a run you choose a starting deck (for example a Full Deck of 52 cards, a Random deck of 13 random cards, Red (Hearts and Diamonds), Black (Clubs and Spades), or a Nothing Deck whose starting cards have no blackjack effect), and a difficulty chip ("Place your bet"). Each difficulty chip includes the ones below it:
  1. Play It Safe: standard rules.
  2. Double Down!: Advantage is harder to get, and bosses have Lucky Charms.
  3. Triple Down!: you start each encounter with a random Minor Arcana 5 (a cursed card) in your draw pile.
  4. Quadruple Down!: foes have better decks.
  5. ALL IN!: you also face the Final Boss, and you hit first.
- Your deck (`run.deck`), HP, and chips carry from encounter to encounter. Cards you add or remove at rewards and events change your deck permanently.

## An encounter

An encounter is a game of blackjack against one foe, played in rounds. Each of you has HP, possibly a shield, a deck, and a score.

**Score.** Your score is the total of the values of the cards in your play pile (`playPile`). Card values are printed on the cards. The max score (`maxScore`, also called the bust limit) is usually 21, but cards and effects can change it.

**Busting.** If your score goes above the max score you have busted, and a bust counts as zero when the round is compared. The Tavern's card mat says it plainly: "bust equals zero". You cannot hit while busted. If both of you bust, both count as zero, so it is a tie.

**Your turn.** You can:
- Hit: draw the top card of your draw pile onto your play pile. If the draw pile is empty, the discard pile is shuffled into it first.
- Stand: you are done for the round. Once you stand you take no more actions that round, while the foe continues until it stands too.
- Play a card from your sleeve (`hand`), or Exploit a played card whose effect is clickable. Both cost 1 Advantage (see below).
- Click a Unique Chip that is clickable (`activate_relic`). This only works with some Unique Chips and costs either chips or HP.
- Click a Lucky Charm that is clickable (`activate_charm`). This costs nothing.

**End of round.** When both of you have stood, the scores are compared and *damage is dealt according to the difference between the two scores.* The higher score wins, and the loser takes damage equal to the difference ("DAMAGE IS EQUAL TO SCORE DIFFERENCE" on the Tavern mat). Equal scores are a tie ("Tie!") and nobody takes damage. Some cards react to ties, wins, or taking damage.

**Shields and HP.** "When damage is taken, shields are damaged before health." Shields reset to 0 in every encounter. Psychic damage ignores shields. Cards can add to or multiply damage.

**After the round.** Played cards go to the discard pile, except Locked cards, which stay in play. Then a new round begins. The encounter ends when someone reaches 0 HP. If it is the foe, you win the encounter, "on lethal" effects trigger, and you get rewards.

**The foe.** Each foe has its own deck and HP, and you can view its deck. Its intent indicator reads "This foe stands when their score is at least N" (`standsAt`). The foe takes hits until its score reaches that number, and the indicator turns red and says it has stood once it stands. Some bosses resist having their max score changed.

## Blackjack and suits

A blackjack is a score exactly equal to the max score ("Score is equal to max score"). When you win a round with a blackjack and deal damage, your played cards pay out according to their suit, using each card's value:
- Spades grant you shields.
- Hearts heal you.
- Diamonds grant you chips.
- Clubs deal extra damage.

"Suit: Everything" cards count as all four suits. "Suit: Nothing" cards have no suit effect. Cards can change how this works.

## Piles and zones

- Draw pile: where hits come from. You can view it with `view_cards`, but not while the Moon effect is active. The foe has one too.
- Play pile (`playPile`): the cards that make up this round's score.
- Sleeve (`hand`): cards held back instead of going to the play pile. Held cards can be played instead of hitting or standing. You can view it with `view_cards`. The foe never has any cards in its sleeve.
- Discard pile: where used cards go. You can view it with `view_cards`. You can also view the cards that were in play at the end of the last round, with the scores they had.
- Burned and shredded cards: the result log says what happened to a card that left a pile. A card that was **burned** is out of the game for the rest of the encounter but still in your deck, so it comes back next encounter. A card that was **shredded** is gone from its deck for good, and the log says how many cards that deck has left (`You: Trump Card was shredded (gone from your deck for good, 14 cards left)`). Each side has its own deck, so a foe's shred says so (`Foe: I The Magician was shredded (gone from the foe's deck for good, 11 cards left)`). The log names the card that did it when it can (`You: Red Card burned the foe's 21 of Spades (gone for this encounter)`), and "You" or "Foe" says whose card is named first. Created cards last for this encounter only.
- Foresight reveals the top card of a draw pile (`nextDraw`). Shrouded cards are face down with a hidden value (`score` is null while a shrouded card is in play, and `{"hidden":true}` stands for a card you cannot see).
- Card values can change while a card is in play, and the result log says so, because the number printed on the card does not change when its value does (only the hover bubble and your score show the live value). A `value` entry names the card that did it and the card it changed, with the old and the new value (`Foe: The Victim Card raised the value of your 7 of Hearts 3 -> 8`). So a card can be worth more than its printed number, and the log is where you read that. A flexible card that drops to its low value is the game keeping it from busting, not a card doing it. The log only says this about a card you can see, so a card that was face down when its value changed is not reported until it shows its face.

## Yellow Card and Red Card

- **Yellow Card** (worth 1) picks one of the foe's played cards and marks it with a small yellow icon. It puts a **Red Card** into your draw pile. A marked card carries the `marked` flag, so you can see which card the Red Card will burn.
- **Red Card** (worth 2) burns every marked card in the foe's play pile. It is a way to delete the foe's biggest scoring card. With nothing marked, it does nothing and the log says it was blocked.
- A Red Card can only burn a marked card that is **still in the foe's play pile**. If the marked card has moved on to the foe's discard pile, the Red Card is blocked, and the log then says which card was marked and where it is.
- **Red Card itself burns** when it is discarded, so it is spent after it fires.
- A card's text ends with "Created by ..." when another card made it. The Red Card in your draw pile reads "Created by Yellow Card.", which tells you a Yellow Card was played to get it there.
- Marking a card and playing Red Card takes two turns: play Yellow Card, then draw and play Red Card. If the round ends first, the mark is wasted.

## Advantage

Advantage (`advantage`) is gained from Unique Chips and spent to play cards from your sleeve or to Exploit played cards. It costs 1 Advantage to play a card from your sleeve or to Exploit a played card. It is shown by its own counter.

## Keywords

- Handy: moves to your sleeve.
- Foil: Handy at the start of the encounter, and free to play from your sleeve.
- Exploit: spend 1 Advantage to enact this effect.
- Lock: the card cannot be discarded.
- Quick play: play without enacting "on play" effects. Quick discard: discard without "on discard" effects. Quick damage: does not trigger "on taking damage" effects.
- Flexible: takes the highest value that will not cause a bust.
- Rounds up: +1 value if this will not bust.
- Wish: has a chance to bring the wished-for card to the top of the draw pile.
- Lethal: the foe is defeated while this card is in play (or, for a Lucky Charm, while you have it).
- Instant blackjack: set this card's value to whatever maximises your score. Instant tie: set it to whatever makes the scores equal.
- Aged: healing starts at the given HP.
- Origin: tells you which card created this one.
- Blackjack, Bust limit, Shrouded, Foresight, and the suit names are as described above.

Card text uses trigger words such as "On play", "On stand", "On discard", "On hit", "On bust", "On taking damage", "Start of encounter", and "At the start of next round". Effects happen at that moment.

## Unique Chips and Lucky Charms

- Unique Chips (`relics`) are always active once you have them. A few can be clicked to use them (`activate_relic`).
- Lucky Charms (`luckyCharms`, with a multiplier `x`) are also always active. Some have a condition and can be clicked. Bosses can have them on harder difficulty chips, and the foe's side lists its own (`opponentSide.luckyCharms`).

## Chips, rewards, and events

- Chips (`chips`) are "gained by winning encounters and spent during events." HP is your life total. Shield is a second layer that soaks damage first.
- After an encounter you may "Choose a card to add to your deck." Rewards exclude cards already in your deck. You can skip the rewards. A mystery card is face down; you pay chips to reveal it, and you cannot pay if you lack chips or there are no valid cards. A reward might also be a Lucky Charm ("Choose a Lucky Charm") or a Unique Chip.
- Events are special rooms with their own on-screen text and choices. They can cost chips, change your deck (permanently raise or lower a card's value by 1, remove a card, or add one), or give you items. You can often LEAVE.

## Card appearance

Distressed, grimy, and counterfeit are marks on a card's art. They do not change what the card does.
