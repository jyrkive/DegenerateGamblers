extends RefCounted

# The game log entries of an act (docs/architecture.md section 5.5, item E). Every process frame the bridge compares
# what the screen shows with the frame before, and each change becomes one entry, in the order it happened. The game's
# signals and the error bubbles add entries of their own. Only what a human can see is named: a hidden card is
# "a hidden card".

const INPUT_STAND_NODE := "InputStand"
const SCORE_UPDATE_NODE := "ScoreUpdate"
const AFTER_ROUND_NODE := "AfterRoundPhase"
const SCORE_CARD_NODE := "ScoreCard"
const DECK_DISPLAY_NODE := "DeckDisplay"
const PLAYER_NODE := "Player"
const OPPONENT_NODE := "Opponent"
const PLAYER_RESULT := "player_last_turn_result"
const OPPONENT_RESULT := "opponent_last_turn_result"
const STAYED_RESULT := "stay"
const ERROR_GROUP := &"error_label"
const YOU := "You"
const FOE := "Foe"
const YOUR := "Your"
const HIDDEN_CARD := "a hidden card"
const PILE_HAND := "hand"
const PILE_DRAW := "draw pile"
const PILE_PLAY := "play pile"
const PILE_DISCARD := "discard pile"
const ROUND_PARTS := [["spades", "spades"], ["diamonds", "diamonds"], ["hearts", "hearts"], ["everything", "everything"], ["additional_damage", "additional"]]
const ID_CARD_NODE := "IDCard"
const SWORD_NODE := "FlyingDamageSword"
const SWORD_LABEL_NODE := "DamageLabel"
const SWORD_REFLECT_NODE := "ReflectSprite"
const LUCKY_CHARM_CONTROLLER_NODE := "LuckyCharmController"
const SPIRAL_BACK_NODE := "SpiralBack"
const DISCARD_STATE := "DiscardPhase"
const CHARM_IDLE := "default"
# The card marking the Loaded Die lucky charm gives the face card it makes flexible (LuckyCharmParameters.ORIGIN_LOADED_DIE).
const LOADED_DIE_MARKING: String = "origin_loaded_die"
# The Chariot (card 129), and the signal its forced stand connects to before forcing (CardEffect129.gd:30).
const CHARIOT_CARD_ID := "129"
const CHARIOT_EFFECT_SCRIPT := "res://card_effect_resources/CardEffect129.gd"
const ALL_STAND_EFFECTS_DONE := "all_stand_effects_completed"
# How close a damage origin must be to a card's centre, a charm's centre or the stake cost's position to be that source.
const ORIGIN_TOLERANCE := 6.0
# A card move's text waits until the card has stopped at its destination with its face shown: at least MOVE_MIN_FRAMES
# frames after the move, and at most MOVE_MAX_FRAMES, after which it reads the view it has.
const MOVE_MIN_FRAMES := 2
const MOVE_MAX_FRAMES := 30
# How many frames after a burn is first seen a card played by the other side may still be credited with it. The game
# fires a play effect a frame or two before the played card's move shows up in the play pile, so a card first seen in
# the pile up to this many frames after the burn may be its cause. A card first seen later was played after the burn,
# so it cannot have caused it.
const BURN_CAUSE_GRACE_FRAMES := 5
# The score is recomputed later than the burn that changed it (a live run showed 15 frames), so a burn this many frames
# before the unbust is still its cause.
const UNBUST_BURN_FRAMES := 60
# The card effects that burn a card in the other side's play pile (CardEffect155, 190, 230, 240, 279, 282, 283). Only a
# card of these can have burned a played card, so the cause is the newest of them rather than the newest card played.
const OPPOSING_BURNER_IDS := ["155", "190", "230", "240", "279", "282", "283"]
# The Glitched Card (CardEffect166), which runs the effect of the card it copied.
const GLITCHED_CARD_ID := "166"
# The state the game is in while a hit is resolved. Its hit effects run there, and the next card is drawn in the same call stack.
const INPUT_HIT_STATE := "InputHit"
# The cards that change their own value in their own effect, by the state the game is in while the effect runs (_changes_itself).
# A foe card's change is never a benefit of the player's card (user decision 2026-11-18). The Glitched Card (166) is resolved through its copy.
# InputHit, when hit: The Plate of Escardgot (CardEffect261.gd, lowers itself by 1), Dancing Queen (232, cycles its value) and
# Non-Fungible Card (255, random decrease). No side check.
# InputStand, on its owner's stand only (the card's side must be the acting side): 161 Trump (CardEffect161.gd), 192 to 195 Pi
# (CardEffect192.gd), 207 to 210 Half of Hearts (CardEffect207.gd), 220 Carduus acanthoides (CardEffect220.gd), 224 Jack and the
# Beanstalk (CardEffect224.gd, up to twice) and 259 Misprinted Card (CardEffect259.gd), each raising itself by 1.
# A stand whose effects are synchronous starts and ends within one frame when it passes the turn on: its effects, has_stood and the
# turn change run in one call stack, so InputStand is never sampled for it. _stood_since_sample covers that case (_stand_row).
# DiscardPhase, while still in the play pile: 149 Loyalty (CardEffect149.gd, resets to 0), 182 Baseball (CardEffect182.gd, value - 1)
# and 317 Gift Card (CardEffect317.gd, reset to its start value). Both sides discard, so no side check.
# ScoreUpdate, after the owner takes damage: 224 Jack and the Beanstalk halves itself (ceil(v / 2)) in its bust limit effect.
const SELF_CHANGING_IDS_BY_STATE := {
	"InputHit": ["232", "255", "261"],
	"InputStand": ["161", "192", "193", "194", "195", "207", "208", "209", "210", "220", "224", "259"],
	"DiscardPhase": ["149", "182", "317"],
	"ScoreUpdate": ["224"],
}
# The cards that count as played only from the sleeve: CardGroups.gd HANDY. A handy card drawn into play bounces back to the
# sleeve by its own effect, which is neither a play nor a benefit (docs/architecture.md section 5.16).
const HANDY_IDS := ["152", "161", "162", "163", "167", "188", "238", "239", "249", "250", "251", "310"]
# The damage multipliers (section 5.16): Moon 140, The Moon 291 and Expulsion 160 double the damage their owner deals. XV The
# Devil (137) multiplies round damage only, and only on a blackjack win. The Glitched Card (166) is read through its copy.
const DAMAGE_MULTIPLIER_IDS := ["140", "291", "160"]
const ROUND_DAMAGE_MULTIPLIER_ID := "137"
# The Treasure Vault (CardEffect323). Its blackjack modification moves the round's diamonds to everything once the card has
# VAULT_TOKEN_NUMBER tokens, and the tokens are gone by the time damage_determined fires, so they are read before the phase.
const VAULT_CARD_ID := "323"
# The Fingerprint Card (CardEffect272.gd). Its clicked effect exploits the other cards of its owner's play pile one at a time, and a
# benefit of an exploited card is also credited to the Fingerprint Card (_exploiter_of).
const FINGERPRINT_CARD_ID := "272"
# Four Mana Seven Seven (CardEffect150.gd). On its owner's turn it puts a 7 of Clubs, with origin 150, into the foe's play pile.
const FOUR_MANA_SEVEN_SEVEN_ID := "150"
# Communist Party Card (CardEffect254.gd). Its clicked effect sets its value so that its owner's score equals the other player's,
# so an exploit of a foe's copy raises the foe's score up to the player's (_is_foe_communist_exploit).
const COMMUNIST_PARTY_CARD_ID := "254"
# The Proxy Card (id 314). At the start of each encounter it becomes a card the player picks, in place (Card.set_card_id), and keeps
# original_card_id "314". Its plays and benefits are counted under this id (_counted_card_id, section 5.16).
const PROXY_CARD_ID := "314"
# How many frames after a push by a player card the foe may go over its max score and still be that card's foe_bust benefit. A push
# is the 7 of Clubs entering the foe's play pile, or the foe's score rising or its max score falling under a player card's cause.
# The window has to cover the player's turn at real speed (time scale 1), where the agent's decision takes seconds before the foe
# acts. It is wide for that reason; the foe's own draws do not fall in it, because any other foe card entering its play pile
# cancels the push (_note_foe_arrivals).
const FOE_BUST_PUSH_FRAMES := 120
# The moves a card's own effect makes into the discard pile or the draw pile, by the card's id (docs/architecture.md section
# 5.16). A move counts when the card lands in the named pile on the named side ("any" is either side) and the card's effect
# made it. Dis-Card (148) and Cue Card (180) move a card the player picked. 134, 285, 211 and 221 move a picked card too
# (CardEffect134.gd, CardEffect285.gd, CardEffect211.gd, CardEffect221.gd). 216, 250 and 275 sweep cards with no pick
# (CardEffect216.gd, CardEffect250.gd, CardEffect275.gd): a sweep is one benefit per activation of its effect, however many
# cards it moves, so "sweep" marks it.
const CHOSEN_MOVE_BENEFITS := {
	"148": {"kind": "discard", "pile": PILE_DISCARD, "side": "any"},
	"180": {"kind": "return_to_draw", "pile": PILE_DRAW, "side": "any"},
	"134": {"kind": "discard", "pile": PILE_DISCARD, "side": "player"},
	"285": {"kind": "return_to_draw", "pile": PILE_DRAW, "side": "player"},
	"211": {"kind": "return_to_draw", "pile": PILE_DRAW, "side": "foe"},
	"221": {"kind": "return_to_draw", "pile": PILE_DRAW, "side": "foe"},
	"216": {"kind": "discard", "pile": PILE_DISCARD, "side": "foe", "sweep": true},
	"250": {"kind": "discard", "pile": PILE_DISCARD, "side": "player", "sweep": true},
	"275": {"kind": "return_to_draw", "pile": PILE_DRAW, "side": "player", "sweep": true},
}
# The cards whose own effect shreds a card of the player's that the player picked (XIII Death, 135, CardEffect135.gd). The shred
# is a benefit of that card, one per shred (docs/architecture.md section 5.16). _credit_shred credits it only to these ids.
const SHRED_BENEFIT_IDS := {"135": true}
# The cards whose own effect locks a card the player picked: Key Card 165 locks one of the foe's play-pile cards and Card Sleeve 181
# one of the player's own played cards. The lock is a benefit of that card, one per lock. _credit_listed credits it only to these ids.
const LOCK_BENEFIT_IDS := {"165": true, "181": true}
# The cards whose own effect unlocks a foe card that is locked: Key Card 165 unlocks a picked foe card, Radiation Detector 304
# transforms a random foe play-pile card and unlocks it if locked (CardEffect304.gd). 216 is left out: its unlocks are part of its
# discard sweep, which is already credited. The unlock is a benefit of that card, one per unlock. _credit_listed credits it only to these ids.
const UNLOCK_BENEFIT_IDS := {"165": true, "304": true}
# How long a value change may still be attributed to the effect that caused it, in frames. The game's effect chains
# run one effect at a time, with awaits between them, so a cause stays the best explanation for a short while. The
# window is short on purpose: a cause that is too old is a wrong cause, and a wrong cause is worse than none.
const CAUSE_FRESH_FRAMES := 12
# How many frames after a card has just landed in its pile it may still be held as the cause while it moves (_hold_moving_cause).
# It guards against a move connection the game never removes: a flip and a move at speed 1 take well under a second.
const MOVE_HOLD_MAX_FRAMES := 600
# The effect types whose completion signal the game connects to while the effect runs, and which can change a card's value.
# The game reads the connection count of play_effect_completed and clicked_effect_completed to decide whether another card is
# enacting its play effect (CardEffect239.gd:54, CardEffect301.gd:43,48, CardEffect304.gd:26), so the bridge must
# not connect to those two. A play effect is found by the card joining the play pile in the frame it lands, and after that by
# the game's connection, which lasts until the effect is complete. A play effect can create a card and move it, which takes
# longer than CAUSE_FRESH_FRAMES at normal game speed, so the connection keeps the cause fresh for that whole time. The click
# effect is found by the bridge's own click, and while it runs by the game's connection to clicked_effect_completed (made before
# the effect is enacted, states/InputPlayPile.gd:23), which lasts for the whole effect, the player's choice included. The
# start-of-encounter and start-of-turn effects are left out: they run when the
# encounter begins, long before any card is in play, and a cause from then would be a wrong one.
const TRACKED_EFFECTS := [
	"play_effect",
	"stand_effect",
	"hit_effect",
	"on_damage_taken_effect",
	"another_card_drawn_effect",
	"discard_effect",
	"start_of_round_effect",
	"sleeve_effect",
	"clicked_effect",
	"on_heal_effect",
	"bust_limit_exceeded_effect",
	"lethal_effect",
	"round_won_effect",
	"round_lost_effect",
	"tie_effect",
	"blackjack_modification_effect",
]
# The effects that run in the after-round phase. Only these can be a cause there: a stand, hit or play effect whose
# signal is still connected is not what paid out then (the blackjack suit payouts are counted by the blackjack rule).
# Round-end damage runs the loser's damage-taken effects in this phase, one at a time and before the tie and round-won effects
# (DeckController.enact_next_damage_taken_effect, AfterRoundPhase._on_DamageAnimator_damage_animation_finished), so a connected
# damage-taken effect is what changed things then: the Victim Card (184) raising the other side's cards, or Reversed Star (290) healing.
const AFTER_ROUND_EFFECTS := [
	"round_won_effect",
	"round_lost_effect",
	"tie_effect",
	"blackjack_modification_effect",
	"on_damage_taken_effect",
]

var _views: Variant
var _observer: Variant
# The perf timer (Perf.gd), or null. Sections are timed only when it is there.
var _perf: Variant = null
# Entries the game's signals produced since the last track call. The signals fire outside the bridge's frame.
var _signalled: Array[Dictionary] = []
var _controller_id := 0
# The previous frame's values. An empty dictionary means there is no baseline yet, so the first frame adds no entries.
var _run_values: Dictionary = {}
var _deck: Array = []
var _deck_known := false
var _side_values: Dictionary = {}
var _cards: Dictionary = {}
# The cards in each side's burn pile, by instance id, with whether they are still in the run deck. A burned card
# that is still in deck_storage is gone for the encounter only; one that is not was shredded and is gone for good.
var _burns: Dictionary = {}
# The card nodes each side's deck_storage has held during this encounter, by instance id. The game only ever removes
# a card from deck_storage when it is shredded (DeckController.gd:737, called only from the shred branch of
# burn_card), so a card that was in there and is not any more was shredded. A card the game created during the
# encounter was never in there, so it cannot be mistaken for one.
var _deck_cards: Dictionary = {}
# The cards played into a play pile in this act, per side, oldest first. Each entry is {id, is_player, frame}, where the
# frame is the one the card was first seen entering a play pile in. They are the only sound guess at the cause of a
# burn, because the game records no cause of its own; a burn is credited only to a card played no later than the burn.
var _played: Dictionary = {}
# The burns whose text is still open, until the act ends and every card played in it is known.
var _pending_burns: Array[Dictionary] = []
# The most recent burn of a player's card that is not a self-burn: its instance id, card id, exploiter (0 when none, from
# _exploiter_of at the burn) and frame. The score is recomputed later than the burn, so an unbust is credited to it for
# UNBUST_BURN_FRAMES after it. It is kept until one unbust takes it, or until the encounter ends or the after-round phase starts.
var _last_player_burn: Dictionary = {}
# The card moves whose text is still open, until their card settles at its destination.
var _moves: Array[Dictionary] = []
var _encounter_known := false
var _bubbles: Dictionary = {}
# The open score entries of the current act, by key. A score that changes again within the act updates its entry.
var _open: Dictionary = {}
# True while the bridge performs the player's own stand action; the game's signal for that stand is then skipped.
var _player_stand_open := false
# True from the frame the foe's InputStand state is first seen until its has_stood arrives. The foe's stand is logged
# on that frame, before its effects, so the has_stood emitted at the end of the same stand is skipped.
var _foe_stand_open := false
# Per sword, by instance id: whether it was shown last frame and the text it showed.
var _swords: Dictionary = {}
# Per lucky charm, by instance id: its back spiral's animation and frame in the last frame.
var _charms: Dictionary = {}
# The game's state as the last frame saw it, so the entry into the discard phase is seen once.
var _game_state: String = ""
# Which side is acting in the game's current state, read in track with _game_state. _acting_known is false when the controller has
# no valid current player, and then _acting_is_player means nothing.
var _acting_known := false
var _acting_is_player := false
# The sides that stood since the last sample, by is_player. _on_has_stood sets them, and track clears them once the value diff has read them.
var _stood_since_sample: Dictionary = {}
# The effect that most recently ran, which is the best explanation for a value change: what it was (a card or a
# charm), whose it was, the effect type and the frame it was seen in. The game records no cause of its own, so this
# is how the bridge knows a card changed value because of the Victim Card.
var _cause: Dictionary = {}
# The latest choice made on either side: {"origin": instance id of the card or charm that chose, "target": instance id of the
# picked card, "frame": _frame, "is_player": whose side the origin is on, "is_card": whether the origin is a card,
# "effect_type": the origin's effect type, "activation": the origin's activation}. A change to the picked card is the choosing
# card's, not the running effect's and not a chained change (_chosen_cause, _is_chosen_target).
var _chosen: Dictionary = {}
# The choosing card's cause when the picked foe card changed value this frame: the frame's foe_card_value is credited to it instead
# of the running effect (_attribute_pending).
var _chosen_foe_value_cause: Dictionary = {}
# The sweep card whose activation has been credited (CHOSEN_MOVE_BENEFITS "sweep"). It is reset when that card's effect is no
# longer found, or another card's is, and when the bridge clicks a card, so each activation is credited once.
var _swept_cause := 0
# The serial of the latest activation of a cause, which only counts up. An activation is one play, one click, or one effect that
# keeps running as the same card (_track_causes). Each activation earns its foe_card_value benefit once (_foe_value_activation).
var _activation := 0
# The activation that has earned its foe_card_value benefit, or 0 for none. It is cleared with the encounter (_forget_encounter).
var _foe_value_activation := 0
# The frame the bridge last saw, so a cause can be aged.
var _frame := 0
# The previous frame's card values, by card instance id. A card that is not in it has no baseline, so its first
# frame adds no entry.
var _values: Dictionary = {}
# The card events of the act so far (ActResult.cardStats, docs/architecture.md section 3.1). finish_act takes them.
var _card_stats: Array[Dictionary] = []
# The busts the game hid from the player: a side that was moon-shrouded when it busted, before the after-round phase. "you" or
# "foe". finish_act takes them. They are no log entry; they reach the agent nowhere, only the round statistics (ActResult.hiddenBusts).
var _hidden_busts: Array[String] = []
# The benefits and creations waiting for their cause. They are credited once the frame's values are read (_attribute_pending),
# to the card whose effect is the cause. exclude is the instance a card moved or appeared as, which cannot be its own benefit
# or its own creator (0 for none). A "create" entry names the instance that appeared in created: it is a link, not a benefit.
# A "transform" entry (_note_transform) names the player's card whose card id changed in place, and links it to the card that did it.
# Only this frame's entries are here: _track_values reads them (_appeared_this_frame) before _attribute_pending clears them.
var _pending: Array[Dictionary] = []
# True in the frame the game is in the after-round phase.
var _after_round := false
# True when a flexible player card was moved to its low or high value this frame: the game's own adjustment, which is no benefit.
var _flex_adjusted := false
# The player card that last pushed the foe, by instance id and frame (_note_foe_arrivals, _note_foe_push). The foe going over its
# max within FOE_BUST_PUSH_FRAMES of it is that card's foe_bust benefit (_credit_foe_bust). It is cleared by a bust, by any other
# card the foe puts into its play pile (_note_foe_arrivals), and by the encounter ending.
var _foe_push: Dictionary = {}
# The Treasure Vault tokens of the player's play pile cards, by instance id, as they were before the after-round phase.
var _vault_tokens: Dictionary = {}


func setup(views: Variant, observer: Variant, perf: Variant) -> void:
	_views = views
	_observer = observer
	_perf = perf


# Returns the entries since the last call, in order. A value entry is returned as a live dictionary: it may still
# change until finish_act, which drops the ones that ended where they started.
func track(ctx: Dictionary) -> Array[Dictionary]:
	var entries: Array[Dictionary] = []
	entries.append_array(_signalled)
	_signalled.clear()
	var scene: Node = ctx["scene"]
	var macro: Node = ctx["macro"]
	var controller: Node = ctx["game_controller"]
	if macro == null:
		_forget_run()
		_stood_since_sample.clear()
		return entries
	_connect_controller(controller)
	var state := str(controller.get("current_state")) if is_instance_valid(controller) else ""
	var entered_discard := state == DISCARD_STATE and _game_state != DISCARD_STATE
	var entered_stand := state == INPUT_STAND_NODE and _game_state != INPUT_STAND_NODE
	_game_state = state
	_read_acting_side(controller)
	var encounter := _in_encounter(controller)
	_after_round = state == AFTER_ROUND_NODE
	if _after_round:
		_last_player_burn = {}
	var started := _section_now()
	_track_run(scene, controller, encounter, entries)
	_section_add("gl_run", started)
	started = _section_now()
	_track_deck(macro, encounter, entries)
	_section_add("gl_deck", started)
	if encounter:
		if entered_discard:
			_log_stays(controller, entries)
		if entered_stand:
			_log_foe_stand(controller, entries)
		started = _section_now()
		_track_attributions(controller, entries)
		_section_add("gl_attributions", started)
		started = _section_now()
		_track_encounter(controller, entries, _run_deck_ids(macro))
		_section_add("gl_encounter", started)
		_track_values(controller, entries)
		_attribute_pending()
		_track_vault_tokens(controller)
	else:
		_forget_encounter()
	# The value diff has read the stands signalled since the last sample, so the next sample starts with none.
	_stood_since_sample.clear()
	started = _section_now()
	_track_bubbles(macro, controller, encounter, entries)
	_section_add("gl_bubbles", started)
	return entries


func _section_now() -> int:
	return Time.get_ticks_usec()


func _section_add(section: String, started: int) -> void:
	_section_add_us(section, Time.get_ticks_usec() - started)


func _section_add_us(section: String, usec: int) -> void:
	if _perf != null:
		_perf.add_section(section, usec)


# Ends an act's log: the value entries that ended where they started are dropped, the rest lose their internal fields,
# and the open values are forgotten, so the next act starts its own entries. Returns {log, card_stats, hidden_busts}: the
# entries, the act's card events (ActResult.cardStats) and the busts the game hid (ActResult.hiddenBusts), taken with it.
func finish_act(act_log: Array[Dictionary]) -> Dictionary:
	_settle_moves(true)
	_settle_burns()
	var entries: Array[Dictionary] = []
	for entry in act_log:
		if bool(entry.get("_unchanged", false)):
			continue
		entries.append(_public_entry(entry))
	_open.clear()
	# The cards played in this act may only be the cause of a burn in this act, so the guesses do not outlive it.
	_played.clear()
	var card_stats := _card_stats.duplicate()
	_card_stats = []
	var hidden_busts := _hidden_busts.duplicate()
	_hidden_busts = []
	return {"log": entries, "card_stats": card_stats, "hidden_busts": hidden_busts}


# Writes the text of the burns whose cause was not known when they were seen. The cause is a card the other side
# played in this act, and by the end of the act every card played in it is known. Each burn keeps the frame it was
# seen in, so the cause is only a card played no later than that burn (see _burn_cause).
func _settle_burns() -> void:
	for pending in _pending_burns:
		var entry: Dictionary = pending["entry"]
		entry["text"] = _burn_text(pending["gone"], pending["burn"], int(pending["frame"]), bool(pending["in_discard"]))
	_pending_burns.clear()


func _public_entry(entry: Dictionary) -> Dictionary:
	var out: Dictionary = {}
	for key in entry:
		if not str(key).begins_with("_"):
			out[key] = entry[key]
	return out


func _forget_run() -> void:
	_run_values = {}
	_deck = []
	_deck_known = false
	_forget_encounter()


func _forget_encounter() -> void:
	_settle_moves(true)
	# The burns whose text was still open are written before they are dropped, or the entry would reach the agent
	# with no text at all. The encounter ending is the usual end of an act, so this is not a rare path.
	_settle_burns()
	_foe_stand_open = false
	_side_values = {}
	_cards = {}
	_encounter_known = false
	_swords = {}
	_charms = {}
	_burns = {}
	_last_player_burn = {}
	_foe_push = {}
	_played = {}
	_pending_burns = []
	_pending = []
	_vault_tokens = {}
	# The next encounter's deck is a different set of cards, so what each side's deck held is forgotten with this one.
	_deck_cards = {}
	# The cause of a value change belongs to the encounter it happened in, and the cards it named are gone.
	_cause = {}
	_chosen = {}
	_chosen_foe_value_cause = {}
	_swept_cause = 0
	_foe_value_activation = 0
	_values = {}


func _in_encounter(controller: Node) -> bool:
	return _views.valid_object(controller, "player") != null and _views.valid_object(controller, "opponent") != null


# The run's HP, max HP and chips. Inside an encounter they are the player side's values, so the run's own numbers are only
# refreshed there; the changes are logged per side instead.
func _track_run(scene: Node, controller: Node, encounter: bool, entries: Array[Dictionary]) -> void:
	var vitals: Dictionary = _observer.run_vitals(scene, controller)
	var values := {"hp": int(vitals["hp"]), "maxhp": int(vitals["maxHp"]), "chips": int(vitals["chips"]), "advantage": int(vitals["advantage"])}
	if not _run_values.is_empty() and not encounter:
		_compare_value(entries, "run|hp", "hp", YOUR + " HP", int(_run_values["hp"]), values["hp"], true, {"side": "you"})
		_compare_value(entries, "run|maxhp", "hp", YOUR + " max HP", int(_run_values["maxhp"]), values["maxhp"], true, {"side": "you", "stat": "maxHp"})
		_compare_value(entries, "run|chips", "chips", YOUR + " chips", int(_run_values["chips"]), values["chips"], true)
		_compare_value(entries, "run|advantage", "advantage", YOUR + " advantage", int(_run_values["advantage"]), values["advantage"], true, {"side": "you"})
	_run_values = values


# The deck as the run holds it. Changes count only outside encounters.
func _track_deck(macro: Node, encounter: bool, entries: Array[Dictionary]) -> void:
	var raw: Variant = macro.get("player_deck")
	var deck: Array = raw if typeof(raw) == TYPE_ARRAY else []
	if _deck_known and not encounter:
		_compare_deck(_deck, deck, entries)
	_deck = deck.duplicate()
	_deck_known = true


func _compare_deck(previous: Array, current: Array, entries: Array[Dictionary]) -> void:
	var left: Array = previous.duplicate()
	var added: Array = []
	for card_id in current:
		if left.has(card_id):
			left.erase(card_id)
		else:
			added.append(card_id)
	var size := previous.size()
	for card_id in left:
		size -= 1
		entries.append(_entry("deck", "Deck: removed %s (%d -> %d cards)" % [_card_name(card_id), size + 1, size]))
	for card_id in added:
		size += 1
		entries.append(_entry("deck", "Deck: added %s (%d -> %d cards)" % [_card_name(card_id), size - 1, size]))


func _track_encounter(controller: Node, entries: Array[Dictionary], run_deck: Dictionary) -> void:
	_settle_moves(false)
	var player: Node = _views.valid_object(controller, "player") as Node
	var opponent: Node = _views.valid_object(controller, "opponent") as Node
	var values := {
		"you": _side_snapshot(player),
		"foe": _side_snapshot(opponent),
	}
	var cards: Dictionary = {}
	_collect_cards(player, true, cards)
	_collect_cards(opponent, false, cards)
	# Each side has its own deck: the player's is the run's deck, the foe's is the deck it was dealt. A card of the
	# foe's is never in the run's deck, so the two counts must not be shared: a foe's card whose id the run's deck
	# happens to hold would otherwise be reported as shredded from the run's deck.
	_collect_burns(player, run_deck)
	_collect_burns(opponent, _side_deck_ids(opponent))
	if _encounter_known:
		_note_foe_arrivals(controller, player, _cards, cards)
		_compare_side(entries, "you", YOU, _side_values["you"], values["you"])
		_compare_side(entries, "foe", FOE, _side_values["foe"], values["foe"])
		_compare_cards(_cards, cards, entries)
	_side_values = values
	_cards = cards
	_encounter_known = true


# The value of every card of both sides, diffed against the last frame. A card's value can change without the
# piles changing at all: the Victim Card raises every card of the other side's play pile, and a card's own play
# effect can raise its value. The score diff shows only the sum, so the agent could not see which card changed or
# why. Each change is one entry.
#
# The draw pile is not read: its cards are off the tree, and no effect changes a draw-pile card's value except card
# 279's full reset, which is reported when the card next appears in a pile that is read.
func _track_values(controller: Node, entries: Array[Dictionary]) -> void:
	var started := _section_now()
	_frame += 1
	_flex_adjusted = false
	var player: Node = _views.valid_object(controller, "player") as Node
	var opponent: Node = _views.valid_object(controller, "opponent") as Node
	# The choices are connected each frame, because the side nodes may not exist yet when the controller first appears.
	_connect(player, "choice_made", "_on_choice_made")
	_connect(opponent, "choice_made", "_on_choice_made")
	var current: Dictionary = {}
	_collect_values(player, true, current)
	_collect_values(opponent, false, current)
	if _values.is_empty():
		# The first frame has no baseline, so it adds no entries.
		_values = current
		_section_add("gl_values", started)
		return
	var causes_us := _diff_values(controller, current, entries)
	_section_add_us("gl_values", _section_now() - started - causes_us)
	_values = current


# Compares the values with the last frame's and adds an entry for each change. Returns the time spent finding causes,
# which the caller leaves out of gl_values.
func _diff_values(controller: Node, current: Dictionary, entries: Array[Dictionary]) -> int:
	# The cause is found before the values are compared, because a card's own play effect changes its value in the
	# same frame the card lands, and the cause has to be known by then. A card that has just landed is the cause of
	# its own play effect; otherwise the cause is the effect the game has running.
	_note_new_play_piles(current)
	_chosen_foe_value_cause = {}
	var causes_started := _section_now()
	_track_causes(controller)
	var causes_us := _section_now() - causes_started
	_section_add_us("gl_causes", causes_us)
	# Whether a foe card's value changed this frame. It is one benefit per activation of the cause, however many cards or frames
	# changed it (_foe_value_activation), because the Victim Card raises one card per timer tick (user decision 2026-11-18).
	var foe_value_changed := false
	for id in current:
		var now: Dictionary = current[id]
		if not _values.has(id):
			continue
		var before: int = int(_values[id]["value"])
		var after: int = int(now["value"])
		# A foe card that a player card transformed in place (Radiation Detector, 304) is a foe value change whatever its value does:
		# one foe_card_value per activation, as for any other change (user ruling 2026-11-18).
		if _foe_transformed(_values[id], now):
			foe_value_changed = true
			var transformed_chosen: Dictionary = _chosen_cause(now)
			if not transformed_chosen.is_empty():
				_chosen_foe_value_cause = transformed_chosen
		if before == after:
			continue
		# Raising or lowering a foe card's value changes the odds of the foe busting later, so it is a benefit of the card that did it
		# (the Victim Card, Break Limits, Queen of Wonderland). The foe's flexible cards adjusting themselves and its discard pile do not
		# count. A face-down card counts too: the card effect rates are a hint at how strong each card is, whatever the agent could see.
		# A change by a chained effect (_chained_change) is no benefit of the ended cause either. A foe card changing its own value
		# (_changes_itself) is never a benefit, whatever the state it changed in (user decision 2026-11-18).
		# A change by the foe's Bamboo charm (_bamboo_change) is the foe's own charm, never a player card's benefit (user decision 2026-11-18).
		# A foe card a choice picked is the choosing card's change, whatever effect is running in that frame (_chosen_cause).
		if not bool(now["is_player"]) and str(now["pile"]) != PILE_DISCARD and not _is_flexible_adjustment(now, after) and not _chained_change(now) and not _changes_itself(now) and not _bamboo_change(now, before, after):
			foe_value_changed = true
			var chosen_cause: Dictionary = _chosen_cause(now)
			if not chosen_cause.is_empty():
				_chosen_foe_value_cause = chosen_cause
		# A flexible player card in the play pile dropping to its low value is the game avoiding a bust (ScoreCard.change_any_other_values),
		# and the lower score is the card's own benefit (an ace 11 -> 1, a Negative Ace -1 -> -11). Not a card the Loaded Die made flexible: that drop is the charm's.
		if bool(now["is_player"]) and str(now["pile"]) == PILE_PLAY and _flex_lowered(now, before, after) and not _after_round:
			_credit_cause("flex", int(id))
		# A card the agent cannot see has no value to report. The name is empty exactly for those: a face-down or
		# shrouded card, the foe's hand, and the draw pile under the moon effect. A card that has just been drawn
		# is face down for the length of its flip animation, and its play effect changes its value in that time, so
		# this is the ordinary case rather than a rare one.
		if str(now["name"]) == "":
			continue
		if bool(now["is_player"]) and _is_flexible_adjustment(now, after):
			_flex_adjusted = true
		entries.append(_value_entry(before, after, now))
	_pend_if(foe_value_changed, "foe_card_value")
	return causes_us


# Whether a foe card that is not in the discard pile has a new card id since the last frame: a card a player card transformed in
# place, as Radiation Detector (304) turns a card of the foe's play pile into a 304 (CardEffect304.gd). The ids are the raw card_id
# of the value snapshot, so a face-down card is compared too. Such a change is credited as a foe_card_value (_diff_values), and no
# transform link is made for a foe card.
func _foe_transformed(was: Dictionary, now: Dictionary) -> bool:
	return not bool(now["is_player"]) and str(now["pile"]) != PILE_DISCARD and str(was["card_id"]) != str(now["card_id"])


# The cause of a value change by a card's own play effect is that card. The card is found by the pile it has just
# joined: a card in the play pile that was not in the play pile in the last frame was just played, and so was a card
# that was in the sleeve in the last frame (a sleeve play). The game appends a played card to its play pile in the frame
# its move starts, but runs its play effect only when the move ends (states/InputSleeve.gd, states/InputHit.gd,
# DeckController.gd, MovementHandler.gd). So the card is the cause from the frame it lands, and _hold_moving_cause keeps
# it the cause while it moves. A synchronous play effect (Old Baseball Card, 183) is connected and disconnected within one
# call stack, so the bridge never sees its connection, and the card that has just landed is the only cause it can find.
# A card that was created into the play pile this frame is no card just played: its creator's effect made it, and the
# creator stays the cause (see _appeared_this_frame), so it is skipped here.
func _note_new_play_piles(current: Dictionary) -> void:
	for id in current:
		if _appeared_this_frame(int(id)):
			continue
		var now: Dictionary = current[id]
		if str(now["pile"]) != PILE_PLAY:
			continue
		# A card that was in a pile in the last frame has not just landed in this one, unless that pile was the sleeve
		# (PILE_HAND): a sleeve play moves the card to the play pile in the frame its move starts.
		var last: Dictionary = _values.get(id, {})
		if not last.is_empty() and str(last["pile"]) != PILE_HAND:
			continue
		_set_cause_by_id(int(id), bool(now["is_player"]), "play_effect")
		# The card that has just landed is the cause of its own play effect. It is known more exactly than the
		# running effect the game has, so it is not overwritten by it. The frame it landed in limits how long it is held.
		_cause["just_played"] = true
		_cause["landed"] = _frame


# Whether a card appeared this frame, so that its creation is pending (_note_card_entry). _pending holds exactly this frame's
# entries: track reads the cards before the values, and _attribute_pending clears the list after them.
func _appeared_this_frame(id: int) -> bool:
	for pending in _pending:
		if str(pending["kind"]) == "create" and int(pending["created"]) == id:
			return true
	return false


# The cards of a side whose value is read, by instance id, with the value and how the card is shown. The play,
# sleeve and discard piles are read: the discard pile is read because card 279 resets every card of both sides in
# every pile. A card that is not in the tree, or is queued for deletion, is skipped.
# The first played card of the side's Bamboo charm is marked with the charm's name ("bamboo", see _bamboo_name).
func _collect_values(side: Node, is_player: bool, out: Dictionary) -> void:
	if not is_instance_valid(side):
		return
	var moon: bool = side.get("moon_shroud_effect_active") == true
	var bamboo: String = _bamboo_name(side)
	var piles := [
		[PILE_HAND, side.get("sleeve_pile")],
		[PILE_PLAY, side.get("play_pile")],
		[PILE_DISCARD, side.get("discard_pile")],
	]
	for pile in piles:
		var pile_name: String = pile[0]
		var cards: Variant = pile[1]
		if typeof(cards) != TYPE_ARRAY:
			continue
		for index in (cards as Array).size():
			var card: Variant = cards[index]
			if not is_instance_valid(card):
				continue
			if not card.is_inside_tree() or card.is_queued_for_deletion():
				continue
			# The Loaded Die marks the card it makes flexible, and that card's drop to its low value is the charm's doing (see _flex_lowered).
			var markings: Variant = card.get("card_markings")
			var loaded_die: bool = typeof(markings) == TYPE_ARRAY and (markings as Array).has(LOADED_DIE_MARKING)
			out[card.get_instance_id()] = {
				"id": card.get_instance_id(),
				"value": int(card.get("card_value")),
				"card_id": str(card.get("card_id")),
				"name": _shown_card_name(card, is_player, pile_name, moon),
				"is_player": is_player,
				"pile": pile_name,
				"flexible": card.get("is_flexible") == true,
				"flexible_low": int(card.get("flexible_low_value")),
				"flexible_high": int(card.get("flexible_high_value")),
				"loaded_die": loaded_die,
				"bamboo": bamboo if (pile_name == PILE_PLAY and index == 0) else "",
			}


# One value change, as an entry. The cause is named when the bridge knows it: the game records no cause, so the
# bridge uses the effect that most recently ran. A cause the agent cannot see is named as a hidden card. The card
# whose value changed is always one the agent can see: the ones it cannot are not logged at all.
func _value_entry(before: int, after: int, card: Dictionary) -> Dictionary:
	var target := str(card["name"])
	var who := YOU if bool(card["is_player"]) else FOE
	var target_whose := "your" if bool(card["is_player"]) else "the foe's"
	# The game moves a flexible card to its low value to avoid a bust, and back to its high value when the score
	# allows it (ScoreCard.check_for_bust_and_change_flexible_values, ScoreCard.gd:342-391). Neither has a card
	# cause: the card that happened to run last had nothing to do with it. So this is checked before the cause, and
	# a flexible card that lands on either of its two values is reported as the game's own doing.
	#
	# The two values are the only ones it can take, so a card that lands on one of them may also have been put
	# there by an effect. The game's adjustment is the likelier explanation, because it runs on every score update
	# and no card effect sets a flexible card to exactly its low or high value.
	if after != before and _is_flexible_adjustment(card, after):
		return _entry("value", "%s: %s changed value %d -> %d (flexible card, adjusted to avoid busting)" % [who, target, before, after])
	# A card that changes its own value in its own effect (_changes_itself) is named as its own cause, on either side. The cause
	# the bridge would find instead is a card that did not change, such as the card just drawn, which is still face down.
	if _changes_itself(card):
		var self_verb: String = "raised" if after > before else "lowered"
		return _entry("value", "%s: %s %s its own value %d -> %d" % [who, target, self_verb, before, after])
	# The charm is its owner's, on either side: Bamboo raises its owner's first played card (_bamboo_change).
	if _bamboo_change(card, before, after):
		return _entry("value", "%s: %s raised the value of %s %s %d -> %d" % [who, str(card["bamboo"]), target_whose, target, before, after])
	# A card the Fingerprint Card is exploiting right now changes its own value: its exploit is synchronous, so the bridge never sees its
	# connection and the cause it holds is the previous card of the chain (_exploiting_now).
	if _exploiting_now(card):
		var exploit_verb: String = "raised" if after > before else "lowered"
		return _entry("value", "%s: %s %s its own value %d -> %d" % [who, target, exploit_verb, before, after])
	var cause := _cause_of(card)
	if cause.is_empty():
		return _entry("value", "%s: %s changed value %d -> %d" % [who, target, before, after])
	var cause_name := _visible_name(_cause_name_now(cause))
	var cause_is_player: bool = bool(cause["is_player"])
	var verb: String = "raised" if after > before else "lowered"
	if int(cause["id"]) == int(card["id"]):
		# The card changed its own value: its own effect did it.
		return _entry("value", "%s: %s %s its own value %d -> %d" % [who, cause_name, verb, before, after])
	# The cause is another card. "You" and "Foe" name whose card it was, as everywhere else in the log.
	var cause_who := YOU if cause_is_player else FOE
	return _entry("value", "%s: %s %s the value of %s %s %d -> %d" % [cause_who, cause_name, verb, target_whose, target, before, after])


# Bamboo raises its owner's first played card by 1 on the owner's stand (LuckyCharmBamboo.gd). The effect is synchronous, so the bridge
# never sees its connection and would credit a stale player cause to the card. The stand row is the same as for cards changing
# themselves (_stand_row). Known blind spot: another +1 to that same card during that side's stand (the player's Victim Card raising
# every foe card when hit in the foe's stand chain) is taken as Bamboo's; the other foe cards it raises still carry the credit.
func _bamboo_change(card: Dictionary, before: int, after: int) -> bool:
	return str(card.get("bamboo", "")) != "" and after == before + 1 and _stand_row(bool(card["is_player"]))


# Whether a flexible card has landed on one of its two values, which is the game's own adjustment (see _value_entry).
func _is_flexible_adjustment(card: Dictionary, after: int) -> bool:
	return bool(card["flexible"]) and (after == int(card["flexible_low"]) or after == int(card["flexible_high"]))


# Whether a flexible card has just dropped to its low value, which the game does to avoid a bust (ScoreCard.change_any_other_values).
# Regular aces 11 -> 1, Big Two 12 -> 2, the Negative Aces -1 -> -11 and Ace in the Hole 1 -> -1 all count. A card made flexible by the
# Loaded Die does not: its drop is the charm's doing (loaded_die, from _collect_values).
func _flex_lowered(card: Dictionary, before: int, after: int) -> bool:
	return bool(card["flexible"]) and after == int(card["flexible_low"]) and after < before and not bool(card["loaded_die"])


# The effect that most recently ran, if it is still a likely explanation for a value change. The cause is dropped
# once it is too old, so a change with no cause near it is reported without one.
func _cause_of(card: Dictionary) -> Dictionary:
	var chosen := _chosen_cause(card)
	if not chosen.is_empty():
		return chosen
	if _cause.is_empty():
		return {}
	if _frame - int(_cause["frame"]) > CAUSE_FRESH_FRAMES:
		# The cause is too old to be an explanation any more, and it stops being the just-played card, so the
		# running effect the game has can take its place.
		_cause = {}
		return {}
	# A change to a card that may be the next effect in the chain is not this cause's (see _chained_change).
	if _chained_change(card):
		return {}
	return _cause


# Whether this card changes its own value in its own effect, in the state the game is in (SELF_CHANGING_IDS_BY_STATE). The bridge never
# sees these effects' connections: on a hit the next card is drawn in the same call stack, so the cause it would find is the card just
# drawn, which is still face down. The stand row is the exception to the state (_stand_row).
func _changes_itself(card: Dictionary) -> bool:
	if str(card["pile"]) != PILE_PLAY:
		return false
	var side_is_player: bool = bool(card["is_player"])
	var stand_row: bool = _stand_row(side_is_player)
	var state_ids: Array = SELF_CHANGING_IDS_BY_STATE.get(_game_state, [])
	if not stand_row and state_ids.is_empty():
		return false
	var node: Variant = instance_from_id(int(card["id"]))
	if not is_instance_valid(node) or not (node is Card) or not node.is_inside_tree() or node.is_queued_for_deletion():
		return false
	var effect_id: String = _effect_card_id(node)
	var stand_ids: Array = SELF_CHANGING_IDS_BY_STATE[INPUT_STAND_NODE]
	if stand_row and stand_ids.has(effect_id):
		return true
	return _game_state != INPUT_STAND_NODE and state_ids.has(effect_id)


# The stand row of SELF_CHANGING_IDS_BY_STATE: whether a card of this side may be changing itself on its owner's stand. A stand is the
# exception to the state: its effects are synchronous and can finish in the frame the turn passes on, so InputStand is not always
# sampled. A stand's row therefore applies to a side that is acting in InputStand, or that has stood since the last sample
# (_stood_since_sample). A foe card changing during the player's stand is someone else's doing, so the acting side must be the card's
# side, and with no known acting side a stand counts for nothing.
func _stand_row(side_is_player: bool) -> bool:
	var acting_row: bool = _game_state == INPUT_STAND_NODE and _acting_known and _acting_is_player == side_is_player
	return acting_row or _stood_since_sample.has(side_is_player)


# Which side is acting in the game's current state, read in track with _game_state. current_player is not a valid object outside
# a turn, and then no side is known to be acting. The foe's stand (_log_foe_stand) reads the same object.
func _read_acting_side(controller: Node) -> void:
	var acting: Variant = controller.get("current_player") if is_instance_valid(controller) else null
	_acting_known = is_instance_valid(acting)
	_acting_is_player = _acting_known and _is_player(acting)


# Whether a change to this card may be the effect of the next card in a chain, which the bridge cannot see. The game runs the
# effects of a chain one after another, and the next one can run in the same frame in which the cause's effect ends, so the
# bridge never sees its connection. The cause has ended (it was marked when its connection was gone), the card is not the
# cause itself, and the card's own effect is of the same kind as the cause's: then the change is reported without a cause. The
# Misprinted Card's stand round-up after The World XXI's stand was credited to The World this way (2026-11-16).
# A card picked by a choice is never a chained change (_is_chosen_target).
func _chained_change(card: Dictionary) -> bool:
	if _cause.is_empty() or not bool(_cause.get("ended", false)) or card.is_empty():
		return false
	if int(card["id"]) == int(_cause["id"]):
		return false
	if _is_chosen_target(card):
		return false
	var node: Variant = instance_from_id(int(card["id"]))
	if not is_instance_valid(node) or not (node is Card) or not node.is_inside_tree() or node.is_queued_for_deletion():
		return false
	var resource: Variant = Utilities.get_effective_card_effect_resource(node)
	if not is_instance_valid(resource):
		return false
	return (resource as Object).has_signal(str(_cause["effect_type"]) + "_completed")


# Whether the card is the target that the latest choice picked, within CAUSE_FRESH_FRAMES of the choice. The choice handler applies
# the change and completes the effect in one call stack, so the cause is already ended when the change is seen. Without this, the
# target's own play effect would make the change look like the next effect of a chain (Break Limits 157 doubling a foe 10 of Hearts,
# 2026-11-18), and another effect running in that frame would take the credit (2026-12-25).
func _is_chosen_target(card: Dictionary) -> bool:
	if _chosen.is_empty() or card.is_empty():
		return false
	if int(_chosen["target"]) != int(card["id"]):
		return false
	return _frame - int(_chosen["frame"]) <= CAUSE_FRESH_FRAMES


# The cause of a value change to the card a choice picked: the card or charm that made the choice. The choice handler applies the
# change in the frame of the choice, but another card's effect can already be running in that frame: a foe's Blood Donor Card
# lowers the played Queen of Wonderland (a Heart) when the player picks the foe's 6 of Hearts to halve (2026-12-25).
func _chosen_cause(card: Dictionary) -> Dictionary:
	if not _is_chosen_target(card):
		return {}
	var origin_id: int = int(_chosen["origin"])
	var origin: Object = instance_from_id(origin_id)
	return {
		"id": origin_id,
		"is_player": bool(_chosen["is_player"]),
		"is_card": bool(_chosen["is_card"]),
		"name": _cause_name_of(origin) if is_instance_valid(origin) else "",
		"effect_type": str(_chosen["effect_type"]),
		"frame": int(_chosen["frame"]),
		"just_played": false,
		"activation": int(_chosen["activation"]),
	}


# Whether the cause is the card that has just landed, and so is the cause of its own play effect. It is so in the frame the
# card lands, and for as long as the card is held while it moves (_hold_moving_cause), because its play effect runs only at the
# end of that move. After that the cause is the effect the game has running.
func _cause_is_just_played() -> bool:
	if not _cause.has("just_played"):
		return false
	if _frame - int(_cause["frame"]) > 0:
		return false
	return true


# Holds the card that has just been played as the cause while it still moves into its pile. The game appends a played card to
# its play pile when the move starts, but runs the card's play effect only when the move ends (states/InputSleeve.gd,
# states/InputHit.gd, DeckController.gd, MovementHandler.gd). The move's handler is connected to card_move_to_new_pile_completed
# from the start of the move until its end: the input state disconnects it on completion, and every other game connection to
# that signal is a one-move connection. So while the card is still connected, its effect has not run yet. The cause's frame
# moves to this frame, so CAUSE_FRESH_FRAMES counts from the end of the move. The held cause also keeps priority over a running
# effect during the move (_track_causes): nothing else should be running while the played card moves. The hold ends for good
# when the landing move ends, or MOVE_HOLD_MAX_FRAMES after the card landed (in case the game never removes the connection). The
# end is marked in the cause, so a later move of the same card, such as the round-end move to the discard pile, does not revive it.
func _hold_moving_cause() -> void:
	if not bool(_cause.get("just_played", false)) or bool(_cause.get("move_ended", false)):
		return
	if not _is_moving_card() or _frame - int(_cause.get("landed", _cause["frame"])) > MOVE_HOLD_MAX_FRAMES:
		_cause["move_ended"] = true
		return
	_cause["frame"] = _frame


# Whether the card of the cause is still connected to the end of its move into the pile (see _hold_moving_cause). A card that is
# invalid, not in the tree, queued for deletion, or has no such connection is not moving.
func _is_moving_card() -> bool:
	var node: Variant = instance_from_id(int(_cause["id"]))
	if not is_instance_valid(node) or not (node is Node):
		return false
	var moving: Node = node
	if not moving.is_inside_tree() or moving.is_queued_for_deletion():
		return false
	if not moving.has_signal("card_move_to_new_pile_completed"):
		return false
	return not moving.get_signal_connection_list("card_move_to_new_pile_completed").is_empty()


func _side_snapshot(side: Node) -> Dictionary:
	var score_card: Node = side.get_node_or_null(SCORE_CARD_NODE)
	var snapshot := {
		"hp": int(side.get("hitpoints")),
		"maxhp": int(side.get("max_hitpoints")),
		"shield": int(side.get("shieldpoints")),
		"chips": int(side.get("chips")),
		"advantage": int(side.get("advantage")),
		"maxscore": int(score_card.get("max_score")) if score_card != null else 0,
		"cards": _play_pile(side).size(),
	}
	# The foresight flag the draw display holds (Observer._side_state reads it the same way). Only the player's going on is a benefit
	# (_pend_side_benefits, docs/architecture.md section 5.16 Foresight); it is never compared or logged.
	var draw_display := side.get_node_or_null(DECK_DISPLAY_NODE)
	snapshot["foresight"] = draw_display != null and bool(draw_display.get("foresight_active"))
	# The score is hidden while the side is moon-shrouded, so it is compared only when it is shown in both frames.
	if side.get("moon_shroud_effect_active") != true:
		snapshot["score"] = int(side.get("score"))
	# The score whether or not it is shown. Only the foe's push and bust checks read it (_note_foe_push, _credit_foe_bust), and it is
	# never logged or compared for the log: the card effect rates count what a card did, whatever the agent could see.
	snapshot["raw_score"] = int(side.get("score"))
	return snapshot


func _compare_side(entries: Array[Dictionary], key: String, who: String, previous: Dictionary, current: Dictionary) -> void:
	var word := YOUR if who == YOU else FOE
	_compare_value(entries, key + "|hp", "hp", word + " HP", int(previous["hp"]), int(current["hp"]), true, {"side": key})
	_compare_value(entries, key + "|maxhp", "hp", word + " max HP", int(previous["maxhp"]), int(current["maxhp"]), true, {"side": key, "stat": "maxHp"})
	_compare_value(entries, key + "|shield", "shield", word + " shield", int(previous["shield"]), int(current["shield"]), true, {"side": key})
	_compare_value(entries, key + "|chips", "chips", word + " chips", int(previous["chips"]), int(current["chips"]), true)
	_compare_value(entries, key + "|advantage", "advantage", word + " advantage", int(previous["advantage"]), int(current["advantage"]), true)
	if previous.has("score") and current.has("score"):
		_compare_value(entries, key + "|score", "score", word + " score", int(previous["score"]), int(current["score"]), false)
	_compare_value(entries, key + "|maxscore", "score", word + " max score", int(previous["maxscore"]), int(current["maxscore"]), false)
	_pend_side_benefits(key, previous, current)
	if key == "foe":
		_note_foe_push(previous, current)
		_credit_foe_bust(previous, current)


# One value's change, in the frame it happens. Score and max score tick during animations, so a score that changes
# again within the act updates the act's entry for it, and that entry reads "from -> to" from the first value of the
# act to the last.
# `data` is the entry's structured part. The from and to values are added to it here, so it is given without them.
func _compare_value(entries: Array[Dictionary], key: String, event: String, label: String, previous: int, current: int, with_delta: bool, data: Dictionary = {}) -> void:
	if previous == current:
		return
	var coalesce := event == "score"
	if coalesce and _open.has(key):
		var open_entry: Dictionary = _open[key]
		open_entry["_to"] = current
		open_entry["_unchanged"] = int(open_entry["_from"]) == current
		open_entry["text"] = _value_text(open_entry)
		return
	var entry := {
		"kind": "game",
		"event": event,
		"text": "",
		"_label": label,
		"_from": previous,
		"_to": current,
		"_delta": with_delta,
		"_unchanged": false,
	}
	entry["text"] = _value_text(entry)
	if not data.is_empty():
		var structured: Dictionary = data.duplicate()
		structured["from"] = previous
		structured["to"] = current
		entry["data"] = structured
	if coalesce:
		_open[key] = entry
	entries.append(entry)


func _value_text(entry: Dictionary) -> String:
	var from_value: int = entry["_from"]
	var to_value: int = entry["_to"]
	var text := "%s %d -> %d" % [entry["_label"], from_value, to_value]
	if bool(entry["_delta"]):
		text += " (%s)" % _signed(to_value - from_value)
	return text


func _signed(number: int) -> String:
	return "+%d" % number if number > 0 else "%d" % number


# The discard phase has just begun. Its discards and the start-of-round effects that unlock cards come after this, so the
# locked play cards are still locked here: each side's locked play cards stay in play. Logged once per entry.
func _log_stays(controller: Node, entries: Array[Dictionary]) -> void:
	var player := _views.valid_object(controller, "player") as Node
	var opponent := _views.valid_object(controller, "opponent") as Node
	for side in [player, opponent]:
		if side == null:
			continue
		var is_player := _is_player(side)
		var moon: bool = side.get("moon_shroud_effect_active") == true
		var who := YOU if is_player else FOE
		for card in _play_pile(side):
			if is_instance_valid(card) and card.get("card_locked") == true:
				var shown := _visible_name(_shown_card_name(card, is_player, PILE_PLAY, moon))
				entries.append(_entry("lock", "%s: %s stays in play (locked)" % [who, shown]))


# The foe's stand, logged when its InputStand state is first seen. The game runs a normal stand's effects inside that
# state and emits has_stood only from exit_state, after them, so logging on the has_stood would put the stand after
# its own effects. The current_player check keeps a stand of the player's (or a forced one) out of this path.
func _log_foe_stand(controller: Node, entries: Array[Dictionary]) -> void:
	var acting: Variant = controller.get("current_player")
	if not is_instance_valid(acting) or str(acting.get("name")) != OPPONENT_NODE:
		return
	_foe_stand_open = true
	entries.append(_entry("stand", _stand_text(false, _result_stood(controller, PLAYER_RESULT))))


# Damage and charm activations, read each frame of an encounter. They come before the value diffs, so a damage instance's
# entry is logged before the HP change it causes.
func _track_attributions(controller: Node, entries: Array[Dictionary]) -> void:
	var player := _views.valid_object(controller, "player") as Node
	var opponent := _views.valid_object(controller, "opponent") as Node
	for side in [player, opponent]:
		if side == null:
			continue
		_track_sword(side, player, opponent, entries)
		_track_charms(side, entries)


# The effect that most recently ran, which is the cause a value change is attributed to. The game records no cause
# of its own, so the bridge watches the effect completion signals: each card effect resource declares one signal
# per effect type it implements (stand_effect_completed, on_damage_taken_effect_completed, and so on), and the
# card or charm that owns the resource is the effect's cause.
#
# The game connects to a card's or a charm's completion signal BEFORE it enacts the effect, and disconnects it when
# the effect is done (DeckController.gd:1009, 2430, 2594; states/InputHit.gd:62; states/InputSleeve.gd:62;
# states/InputPlayPile.gd:23; states/DiscardPhase.gd:112). So a signal that is connected right now belongs to the
# effect that is running right now. The bridge reads that instead of guessing: it looks at the cards and charms of
# both sides and finds the one whose effect signal the game has connected.
#
# The bridge never connects to these signals itself. The game reads the connection count of play_effect_completed
# and clicked_effect_completed to decide whether another card is enacting its play effect (CardEffect239.gd:54,
# CardEffect301.gd:43,48, CardEffect304.gd:26), and a bridge connection would change the game. Reading the
# connections the game made changes nothing.
func _track_causes(controller: Node) -> void:
	_hold_moving_cause()
	var player := _views.valid_object(controller, "player") as Node
	var opponent := _views.valid_object(controller, "opponent") as Node
	var found := _running_effect(player, true)
	if found.is_empty():
		found = _running_effect(opponent, false)
	# A new activation of a sweep starts when its effect is no longer the one found.
	if found.is_empty() or int(found["id"]) != _swept_cause:
		_swept_cause = 0
	if found.is_empty():
		# The effect the game had running has finished and its connection is gone. The cause is kept for CAUSE_FRESH_FRAMES, because
		# a change can still belong to it, but it is marked as ended so a chained effect can be told apart (_chained_change). A play
		# effect's cause is not marked: the card that has just landed is the cause of its own play effect.
		if not _cause.is_empty() and not bool(_cause.get("just_played", false)):
			_cause["ended"] = true
		return
	# A card that has just landed is the cause of its own play effect, and that is known more exactly than the
	# running effect, so it is kept.
	if _cause_is_just_played():
		return
	# A card can move to the other side while its effect runs: the Business Card (174) goes into the foe's play pile when it
	# swaps, so the foe's side is the one that finds it. Its owner is still the side that played it, so the earlier side is kept
	# while the same effect is fresh.
	if _is_fresh_cause(found):
		found["is_player"] = _cause["is_player"]
	# The activation goes on while the same effect is fresh and has not ended. Any other effect starts a new activation.
	var continues: bool = _is_fresh_cause(found) and not bool(_cause.get("ended", false)) and int(_cause.get("activation", 0)) != 0
	if continues:
		found["activation"] = int(_cause["activation"])
	else:
		_activation += 1
		found["activation"] = _activation
	_cause = found


# Whether the cause is still the effect that was found: the same card or charm, seen within CAUSE_FRESH_FRAMES.
func _is_fresh_cause(found: Dictionary) -> bool:
	if _cause.is_empty() or int(_cause["id"]) != int(found["id"]):
		return false
	return _frame - int(_cause["frame"]) <= CAUSE_FRESH_FRAMES


# The card or charm of a side whose effect is running now, with the effect type. The game connects to the effect's
# completion signal before it enacts the effect, so the connected signal names the effect that is running.
#
# The Fingerprint Card is the last choice. While it exploits a card, both have a connected effect, and the exploited card is the
# cause of its own benefit. The Fingerprint Card has no benefit of its own, so it is found only when nothing else is.
func _running_effect(side: Node, is_player: bool) -> Dictionary:
	if not is_instance_valid(side):
		return {}
	var fingerprint: Dictionary = {}
	for card in _side_cards(side):
		if not is_instance_valid(card):
			continue
		var resource: Variant = Utilities.get_effective_card_effect_resource(card)
		if not is_instance_valid(resource):
			continue
		var effect_type := _connected_effect(resource)
		if effect_type == "" or (_after_round and not AFTER_ROUND_EFFECTS.has(effect_type)):
			continue
		var found: Dictionary = {
			"id": int(card.get_instance_id()),
			"is_player": is_player,
			"is_card": true,
			"name": _cause_name_of(card),
			"effect_type": effect_type,
			"frame": _frame,
			"just_played": false,
		}
		if _effect_card_id(card) != FINGERPRINT_CARD_ID:
			return found
		if fingerprint.is_empty():
			fingerprint = found
	for charm in _charm_list(side):
		if not is_instance_valid(charm):
			continue
		var effect_type := _connected_effect(charm)
		if effect_type == "" or (_after_round and not AFTER_ROUND_EFFECTS.has(effect_type)):
			continue
		return {
			"id": int(charm.get_instance_id()),
			"is_player": is_player,
			"is_card": false,
			"name": _cause_name_of(charm),
			"effect_type": effect_type,
			"frame": _frame,
			"just_played": false,
		}
	return fingerprint


# The effect type whose completion signal the game has connected on this resource, or "" when it has connected
# none. The effect types that can change a card's value are the ones looked for.
func _connected_effect(resource: Object) -> String:
	for effect_type in TRACKED_EFFECTS:
		var signal_name: String = str(effect_type) + "_completed"
		if not resource.has_signal(signal_name):
			continue
		if resource.get_signal_connection_list(signal_name).is_empty():
			continue
		return str(effect_type)
	return ""


# The effect that is now the cause. The card's name is read now, and not when the effect ran: a card drawn from
# the draw pile is still face down at that moment and only shows its face later.
func _set_cause(card_or_charm: Object, is_player: bool, effect_type: String) -> void:
	if not is_instance_valid(card_or_charm):
		return
	_activation += 1
	_cause = {
		"id": int(card_or_charm.get_instance_id()),
		"is_player": is_player,
		"is_card": _is_card_node(card_or_charm),
		"name": _cause_name_of(card_or_charm),
		"effect_type": effect_type,
		"frame": _frame,
		"just_played": false,
		"activation": _activation,
	}


# The cause of a value change by a card that has just been played. The card is found by its instance id, which the
# value diff has already looked up.
func _set_cause_by_id(id: int, is_player: bool, effect_type: String) -> void:
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card):
		return
	_set_cause(card, is_player, effect_type)


# The name of the card or charm that is the cause, as the screen shows it. A card that is face down or shrouded
# has no name the agent can see, so it has none here either.
#
# The name is read when the cause is set, and the card is often still face down then: a card drawn from the draw
# pile is face down until it lands. So the name is read again when the entry is written, by which time the card has
# turned face up. The name is kept in the cause, and the entry reads the card's own view when it can.
func _cause_name_of(card_or_charm: Object) -> String:
	if not (card_or_charm is Node):
		return ""
	var node: Node = card_or_charm as Node
	if node.has_signal("lucky_charm_clicked"):
		# A lucky charm: its name is on the node.
		return tr(str(node.get("charm_name")))
	if "card_id" in node:
		if bool(node.get("card_shrouded")) or bool(node.get("card_facedown")):
			return ""
		return _card_name(node.get("card_id"))
	return ""


# The cause's name as it reads now, when the card has turned face up. The cause keeps the card's instance id, so
# the card is looked up again; a card that is gone has no name to give.
func _cause_name_now(cause: Dictionary) -> String:
	var card: Object = instance_from_id(int(cause["id"]))
	if not is_instance_valid(card):
		return str(cause["name"])
	return _cause_name_of(card)


# Whether an object is a card rather than a lucky charm: the charm has the completion signal the card does not have.
func _is_card_node(obj: Object) -> bool:
	return not obj.has_signal("lucky_charm_clicked") and "card_id" in obj


# Whether a cause can be credited with a benefit or a creation: a card of the player's, and not a card that has just landed
# in the after-round phase, whose play is not what paid out there.
func _is_benefit_cause(cause: Dictionary) -> bool:
	if cause.is_empty() or not bool(cause.get("is_card", false)) or not bool(cause.get("is_player", false)):
		return false
	if _after_round and not AFTER_ROUND_EFFECTS.has(str(cause.get("effect_type", ""))):
		return false
	return not (_after_round and bool(cause.get("just_played", false)))


# Credits this frame's pending benefits and creations to the cause, when the cause can take them. A flexible card's own
# adjustment is no unbust, and a card that was moved is not its own benefit. A card that appeared is not its own creator.
# An unbust that follows a recent burn of a player's card is credited to that card instead, whatever the cause is. A shred
# by a SHRED_BENEFIT_IDS card is the exception: the unbust is that shredder's (_credit_burn_to_shredder).
# A foe_card_value is credited once per activation of the cause (_foe_value_activation), however many frames it spans.
func _attribute_pending() -> void:
	var cause := _cause_of({})
	if _is_benefit_cause(cause) and _shredder(int(cause["id"])) != null:
		_credit_burn_to_shredder(cause)
	var rest: Array[Dictionary] = []
	for pending in _pending:
		if str(pending["kind"]) == "unbust" and not _flex_adjusted and _credit_unbust_to_burn():
			continue
		rest.append(pending)
	for pending in rest:
		var kind := str(pending["kind"])
		var pending_cause := cause
		if kind == "foe_card_value" and not _chosen_foe_value_cause.is_empty():
			pending_cause = _chosen_foe_value_cause
		if not _is_benefit_cause(pending_cause):
			continue
		if kind == "unbust" and _flex_adjusted:
			continue
		# The +1 advantage of a won round is a game rule, not a round-end card's effect (no round-end card grants it).
		if kind == "advantage" and _after_round:
			continue
		var exclude := int(pending["exclude"])
		if exclude != 0 and exclude == int(pending_cause["id"]):
			continue
		if kind == "moved":
			_credit_chosen_move(pending, int(pending_cause["id"]))
		elif kind == "create":
			_credit_create(int(pending_cause["id"]), int(pending["created"]))
		elif kind == "take":
			_credit_take(int(pending_cause["id"]), pending)
		elif kind == "transform":
			_credit_transform(int(pending_cause["id"]), pending)
		elif kind == "shred":
			_credit_shred(int(pending_cause["id"]))
		elif kind == "lock":
			_credit_listed("lock", int(pending_cause["id"]), LOCK_BENEFIT_IDS)
		elif kind == "unlock":
			_credit_listed("unlock", int(pending_cause["id"]), UNLOCK_BENEFIT_IDS)
		else:
			# One foe_card_value per activation: more cards raised by the same activation, or over more frames, earn nothing more.
			if kind == "foe_card_value":
				var activation: int = int(pending_cause.get("activation", 0))
				if activation != 0 and activation == _foe_value_activation:
					continue
				_foe_value_activation = activation
			_credit_cause(kind, int(pending_cause["id"]))
	_pending.clear()
	_chosen_foe_value_cause = {}


# Credits an unbust to the player's card whose burn was seen no more than UNBUST_BURN_FRAMES ago, and clears that burn, so one
# burn explains one unbust. The exploiter is named as in _benefit_of. Returns false when there is no such burn, and the unbust
# then takes the usual path. A burn that _credit_burn_to_shredder repointed names the shredder instead.
func _credit_unbust_to_burn() -> bool:
	if _last_player_burn.is_empty() or _after_round:
		return false
	if _frame - int(_last_player_burn["frame"]) > UNBUST_BURN_FRAMES:
		return false
	var benefit: Dictionary = {"type": "benefit", "instance": int(_last_player_burn["instance"]), "cardId": str(_last_player_burn["card_id"]), "kind": "unbust"}
	var exploiter: int = int(_last_player_burn["exploiter"])
	if exploiter != 0:
		benefit["exploitedBy"] = exploiter
	_card_stats.append(benefit)
	_last_player_burn = {}
	return true


func _credit_cause(kind: String, id: int) -> void:
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card):
		return
	_card_stats.append(_benefit_of(card, kind))


# Credits a shred of a player's card to the cause only when the cause's effect is one that shreds a picked card (SHRED_BENEFIT_IDS).
# A Glitched Card that copies one of them counts too (_effect_card_id).
func _credit_shred(id: int) -> void:
	if _shredder(id) == null:
		return
	_credit_cause("shred", id)


# Credits a lock or an unlock of a card to the cause only when the cause's effect is one listed in ids (LOCK_BENEFIT_IDS or
# UNLOCK_BENEFIT_IDS). A Glitched Card that copies one of them counts too (_effect_card_id).
func _credit_listed(kind: String, id: int, ids: Dictionary) -> void:
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card) or not ids.has(_effect_card_id(card)):
		return
	_credit_cause(kind, id)


# The card with this instance id when it is valid and one that shreds a picked card (SHRED_BENEFIT_IDS), else null.
func _shredder(id: int) -> Object:
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card) or not SHRED_BENEFIT_IDS.has(_effect_card_id(card)):
		return null
	return card


# An unbust after a shred of a player's card by a SHRED_BENEFIT_IDS card is that card's, not the shredded card's
# (docs/architecture.md section 5.16). The shred is pending with the shredded card as its exclude, so it is matched by
# that id, and the burn is repointed to the shredder. The frame is kept, so the unbust window does not move.
func _credit_burn_to_shredder(cause: Dictionary) -> void:
	if _last_player_burn.is_empty():
		return
	var shredder: Object = _shredder(int(cause["id"]))
	if shredder == null:
		return
	var shredded: int = int(_last_player_burn.get("instance", 0))
	for pending in _pending:
		if str(pending["kind"]) == "shred" and int(pending["exclude"]) == shredded:
			_last_player_burn["instance"] = int(cause["id"])
			_last_player_burn["card_id"] = str(shredder.get("card_id"))
			_last_player_burn["exploiter"] = _exploiter_of(shredder)
			return


# Credits a move to the cause when its table entry names the move: the card landed in the named pile on the named side. A sweep
# credits its first qualifying move of an activation only (_swept_cause), so a sweep with no qualifying move credits nothing. The
# discard phase is left out, because the game discards the played cards there itself.
func _credit_chosen_move(pending: Dictionary, id: int) -> void:
	if _game_state == DISCARD_STATE:
		return
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card):
		return
	var rule: Dictionary = CHOSEN_MOVE_BENEFITS.get(_effect_card_id(card), {})
	if rule.is_empty() or str(rule["pile"]) != str(pending["pile"]):
		return
	var side := str(rule["side"])
	if side != "any" and (side == "player") != bool(pending["is_player"]):
		return
	if bool(rule.get("sweep", false)):
		if _swept_cause == id:
			return
		_swept_cause = id
	_credit_cause(str(rule["kind"]), id)


# A create event: the card that made a new card, and the new card's instance. The creator is the cause's card.
func _credit_create(id: int, created: int) -> void:
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card):
		return
	var entry: Dictionary = {"type": "create", "instance": id, "cardId": str(card.get("card_id")), "created": created}
	var exploiter: int = _exploiter_of(card)
	if exploiter != 0:
		entry["exploitedBy"] = exploiter
	_card_stats.append(entry)


# A card the player took from the foe (_note_taken). When it landed in the play pile its play is counted, as _note_card_entry
# counts one, and then it is linked to the card that took it, so its later benefits count for the taker. The play comes first.
func _credit_take(taker: int, pending: Dictionary) -> void:
	var taken := int(pending["created"])
	if str(pending["to"]) == PILE_PLAY:
		_card_stats.append(_play_event(taken, str(pending["card_id"]), str(pending["card_id"]), str(pending["from"]), bool(pending["foil"])))
	_credit_create(taker, taken)


# A transform by the cause (_note_transform): the transformed card is the same instance, so it is a link to the transformer, not a
# benefit. Its later benefits count for the transformer, as a created card's count for its creator. An exploit of the transformer is
# named as in _credit_create.
func _credit_transform(id: int, pending: Dictionary) -> void:
	var card: Object = instance_from_id(id)
	if not is_instance_valid(card):
		return
	var entry: Dictionary = {"type": "transform", "instance": id, "cardId": str(card.get("card_id")), "transformed": int(pending["transformed"])}
	var exploiter: int = _exploiter_of(card)
	if exploiter != 0:
		entry["exploitedBy"] = exploiter
	_card_stats.append(entry)


# The instance id of the Fingerprint Card whose exploit is running on this card, or 0 when none is. The Fingerprint Card appends each
# card it exploits to its exploited_cards before the click, and clears the list when it ends. It stays connected while it runs.
func _exploiter_of(card: Object) -> int:
	if not is_instance_valid(card) or not (card is Node) or not _is_card_node(card):
		return 0
	var side: Node = (card as Node).get_parent()
	if not is_instance_valid(side):
		return 0
	for candidate in _side_cards(side):
		if not is_instance_valid(candidate) or candidate == card:
			continue
		if _effect_card_id(candidate) != FINGERPRINT_CARD_ID:
			continue
		var resource: Variant = Utilities.get_effective_card_effect_resource(candidate)
		if not is_instance_valid(resource) or _connected_effect(resource) == "":
			continue
		var exploited: Variant = resource.get("exploited_cards")
		if typeof(exploited) != TYPE_ARRAY:
			continue
		for exploited_card in exploited:
			if is_instance_valid(exploited_card) and exploited_card == card:
				return int(candidate.get_instance_id())
	return 0


# Whether the card is one a Fingerprint Card of its side is exploiting now: in the Fingerprint Card's exploited_cards, which it
# appends before each click and clears at the end. Synchronous exploits can run several cards in one frame, so the last card alone
# is not enough (two Jacks in a Box changed in one frame). The Fingerprint Card exploits its owner's other cards one after another, so the previous card's effect can still be the held cause when the next card (Jack
# in a Box, 10 -> 0) changes its value in a synchronous exploit; that change is the exploited card's own (fix, 2026-12-06).
func _exploiting_now(card: Dictionary) -> bool:
	if str(card["pile"]) != PILE_PLAY:
		return false
	var node: Variant = instance_from_id(int(card["id"]))
	if not is_instance_valid(node) or not (node is Card) or not node.is_inside_tree() or node.is_queued_for_deletion():
		return false
	var side: Node = (node as Node).get_parent()
	if not is_instance_valid(side):
		return false
	for candidate in _side_cards(side):
		if not is_instance_valid(candidate) or candidate == node:
			continue
		if _effect_card_id(candidate) != FINGERPRINT_CARD_ID:
			continue
		var resource: Variant = Utilities.get_effective_card_effect_resource(candidate)
		if not is_instance_valid(resource) or _connected_effect(resource) == "":
			continue
		var exploited: Variant = resource.get("exploited_cards")
		if typeof(exploited) == TYPE_ARRAY and (exploited as Array).has(node):
			return true
	return false


# A benefit event for a card: its instance, its card id and the kind of benefit. A benefit caused by an exploit names the
# Fingerprint Card that made it, as exploitedBy.
func _benefit_of(card: Object, kind: String) -> Dictionary:
	var benefit: Dictionary = {"type": "benefit", "instance": int(card.get_instance_id()), "cardId": str(card.get("card_id")), "kind": kind}
	var exploiter: int = _exploiter_of(card)
	if exploiter != 0:
		benefit["exploitedBy"] = exploiter
	return benefit


# Adds a pending benefit when it occurred. exclude is the instance a card moved, which cannot be its own benefit.
func _pend_if(occurred: bool, kind: String, exclude: int = 0) -> void:
	if occurred:
		_pending.append({"kind": kind, "exclude": exclude})


# The benefits of a side's values this frame: the player's heals, shield, chips, advantage and max score, its unbust, its
# foresight going on, and the foe's max score going down. A foresight that was already on is no new grant (section 5.16).
func _pend_side_benefits(key: String, previous: Dictionary, current: Dictionary) -> void:
	if key == "you":
		_pend_if(int(current["hp"]) > int(previous["hp"]), "heal")
		_pend_if(int(current["shield"]) > int(previous["shield"]), "shield")
		_pend_if(int(current["chips"]) > int(previous["chips"]), "chips")
		_pend_if(int(current["advantage"]) > int(previous["advantage"]), "advantage")
		_pend_if(int(current["maxscore"]) > int(previous["maxscore"]), "max_score")
		_pend_if(_unbusted(previous, current), "unbust")
		var foresight_granted: bool = not bool(previous.get("foresight", false)) and bool(current.get("foresight", false))
		_pend_if(foresight_granted, "foresight")
	else:
		_pend_if(int(current["maxscore"]) < int(previous["maxscore"]), "foe_max_score")


# Whether a score came back under its max score this frame, from over it. A score hidden in either frame is not compared. A score
# that falls to 0 with no card left in the play pile is the round's reset of the play pile, not an unbust. A card such as Get Out of Jail Free (167) can still tie the score to 0 with cards in the play pile, and that is an unbust.
func _unbusted(previous: Dictionary, current: Dictionary) -> bool:
	if not (previous.has("score") and current.has("score")):
		return false
	return int(previous["score"]) > int(previous["maxscore"]) and int(current["score"]) <= int(current["maxscore"]) and int(current.get("cards", 0)) > 0


# A card the foe puts into its play pile this frame. The 7 of Clubs that Four Mana Seven Seven puts there on the player's own turn
# is a push by that card, the card whose start-of-turn effect is running (_start_of_turn_card). The game enacts the start-of-turn
# effects of the acting side's play pile one at a time and connects the running one's completion signal (states/StartOfTurnActions.gd),
# so the card is found by that connection. Any other card the foe gets is its own doing, and it cancels a push made before it: the
# foe's own start-of-turn effects add their cards to its play pile, and a bust after them is the foe's own.
func _note_foe_arrivals(controller: Node, player: Node, previous: Dictionary, current: Dictionary) -> void:
	for id in current:
		var now: Dictionary = current[id]
		if bool(now["is_player"]) or str(now["pile"]) != PILE_PLAY:
			continue
		if previous.has(id) and str(previous[id]["pile"]) == PILE_PLAY:
			continue
		var card: Object = instance_from_id(int(id))
		if is_instance_valid(card) and str(card.get("origin_card_id")) == FOUR_MANA_SEVEN_SEVEN_ID and not _after_round and controller.get("current_player") == player:
			var owner := _start_of_turn_card(player)
			if owner != 0:
				_foe_push = {"id": owner, "frame": _frame}
				continue
		# Any other card the foe puts into its play pile is its own doing (its draw, or its own start-of-turn effect), so a push
		# before it is no longer what busts the foe after it.
		_foe_push = {}


# The instance id of the player's play-pile card whose start-of-turn effect is running, or 0 when none is. Only the running
# effect's resource has its completion signal connected.
func _start_of_turn_card(player: Node) -> int:
	for card in _play_pile(player):
		if not is_instance_valid(card) or _effect_card_id(card) != FOUR_MANA_SEVEN_SEVEN_ID:
			continue
		var resource: Variant = Utilities.get_effective_card_effect_resource(card)
		if not is_instance_valid(resource):
			continue
		var effect: Object = resource
		if effect.has_signal("start_of_turn_effect_completed") and not effect.get_signal_connection_list("start_of_turn_effect_completed").is_empty():
			return int(card.get_instance_id())
	return 0


# A player card pushes the foe when the foe's score rises or its max score falls while a player card is the cause. A rise with no
# player card behind it, such as the foe's own draw, is no push. The bridge's exploit of a foe's Communist Party Card is a push too
# when the foe's score rises (_is_foe_communist_exploit).
func _note_foe_push(previous: Dictionary, current: Dictionary) -> void:
	if _after_round:
		return
	var cause := _cause_of({})
	var rose: bool = previous.has("raw_score") and current.has("raw_score") and int(current["raw_score"]) > int(previous["raw_score"])
	if _is_benefit_cause(cause):
		if rose or int(current["maxscore"]) < int(previous["maxscore"]):
			_foe_push = {"id": int(cause["id"]), "frame": _frame}
	elif rose and _is_foe_communist_exploit(cause):
		_foe_push = {"id": int(cause["id"]), "frame": _frame}


# The bridge's own exploit (note_own_click) of a foe's Communist Party Card. The card's clicked effect sets its value so that its
# owner's score equals the other player's (CardEffect254.gd), so the foe's score is raised to the player's, and the foe busts when
# that is over its max. The card is the foe's, so it is no benefit cause (_is_benefit_cause), but its exploit is the push.
func _is_foe_communist_exploit(cause: Dictionary) -> bool:
	if cause.is_empty() or not bool(cause.get("is_card", false)) or bool(cause.get("is_player", false)):
		return false
	if str(cause.get("effect_type", "")) != "clicked_effect":
		return false
	var card: Object = instance_from_id(int(cause["id"]))
	return is_instance_valid(card) and _effect_card_id(card) == COMMUNIST_PARTY_CARD_ID


# The foe going over its max score within FOE_BUST_PUSH_FRAMES of a push is that card's foe_bust benefit. The bust is the score
# crossing its max in this frame, which the game's bust rule makes (ScoreCard.update_score assigns the score and emits the bust in one
# call). A bust with no push in that window is no benefit, and one push is spent by the first bust it explains. The raw score is
# read, so a bust of a moon-shrouded foe counts too.
func _credit_foe_bust(previous: Dictionary, current: Dictionary) -> void:
	if _after_round or not (previous.has("raw_score") and current.has("raw_score")):
		return
	if not (int(previous["raw_score"]) <= int(previous["maxscore"]) and int(current["raw_score"]) > int(current["maxscore"])):
		return
	var push := _foe_push
	_foe_push = {}
	if push.is_empty() or _frame - int(push["frame"]) > FOE_BUST_PUSH_FRAMES:
		return
	var card: Object = instance_from_id(int(push["id"]))
	if is_instance_valid(card):
		_card_stats.append(_benefit_of(card, "foe_bust"))


# The Treasure Vault's tokens, read in every frame outside the after-round phase. Its blackjack modification removes them in
# that phase, before damage_determined (CardEffect323), so the last count before it is the one the trigger was checked against.
func _track_vault_tokens(controller: Node) -> void:
	if _after_round:
		return
	_vault_tokens = {}
	var player: Node = _views.valid_object(controller, "player") as Node
	if player == null:
		return
	for card in _play_pile(player):
		if is_instance_valid(card) and _effect_card_id(card) == VAULT_CARD_ID:
			_vault_tokens[int(card.get_instance_id())] = int(card.get("token_count"))


# A card's move into a pile, as a play event, a pending creation or a pending to_sleeve benefit. Only the player's cards count.
# A card that appears in any pile may have been made by a card of the player's, so its creation waits for its cause, and it is
# not its own creator (exclude). A card that appeared in the play pile is still a play, but it is not the card just played
# (_note_new_play_piles skips it), so its creator is the cause. A card that moved into the sleeve is not its own to_sleeve
# benefit, so it is excluded too.
func _note_card_entry(id: int, now: Dictionary, from_pile: String, appeared: bool) -> void:
	if not bool(now["is_player"]):
		return
	var pile := str(now["pile"])
	if appeared:
		_pending.append({"kind": "create", "exclude": id, "created": id})
	if pile == PILE_PLAY:
		_card_stats.append(_play_event(id, _counted_card_id(now), str(now["id"]), from_pile, bool(now.get("foil", false))))
	elif not appeared and pile == PILE_HAND:
		_pending.append({"kind": "to_sleeve", "exclude": id})


# A play event for the card-stat tracker (CardStatEvent "play"). card_id is the id the play is counted under (_counted_card_id for a
# proxied card); handy_id is the card's current id, which decides "handy" (the chosen card's behaviour). A foil copy adds "foil": true;
# a plain copy has no such field.
func _play_event(instance: int, card_id: String, handy_id: String, from_pile: String, foil: bool) -> Dictionary:
	var entry: Dictionary = {"type": "play", "instance": instance, "cardId": card_id, "from": from_pile, "handy": HANDY_IDS.has(handy_id)}
	if foil:
		entry["foil"] = true
	return entry


# A proxied card (original id 314, current id something else) is counted as a play of the Proxy Card, so its plays and benefits go
# to the Proxy Card (docs/architecture.md section 5.16).
func _counted_card_id(now: Dictionary) -> String:
	if str(now.get("original", "")) == PROXY_CARD_ID:
		return PROXY_CARD_ID
	return str(now["id"])


# A card that landed in the discard pile or the draw pile, from any pile, or that changed side within the draw pile (221 sends a
# card from the player's draw pile to the foe's). It is a benefit only of the card whose effect moved it (CHOSEN_MOVE_BENEFITS),
# which _attribute_pending checks.
func _note_chosen_move(id: int, was: Dictionary, now: Dictionary) -> void:
	var pile := str(now["pile"])
	if pile != PILE_DISCARD and pile != PILE_DRAW:
		return
	if pile == str(was["pile"]) and bool(was["is_player"]) == bool(now["is_player"]):
		return
	_pending.append({"kind": "moved", "exclude": id, "pile": pile, "is_player": bool(now["is_player"])})


# A card that changed from the foe's side to the player's, in the same instance: the Business Card (174) and The Sun XIX (292) take
# a card of the foe's this way, and the bridge sees no new card and no pile move in the same pile. It is a pending take, which
# _attribute_pending credits to the card that took it. Only a change to the player's side counts; the other way is no take.
func _note_taken(id: int, was: Dictionary, now: Dictionary) -> void:
	if bool(was["is_player"]) or not bool(now["is_player"]):
		return
	_pending.append({"kind": "take", "exclude": id, "created": id, "card_id": str(now["id"]), "from": str(was["pile"]), "to": str(now["pile"]), "foil": bool(now.get("foil", false))})


# A player's card whose card id changed in the same instance, pile and side: Card.transform_card (Kingmaker 239, 130, 281 and 301)
# calls set_card_id on the same node. It is a pending transform, which _attribute_pending credits to the card that did it
# (_credit_transform). A foe card's change is not noted here (_foe_transformed).
func _note_transform(id: int, was: Dictionary, now: Dictionary) -> void:
	if not bool(now["is_player"]) or str(was["id"]) == str(now["id"]):
		return
	_pending.append({"kind": "transform", "exclude": id, "transformed": id, "card_id": str(now["id"])})


# Sword damage to the foe. The player's card that dealt it is credited with the damage, and the play pile's damage multipliers
# count once per player-dealt damage instance (docs/architecture.md section 5.16). A reflected sword the player did not deal
# is not multiplied by the game, so it is not credited. After the round the multipliers are the round's event.
func _credit_sword_damage(source: Dictionary, side: Node, player: Node, amount: int) -> void:
	if amount <= 0 or _is_player(side):
		return
	var card: Variant = source["card"]
	if is_instance_valid(card) and bool(source["is_player"]):
		_card_stats.append(_benefit_of(card, "damage"))
	if not _after_round and bool(source["is_player"]):
		_credit_multipliers(player, false)


# The damage multipliers in the play pile: Moon, The Moon and Expulsion always, and XV The Devil on a blackjack round.
func _credit_multipliers(player: Node, round_damage: bool) -> void:
	if not is_instance_valid(player):
		return
	for card in _play_pile(player):
		if not is_instance_valid(card):
			continue
		var effect_id := _effect_card_id(card)
		if DAMAGE_MULTIPLIER_IDS.has(effect_id) or (round_damage and effect_id == ROUND_DAMAGE_MULTIPLIER_ID):
			_card_stats.append(_benefit_of(card, "damage_multiplier"))


# The round's card events, for a round the player won with damage: its damage multipliers, and on a blackjack the play pile's
# cards for the Treasure Vault's trigger. The winner is the player's own node.
func _card_round_events(round_result: Dictionary) -> void:
	var winner: Variant = round_result.get("winner", null)
	if not is_instance_valid(winner) or not _is_player(winner):
		return
	if int(round_result.get("damage", 0)) <= 0:
		return
	var player: Node = winner as Node
	var blackjack := bool(round_result.get("winner_blackjacked", false))
	_credit_multipliers(player, blackjack)
	if blackjack:
		_card_stats.append({"type": "blackjack", "cards": _blackjack_cards(player)})


# The play pile's cards for a blackjack: instance, card id, suit and value. A Treasure Vault that had its tokens is flagged
# with vaultTriggered, which is read from the count the card had before the after-round phase.
func _blackjack_cards(player: Node) -> Array:
	var cards: Array = []
	for card in _play_pile(player):
		if not is_instance_valid(card):
			continue
		var instance := int(card.get_instance_id())
		var entry := {
			"instance": instance,
			"cardId": str(card.get("card_id")),
			"suit": str(card.get("card_suit")),
			"value": int(card.get("card_value")),
		}
		if int(_vault_tokens.get(instance, 0)) >= CardParameters.VAULT_TOKEN_NUMBER:
			entry["vaultTriggered"] = true
		cards.append(entry)
	return cards


# The sword of a side's ID card is shown once per damage instance, at the instance's origin, and sweeps to the card. A
# new instance is a sword that becomes visible after being hidden (a re-show right after a hide counts too), or one whose
# label text changes while it stays visible. A sweep that moves the sword far in one frame is not a new instance: a
# fast sweep does that while the same instance stays visible.
func _track_sword(side: Node, player: Node, opponent: Node, entries: Array[Dictionary]) -> void:
	var id_card := side.get_node_or_null(ID_CARD_NODE)
	if id_card == null:
		return
	var sword := id_card.get_node_or_null(SWORD_NODE) as Node2D
	if sword == null:
		return
	var key := sword.get_instance_id()
	var state: Dictionary = _swords.get(key, {"shown": false, "text": ""})
	if not sword.is_visible_in_tree():
		state["shown"] = false
	else:
		var label := sword.get_node_or_null(SWORD_LABEL_NODE) as Label
		var text := label.text if label != null else ""
		if not state["shown"] or text != state["text"]:
			_log_sword_trigger(sword, state, text)
			entries.append(_damage_entry(sword, side, player, opponent, text))
		state["shown"] = true
		state["text"] = text
	_swords[key] = state


# Dev runs only: each sword trigger, with the state it changed from.
func _log_sword_trigger(sword: Node2D, state: Dictionary, text: String) -> void:
	if not ("--harness-dev" in OS.get_cmdline_user_args()):
		return
	print("Harness: sword trigger text=%s shown_before=%s text_before=%s at=%s" % [
		text, str(state["shown"]), str(state["text"]), str(sword.global_position)])


func _damage_entry(sword: Node2D, side: Node, player: Node, opponent: Node, text: String) -> Dictionary:
	var verb := "reflected" if _sword_reflects(sword) else "dealt"
	var target := "you" if _is_player(side) else "the foe"
	var source := _damage_source(sword.global_position, player, opponent)
	var amount := text.to_int()
	_credit_sword_damage(source, side, player, amount)
	return _entry("damage", "%s %s %d damage to %s" % [str(source["text"]), verb, amount, target])


func _sword_reflects(sword: Node2D) -> bool:
	var reflect := sword.get_node_or_null(SWORD_REFLECT_NODE) as CanvasItem
	return reflect != null and reflect.is_visible_in_tree()


# What dealt damage from an origin: a play-pile card or a lucky charm on either side, with whose it is in brackets; the
# stake cost; or nothing the bridge can name.
func _damage_source(origin: Vector2, player: Node, opponent: Node) -> Dictionary:
	for side in [player, opponent]:
		if side == null:
			continue
		var mine := _is_player(side)
		var belongs := "yours" if mine else "the foe's"
		var card := _card_at(origin, side)
		if card != null:
			var moon: bool = side.get("moon_shroud_effect_active") == true
			var shown := _shown_card_name(card, mine, PILE_PLAY, moon)
			return {"text": "%s (%s)" % [shown if shown != "" else HIDDEN_CARD, belongs], "card": card, "is_player": mine}
		var charm := _charm_at(origin, side)
		if charm != null:
			return {"text": "%s (%s)" % [_views.charm_view(charm, side)["name"], belongs], "card": null, "is_player": mine}
	if _near(HighStakesUtils.get_modifier_chip_center(), origin):
		return {"text": "The stake cost", "card": null, "is_player": false}
	# The origin missed the card's centre while it animated, so name the dealer whose deal_damage_completed connection is live.
	for side in [player, opponent]:
		if side == null:
			continue
		var dealer: Object = _dealing_card(side)
		if dealer != null:
			var mine: bool = _is_player(side)
			var moon: bool = side.get("moon_shroud_effect_active") == true
			var shown := _shown_card_name(dealer, mine, PILE_PLAY, moon)
			return {"text": "%s (%s)" % [shown if shown != "" else HIDDEN_CARD, "yours" if mine else "the foe's"], "card": dealer, "is_player": mine}
	return {"text": "A card or charm", "card": null, "is_player": false}


# The play-pile or sleeve card whose centre is at the origin, if any.
func _card_at(origin: Vector2, side: Node) -> Object:
	for pile in [_play_pile(side), _sleeve_pile(side)]:
		for card in pile:
			if not is_instance_valid(card):
				continue
			var card_node := card as Node2D
			if card_node == null or not card_node.is_inside_tree() or card_node.is_queued_for_deletion():
				continue
			if _near(card_node.global_position + SystemParameters.CARD_CENTRE_OFFSET, origin):
				return card_node
	return null


# The play-pile or sleeve card whose effect resource the side's deal_damage_completed connection names, or null. The origin of a
# damage can miss the card's centre by 15 to 33 px while the card animates, so the origin match cannot see it. The card
# connects its effect to the dealer's signal before it deals, and the game emits the signal only after the taker's damage
# animation, so the connection is still live while the sword is visible (CardEffect222.gd does this for the Jackhammer).
# Only the dealer's play pile and sleeve are searched.
func _dealing_card(side: Node) -> Object:
	if not is_instance_valid(side) or not side.has_signal("deal_damage_completed"):
		return null
	for connection in side.get_signal_connection_list("deal_damage_completed"):
		var callable: Callable = connection["callable"]
		var target: Object = callable.get_object()
		if not is_instance_valid(target) or not (target is Resource):
			continue
		for pile in [_play_pile(side), _sleeve_pile(side)]:
			for card in pile:
				if is_instance_valid(card) and Utilities.get_effective_card_effect_resource(card) == target:
					return card
	return null


# The lucky charm whose centre is at the origin, if any. The game passes a charm's damage origin as its position plus
# SystemParameters.LUCKY_CHARM_CENTRE_OFFSET (e.g. LuckyCharmChainLetter.gd:20), the same way a card uses CARD_CENTRE_OFFSET.
func _charm_at(origin: Vector2, side: Node) -> Object:
	for charm in _charm_list(side):
		if not is_instance_valid(charm):
			continue
		var charm_node := charm as Node2D
		if charm_node != null and _near(charm_node.global_position + SystemParameters.LUCKY_CHARM_CENTRE_OFFSET, origin):
			return charm_node
	return null


func _near(point: Vector2, origin: Vector2) -> bool:
	return point.distance_to(origin) <= ORIGIN_TOLERANCE


func _play_pile(side: Node) -> Array:
	var cards: Variant = side.get("play_pile")
	return cards if typeof(cards) == TYPE_ARRAY else []


func _sleeve_pile(side: Node) -> Array:
	var cards: Variant = side.get("sleeve_pile")
	return cards if typeof(cards) == TYPE_ARRAY else []


func _charm_list(side: Node) -> Array:
	var charm_controller := side.get_node_or_null(LUCKY_CHARM_CONTROLLER_NODE)
	if charm_controller == null:
		return []
	var charm_list: Variant = charm_controller.get("lucky_charm_list")
	return charm_list if typeof(charm_list) == TYPE_ARRAY else []


# The shown name of the side's Bamboo lucky charm, or "" when the side has none. Bamboo raises its owner's first played card
# (LuckyCharmBamboo.gd), and the name is what the log gives that change (_bamboo_change).
func _bamboo_name(side: Node) -> String:
	for charm in _charm_list(side):
		if is_instance_valid(charm) and int(charm.get("id")) == LuckyCharmList.Charm.BAMBOO:
			return tr(str(charm.get("charm_name")))
	return ""


# Every card of a side, in the piles the bridge reads. The draw pile is left out: its cards are off the tree.
func _side_cards(side: Node) -> Array:
	var cards: Array = []
	for pile in [
		[PILE_HAND, side.get("sleeve_pile")],
		[PILE_PLAY, side.get("play_pile")],
		[PILE_DISCARD, side.get("discard_pile")],
	]:
		var list: Variant = pile[1]
		if typeof(list) != TYPE_ARRAY:
			continue
		for card in list:
			cards.append(card)
	return cards


# A lucky charm's activation plays "back" (and "front") once and returns to "default" when it ends. An activation is the
# back spiral leaving "default", or "back" starting again from an earlier frame.
func _track_charms(side: Node, entries: Array[Dictionary]) -> void:
	for charm in _charm_list(side):
		if not is_instance_valid(charm):
			continue
		var charm_node := charm as Node2D
		if charm_node == null:
			continue
		var back := charm_node.get_node_or_null(SPIRAL_BACK_NODE) as AnimatedSprite2D
		if back == null:
			continue
		var key := charm_node.get_instance_id()
		var animation := String(back.animation)
		var frame := back.frame
		if _charms.has(key):
			var before: Dictionary = _charms[key]
			var started: bool = before["animation"] == CHARM_IDLE and animation != CHARM_IDLE
			var restarted: bool = animation != CHARM_IDLE and animation == before["animation"] and frame < int(before["frame"])
			if started or restarted:
				entries.append(_charm_entry(charm_node, side))
		_charms[key] = {"animation": animation, "frame": frame}


func _charm_entry(charm: Object, side: Node) -> Dictionary:
	var charm_name: String = _views.charm_view(charm, side)["name"]
	if _is_player(side):
		return _entry("charm", "Your charm %s activated" % charm_name)
	return _entry("charm", "The foe's charm %s activated" % charm_name)


# Every card of a side by instance, with the pile it is in and the name the screen shows for it.
func _collect_cards(side: Node, is_player: bool, out: Dictionary) -> void:
	if not is_instance_valid(side):
		return
	var moon: bool = side.get("moon_shroud_effect_active") == true
	var who := YOU if is_player else FOE
	var piles := [
		[PILE_HAND, side.get("sleeve_pile")],
		[PILE_DRAW, side.get("draw_pile")],
		[PILE_PLAY, side.get("play_pile")],
		[PILE_DISCARD, side.get("discard_pile")],
	]
	for pile in piles:
		var pile_name: String = pile[0]
		var cards: Variant = pile[1]
		if typeof(cards) != TYPE_ARRAY:
			continue
		for card in cards:
			if not is_instance_valid(card):
				continue
			var original: Variant = card.get("original_card_id")
			out[card.get_instance_id()] = {
				"who": who,
				"name": _shown_card_name(card, is_player, pile_name, moon),
				"id": str(card.get("card_id")),
				"original": str(original) if original != null else "",
				"pile": pile_name,
				"is_player": is_player,
				"moon": moon,
				"locked": card.get("card_locked") == true,
				"marked": card.get("yellow_carded") == true,
				"foil": card.get("is_foil") == true,
			}


# Whether the game burns this card when it is discarded, so that no other card caused the burn. Three mechanisms do
# it: the instance flag card_does_burn, which DeckController._burn_discarding_cards acts on (set from the dictionary's
# "burns" when the card is built, and set by CardEffect128 and CardEffect154 on the cards they create); the dictionary's
# "burns" flag in CardList.CARD_DICTIONARY; and a discard effect of the card's own (CardEffect070 burns itself,
# CardEffect182 shreds itself). A card with any of them was burned by the game, so the log names no cause for it.
func _burns_itself(card) -> bool:
	if is_instance_valid(card) and card.get("card_does_burn") == true:
		return true
	var card_id := str(_views._prop(card, "card_id", ""))
	if not card_id.is_empty() and CardList.CARD_DICTIONARY.has(card_id):
		var entry: Dictionary = CardList.CARD_DICTIONARY[card_id]
		if bool(entry.get("burns", false)):
			return true
	var resource: Variant = _views._prop(card, "card_effect_resource", null)
	if not is_instance_valid(resource):
		return false
	var effects: Variant = resource.get("effects_list")
	if typeof(effects) != TYPE_ARRAY:
		return false
	return effects.has(CardParameters.CARD_EFFECT_DISCARD)


# The run's cards by id, with how many of each there are. A card the game created during the encounter is not one of
# them, so a burn of one of those is never reported as a shred: only a card that was in the run deck can have been
# taken out of it.
func _run_deck_ids(macro: Node) -> Dictionary:
	var ids: Dictionary = {}
	if not is_instance_valid(macro):
		return ids
	var deck: Variant = macro.get("player_deck")
	if typeof(deck) != TYPE_ARRAY:
		return ids
	for card_id in deck:
		var key := str(card_id)
		ids[key] = int(ids.get(key, 0)) + 1
	return ids


# The ids of a side's own deck, with how many of each there are. The foe's deck is the one it was dealt, which is
# not the run's deck: the foe's cards are never in the run's deck, and the two must not be counted together.
func _side_deck_ids(side: Node) -> Dictionary:
	var ids: Dictionary = {}
	if not is_instance_valid(side):
		return ids
	var storage: Variant = side.get("deck_storage")
	if typeof(storage) != TYPE_ARRAY:
		return ids
	for card in storage:
		if not is_instance_valid(card):
			continue
		var key := str(card.get("card_id"))
		ids[key] = int(ids.get(key, 0)) + 1
	return ids


# The cards in a side's burn pile, with whether they were shredded. The game appends a card to burn_pile when it
# burns it (DeckController.gd:703) and, for a shred only, also erases it from deck_storage (DeckController.gd:700-701).
# A card still in deck_storage is gone for the encounter only; one that is not was shredded and is gone from the run
# deck for good.
#
# The test is the card's own membership of the side's deck_storage: the game adds a card to deck_storage only when it
# builds the deck (or when the Baseball Card puts its new cards there) and removes one only when it is shredded, so a
# card that was in the deck and is not any more was shredded. An earlier version counted the deck's cards by id
# instead, which cannot tell a card the game created during the encounter from a deck card of the same id
# (CardEffect125 creates an Ace of Hearts, and the Hearts deck holds one), and so reported a created card as shredded.
func _collect_burns(side: Node, run_deck: Dictionary) -> void:
	if not is_instance_valid(side):
		return
	var burned: Variant = side.get("burn_pile")
	if typeof(burned) != TYPE_ARRAY:
		return
	var storage: Variant = side.get("deck_storage")
	var in_deck: Array = storage if typeof(storage) == TYPE_ARRAY else []
	var known: Dictionary = _side_deck_cards(side)
	for card in burned:
		if not is_instance_valid(card):
			continue
		# A card that was in the side's deck during this encounter and is not in it now was shredded. A card the game
		# created during the encounter was never in the deck, so it was only burned.
		var shredded: bool = known.has(card.get_instance_id()) and not in_deck.has(card)
		# The card's node is kept so the log can tell whether the game burned it on discard, which needs the card's
		# own effect resource. The node is freed after the burn animation, so it may be gone by the time it is read.
		# The deck's size is kept so a shred can say how many cards the deck has left.
		_burns[card.get_instance_id()] = {"shredded": shredded, "card": card, "deck_left": in_deck.size()}
		if shredded:
			# The card has left that deck, so a card of the same id that is burned later is a created one.
			var card_id := str(card.get("card_id"))
			run_deck[card_id] = maxi(0, int(run_deck.get(card_id, 0)) - 1)


# The card nodes a side's deck_storage has held during this encounter, by instance id. The set grows rather than being
# taken once, because a card can join the deck during the encounter: the Baseball Card shreds itself and puts a Card
# Sleeve and an Old Baseball Card into deck_storage (CardEffect182.gd:53, 66), and those really do join the run deck
# (MacroController.gd:954 rewrites the run deck from deck_storage). The set is kept because a shredded card is no
# longer in deck_storage, and the bridge has to tell a shred from a plain burn. A card the game created is never in
# deck_storage, so it never enters the set.
func _side_deck_cards(side: Node) -> Dictionary:
	if not is_instance_valid(side):
		return {}
	var key := side.get_instance_id()
	if not _deck_cards.has(key):
		_deck_cards[key] = {}
	var cards: Dictionary = _deck_cards[key]
	var storage: Variant = side.get("deck_storage")
	if typeof(storage) == TYPE_ARRAY:
		for card in storage:
			if is_instance_valid(card):
				cards[card.get_instance_id()] = true
	return cards


# A card's name as the screen shows it in its pile, or "" when the screen hides it there. The observation hides shrouded
# and face-down cards, the foe's hand, and the draw pile under moon shroud. Draw-pile cards are off the tree, so only the
# card's id is read.
func _shown_card_name(card: Object, is_player: bool, pile_name: String, moon: bool) -> String:
	var masked: bool = card.get("card_shrouded") == true or card.get("card_facedown") == true
	var hidden := masked or (not is_player and pile_name == PILE_HAND) or (moon and pile_name == PILE_DRAW)
	if hidden:
		return ""
	return _card_name(card.get("card_id"))


# The name of a card that moved: what is visible after the move, or else what was visible before it. The card is
# "a hidden card" only when it is hidden at both ends.
func _moved_name(before: String, after: String) -> String:
	return after if after != "" else _visible_name(before)


# Settles the card moves whose text is still open. A move reads its card's view once the card has stopped at its
# destination and shows its face there, or after MOVE_MAX_FRAMES frames. Forced, it reads the view the card has now.
func _settle_moves(force: bool) -> void:
	var waiting: Array[Dictionary] = []
	for move in _moves:
		move["frames"] = int(move["frames"]) + 1
		if force or int(move["frames"]) >= MOVE_MAX_FRAMES or _move_settled(move):
			_resolve_move(move)
		else:
			waiting.append(move)
	_moves = waiting


# The move's card, resolved from its instance id each time: the card may have been freed since the move began.
func _move_card(move: Dictionary) -> Node2D:
	var card: Object = instance_from_id(int(move["card_id"]))
	if not is_instance_valid(card):
		return null
	return card as Node2D


func _move_settled(move: Dictionary) -> bool:
	var node := _move_card(move)
	if node == null or not node.is_inside_tree():
		return false
	var still: bool = node.global_position == move["position"]
	move["position"] = node.global_position
	var shown := _shown_card_name(node, move["is_player"], move["to"], move["moon"]) != ""
	return still and shown and int(move["frames"]) >= MOVE_MIN_FRAMES


# The move's text: the card's view at its destination, or the view it had in its source pile when the destination hides it.
# A card that changed sides reads as a switch, with the side of each end: "your" for the player's, "the foe's" for the foe's.
func _resolve_move(move: Dictionary) -> void:
	var node := _move_card(move)
	var now := ""
	if node != null:
		now = _shown_card_name(node, move["is_player"], move["to"], move["moon"])
	var moved := _moved_name(move["from_name"], now)
	if bool(move["from_is_player"]) != bool(move["is_player"]):
		var from_side: String = "your" if bool(move["from_is_player"]) else "the foe's"
		var to_side: String = "your" if bool(move["is_player"]) else "the foe's"
		# The name starts the sentence, so its first letter is upper-cased ("A hidden card").
		var sentence := moved.substr(0, 1).to_upper() + moved.substr(1)
		move["entry"]["text"] = "%s switched sides: %s %s -> %s %s" % [sentence, from_side, move["from"], to_side, move["to"]]
		return
	move["entry"]["text"] = "%s: %s %s -> %s" % [move["who"], moved, move["from"], move["to"]]


func _visible_name(shown_name: String) -> String:
	return shown_name if shown_name != "" else HIDDEN_CARD


# The burn record of a card instance, or an empty dictionary when the card was not burned.
func _burn_of(id: int) -> Dictionary:
	return _burns.get(id, {})


# What the log says about a card that was burned. A burn takes the card out of the encounter; a shred takes it out
# of the run deck for good, which is the difference the agent has to know. The cause is named when it can be
# established: the game records no cause of its own, so the bridge credits a card the other side played in this act,
# no later than the burn, when the burned card was in that side's play pile, and only when that card's effect is in
# OPPOSING_BURNER_IDS. A burn first seen in the discard phase names no cause, since nothing there burns a card because
# the other side played one (see _burn_cause).
# The prefix is the side the line is about. With a cause, it is the side that played the cause (the other side from
# the burned card), and the burned card is named with its owner: "your" or "the foe's". With no cause, it is the
# side whose card was burned, and the card is named plainly.
func _burn_text(gone: Dictionary, burn: Dictionary, burn_frame: int, in_discard: bool) -> String:
	var who: String = gone["who"]
	var name := _visible_name(gone["name"])
	var shredded: bool = bool(burn.get("shredded", false))
	var verb := "shredded" if shredded else "burned"
	var cause := _burn_cause(gone, burn, burn_frame, in_discard)
	var text: String
	if cause == "":
		text = "%s: %s was %s" % [who, name, verb]
	else:
		# The cause is a card of the other side, so the prefix is that side, and the burned card carries its owner.
		var burner: String = FOE if bool(gone.get("is_player", false)) else YOU
		var card_whose := "your" if bool(gone.get("is_player", false)) else "the foe's"
		var card_name: String = gone["name"]
		var burned_label := "%s %s" % [card_whose, card_name if card_name != "" else "hidden card"]
		text = "%s: %s %s %s" % [burner, cause, verb, burned_label]
	if shredded:
		# The count is given because the deck is now one card shorter, and the run deck is only diffed outside an
		# encounter (the game rewrites macro.player_deck at the encounter's end, so the diff cannot see this). The
		# foe's deck is its own, so the count and the wording belong to the side the card was in.
		var left := int(burn.get("deck_left", -1))
		var whose := "your deck" if bool(gone.get("is_player", false)) else "the foe's deck"
		if left >= 0:
			text += " (gone from %s for good, %d cards left)" % [whose, left]
		else:
			text += " (gone from %s for good)" % whose
	else:
		text += " (gone for this encounter)"
	return text


# The card that caused the burn, or "" when the cause is not known. The game keeps no cause of its own, so the only
# sound inference is temporal: a card played in this act by the other side, and only when the burned card was in that
# side's play pile, which is what a card that burns another's played card targets. The cause must have been played no
# later than the burn (plus BURN_CAUSE_GRACE_FRAMES, for the game's play effect running ahead of the card's move), so
# the newest such card is the one taken, and a card played after the burn is never blamed for it. Only a card whose
# effect is in OPPOSING_BURNER_IDS can burn a played card, so only the newest of those is taken. A burn first seen in
# the discard phase has no cause: nothing there burns a card because the other side played one. Its burns are the
# card's own discard burns and the start-of-round self-burns of cards 129 and 280 (CardEffect129.gd:24,
# CardEffect280.gd:35). A wrong cause is worse than none, and so is a cause the agent cannot see: a card played face
# down is named as "a hidden card", which says nothing, so the cause is left out in that case.
func _burn_cause(gone: Dictionary, burn: Dictionary, burn_frame: int, in_discard: bool) -> String:
	if str(gone.get("pile", "")) != PILE_PLAY:
		return ""
	# Nothing in the discard phase burns a card because the other side played one, so such a burn has no cause.
	if in_discard:
		return ""
	# A card the game burns on discard was burned by the game, not by another card.
	if _burns_itself(burn.get("card", null)):
		return ""
	# The cause is a card the other side played in this act, no later than the burn.
	var other := FOE if bool(gone.get("is_player", false)) else YOU
	if not _played.has(other):
		return ""
	var latest := burn_frame + BURN_CAUSE_GRACE_FRAMES
	var played_cards: Array = _played[other]
	var node: Object = null
	var is_player := false
	for i in range(played_cards.size() - 1, -1, -1):
		var played: Dictionary = played_cards[i]
		if int(played["frame"]) > latest:
			continue
		var candidate: Object = instance_from_id(int(played["id"]))
		if not is_instance_valid(candidate):
			continue
		# A card whose effect cannot burn a played card is not a cause, so it is passed over for an older one that can.
		if not OPPOSING_BURNER_IDS.has(_effect_card_id(candidate)):
			continue
		node = candidate
		is_player = bool(played["is_player"])
		break
	if not is_instance_valid(node):
		return ""
	# The card's name is read now, not when it was played: a card drawn from the draw pile is still face down at
	# that moment, and only later shows its face.
	var name := _shown_card_name(node, is_player, PILE_PLAY, false)
	if name == "":
		return ""
	return name


# The id of the card whose effect this card runs. A Glitched Card (166) runs the effect of the card it copied.
func _effect_card_id(card: Object) -> String:
	var card_id: String = str(card.get("card_id"))
	if card_id != GLITCHED_CARD_ID:
		return card_id
	var resource: Variant = card.get("card_effect_resource")
	if not is_instance_valid(resource):
		return card_id
	return str(resource.get("copied_card_effect_id"))


func _compare_cards(previous: Dictionary, current: Dictionary, entries: Array[Dictionary]) -> void:
	for id in current:
		var now: Dictionary = current[id]
		# A card that changed sides is noted whether or not its pile changed, so it is checked before the pile branch.
		if previous.has(id):
			_note_taken(int(id), previous[id], now)
			_note_chosen_move(int(id), previous[id], now)
			_note_transform(int(id), previous[id], now)
		if not previous.has(id):
			entries.append(_entry("card", "%s: %s appears in %s" % [now["who"], _visible_name(now["name"]), now["pile"]]))
			_note_card_entry(int(id), now, "created", true)
		elif previous[id]["pile"] != now["pile"] or bool(previous[id]["is_player"]) != bool(now["is_player"]):
			# A move to another pile, or to the other side in the same pile (a switch). It is named once the card has settled,
			# so a card turned up on arrival reads by the face it shows then.
			var entry := _entry("card", "")
			entries.append(entry)
			_moves.append({
				"entry": entry, "card_id": int(id), "is_player": now["is_player"], "moon": now["moon"],
				"who": now["who"], "from": previous[id]["pile"], "to": now["pile"],
				"from_name": previous[id]["name"], "from_is_player": previous[id]["is_player"], "frames": 0, "position": Vector2.ZERO,
			})
			# Only a change of pile is a card entry and a play. A same-pile switch adds nothing to the card stats or to _played.
			var pile_changed: bool = previous[id]["pile"] != now["pile"]
			if pile_changed:
				_note_card_entry(int(id), now, str(previous[id]["pile"]), false)
			# A card played into a play pile is the only sound guess at the cause of a burn in the same act. It is
			# kept per side: a card of one side is burned by a card the other side played. The card's name is not
			# known yet (a card drawn from the draw pile is still face down), so the instance is kept and the name
			# is read when the burn is reported, by which time the card has turned face up.
			if pile_changed and now["pile"] == PILE_PLAY:
				if not _played.has(now["who"]):
					_played[now["who"]] = []
				var played_cards: Array = _played[now["who"]]
				played_cards.append({"id": int(id), "is_player": now["is_player"], "frame": _frame})
		if previous.has(id) and bool(previous[id]["locked"]) != bool(now["locked"]):
			entries.append(_entry("card", "%s: %s %s" % [now["who"], _visible_name(now["name"]), "locked" if now["locked"] else "unlocked"]))
			# A lock is a benefit of its cause, and an unlock is one only for a foe card (the player's own unlocks never count).
			# The card is the exclude, so a card never credits its own lock or unlock.
			_pend_if(bool(now["locked"]), "lock", int(id))
			_pend_if(not bool(now["locked"]) and not bool(now["is_player"]), "unlock", int(id))
	for id in previous:
		if not current.has(id):
			var gone: Dictionary = previous[id]
			# A card that left a pile for the burn pile is reported as a burn or a shred, not as a plain move.
			var burn := _burn_of(int(id))
			if burn.is_empty():
				entries.append(_entry("card", "%s: %s leaves %s" % [gone["who"], _visible_name(gone["name"]), gone["pile"]]))
			else:
				# The text waits for the end of the act: the card that caused the burn is played in the same act, but
				# the game fires the effect a frame or two before the card's move shows up in the play pile, so the
				# cause is not known yet when the burn is first seen.
				var entry := _entry("card", "")
				entries.append(entry)
				_pending_burns.append({"entry": entry, "gone": gone, "burn": burn, "frame": _frame, "in_discard": _game_state == DISCARD_STATE})
				# A burn of a player's card is the cause an unbust that follows it is credited to (_credit_unbust_to_burn).
				# Only a burn the other side did not cause: a player card burned by the foe is no benefit of the player.
				if bool(gone["is_player"]) and (not _burns_itself(burn["card"]) or bool(burn.get("shredded", false))) and _burn_cause(gone, burn, _frame, _game_state == DISCARD_STATE) == "":
					var exploiter: int = _exploiter_of(burn["card"]) if is_instance_valid(burn["card"]) else 0
					_last_player_burn = {"instance": int(id), "card_id": str(gone["id"]), "exploiter": exploiter, "frame": _frame}
				# The game's own burns of a foe's card (on discard, or a self-burn) have no cause, so only the others are credited.
				_pend_if(not bool(gone["is_player"]) and not _burns_itself(burn["card"]), "burn_foe_card")
				# A shred of a player's card is a benefit of the card whose effect shredded it (SHRED_BENEFIT_IDS).
				# A card that burns itself on discard can still be shredded by another card. A self-shred is its own cause, which
				# exclude already skips, so the shred is pended whatever _burns_itself says.
				_pend_if(bool(gone["is_player"]) and bool(burn.get("shredded", false)), "shred", int(id))


# Error bubbles are found by polling: a Card's own label, and the labels Utilities.show_custom_error adds to a parent (in
# the error_label group). A bubble is one entry each time it appears; it stays on screen for its own time.
func _track_bubbles(macro: Node, controller: Node, encounter: bool, entries: Array[Dictionary]) -> void:
	if not macro.is_inside_tree():
		return
	var shown: Dictionary = {}
	# The card bubbles are card tracking, so they are looked for only in an encounter. The group's labels are not.
	if encounter:
		_collect_card_bubbles(macro, shown)
		# A Red Card that was blocked says only "No valid target!", which does not say whether a card was marked at
		# all. The marked cards are named, with the pile each is in, so the agent can tell the two apart and can see
		# that a mark was lost because the card left the play pile.
		var marked := _marked_cards(controller)
		if marked != "":
			for id in shown.keys():
				if str(shown[id]).begins_with("Red Card blocked:"):
					shown[id] = "%s; the marked card was %s" % [str(shown[id]), marked]
	for label in macro.get_tree().get_nodes_in_group(ERROR_GROUP):
		if label is Label and label.is_visible_in_tree():
			shown[label.get_instance_id()] = "Blocked: %s" % str(label.text).strip_edges()
	for id in shown:
		if _bubbles.get(id, "") != shown[id]:
			entries.append(_entry("effect_blocked", shown[id]))
	_bubbles = shown


func _collect_card_bubbles(node: Node, shown: Dictionary) -> void:
	if node is Card:
		var label: Variant = node.get("error_label")
		if is_instance_valid(label) and label.is_visible_in_tree():
			shown[label.get_instance_id()] = "%s blocked: %s" % [_card_name(node.get("card_id")), str(label.text).strip_edges()]
	for child in node.get_children():
		_collect_card_bubbles(child, shown)


# The cards the Yellow Card has marked on the other side and the pile each is in, or "" when there are none. A Red
# Card that was blocked has no target, and the agent can only see that because the marked card carries the "marked"
# flag; this says which card it was, so a blocked Red Card is not the same as a Red Card played with nothing marked.
#
# The game only burns a marked card that is still in the foe's play pile (CardEffect190.gd:16-30 scans the foe's play
# pile), and the Yellow Card marks a card that is in the foe's play pile when it is played. A marked card that has
# since left the play pile is a mark the Red Card cannot use, and the game gives no feedback that the mark was lost,
# so the harness says which card was marked and where it went. The mark is on the card itself, so it is read from the
# card wherever it now is.
func _marked_cards(controller: Node) -> String:
	var opponent := _views.valid_object(controller, "opponent") as Node
	if opponent == null:
		return ""
	var piles: Array = [
		[PILE_PLAY, opponent.get("play_pile")],
		[PILE_DISCARD, opponent.get("discard_pile")],
		[PILE_DRAW, opponent.get("draw_pile")],
		[PILE_HAND, opponent.get("sleeve_pile")],
	]
	var parts: Array[String] = []
	for pile in piles:
		var pile_name: String = pile[0]
		var cards: Variant = pile[1]
		if typeof(cards) != TYPE_ARRAY:
			continue
		for card in cards:
			if not is_instance_valid(card) or not bool(card.get("yellow_carded")):
				continue
			parts.append("%s (in the foe's %s)" % [_card_name(card.get("card_id")), pile_name])
	if parts.is_empty():
		return ""
	return ", ".join(parts)


# The encounter's GameController, resolved from its instance id each time it is needed. Null when it has been freed.
func _live_controller() -> Node:
	var controller: Object = instance_from_id(_controller_id)
	if not is_instance_valid(controller):
		return null
	return controller as Node


func _connect_controller(controller: Node) -> void:
	if not is_instance_valid(controller):
		_controller_id = 0
		return
	if controller.get_instance_id() == _controller_id:
		return
	_controller_id = controller.get_instance_id()
	_connect(controller.get_node_or_null(INPUT_STAND_NODE), "has_stood", "_on_has_stood")
	_connect(controller.get_node_or_null(SCORE_UPDATE_NODE), "player_bust_limit_exceeded", "_on_player_busted")
	_connect(controller.get_node_or_null(SCORE_UPDATE_NODE), "opponent_bust_limit_exceeded", "_on_opponent_busted")
	_connect(controller.get_node_or_null(AFTER_ROUND_NODE), "damage_determined", "_on_damage_determined")


func _connect(source: Node, signal_name: String, method: String) -> void:
	if source == null or not source.has_signal(signal_name):
		return
	var callable := Callable(self, method)
	if not source.is_connected(signal_name, callable):
		source.connect(signal_name, callable)


# The bridge logs the player's own stand before its action performs, so the entry comes before the diffs the stand
# causes. The game's has_stood signal for the player is skipped while the action performs.
func begin_player_stand(controller: Variant) -> Dictionary:
	_player_stand_open = true
	return _entry("stand", _stand_text(true, _result_stood(controller, OPPONENT_RESULT)))


func end_player_stand() -> void:
	_player_stand_open = false


# The bridge performed an action that enacts a card's or a charm's effect: an Exploit (a click on a card already in
# play) or a lucky charm click. The game does not say which effect ran, and the bridge cannot watch the play and
# click completion signals, because the game reads their connection count (CardEffect239.gd:54, CardEffect301.gd:43,
# 48, CardEffect304.gd:26). The bridge knows it did the click, so it records the cause itself.
func note_own_click(card_or_charm: Object, is_player: bool) -> void:
	_swept_cause = 0
	_set_cause(card_or_charm, is_player, "clicked_effect")


func _on_has_stood(current_player: Object, other_player: Object) -> void:
	if not is_instance_valid(current_player) or not is_instance_valid(other_player):
		return
	var is_player := _is_player(current_player)
	# Recorded for every stand, forced ones included, before the early returns: the stand's card effects run just before this signal
	# in the same frame, and _changes_itself reads the record in the next sample.
	_stood_since_sample[is_player] = true
	if is_player and _player_stand_open:
		return
	# The foe's normal stand was logged when its state was seen (_log_foe_stand). A forced foe stand is not, because its
	# state is never InputStand, so it logs here as before.
	if not is_player and _foe_stand_open:
		_foe_stand_open = false
		return
	if not is_player:
		_credit_forced_foe_stand(current_player, other_player)
	var other_key: String = PLAYER_RESULT if _is_player(other_player) else OPPONENT_RESULT
	var other_stood: bool = _result_stood(_live_controller(), other_key)
	var text: String = _chariot_stand_text(is_player, other_stood) if _forced_by_chariot(current_player) else _stand_text(is_player, other_stood)
	_signalled.append(_entry("stand", text))


func _stand_text(is_player: bool, other_stood: bool) -> String:
	var head := "You stood" if is_player else "Foe stood"
	var other := "the foe" if is_player else "you"
	return "%s; %s had %s stood" % [head, other, "already" if other_stood else "not"]


# The Chariot forces a side to stand (CardEffect129.gd:30, DeckController.gd:2907), so the log names it as the cause.
func _chariot_stand_text(is_player: bool, other_stood: bool) -> String:
	var chariot: String = _card_name(CHARIOT_CARD_ID)
	var head: String = "%s forced you to stand" % chariot if is_player else "%s forced the foe to stand" % chariot
	var other: String = "the foe" if is_player else "you"
	return "%s; %s had %s stood" % [head, other, "already" if other_stood else "not"]


# A forced stand (DeckController.gd:2907) has no cause in the game's signals. The Chariot connects the forced side's
# all_stand_effects_completed to its own effect resource before forcing (CardEffect129.gd:30), so that connection marks
# it. Only the stood side is read: a nested force by another card can leave the other side holding one. The method name
# is not used, because card 258 forces through the same method.
func _forced_by_chariot(side: Object) -> bool:
	if not side.has_signal(ALL_STAND_EFFECTS_DONE):
		return false
	for connection in side.get_signal_connection_list(ALL_STAND_EFFECTS_DONE):
		var callable: Callable = connection["callable"]
		var target: Object = callable.get_object()
		if not is_instance_valid(target):
			continue
		var target_script: Variant = target.get_script()
		if target_script is Script and (target_script as Script).resource_path == CHARIOT_EFFECT_SCRIPT:
			return true
	return false


# A forced foe stand is a benefit of the player's card that forced it, one per forced stand. The forcing card connects its effect
# resource to the foe's all_stand_effects_completed before it forces (CardEffect129.gd:30, CardEffect258.gd), so that connection
# names the card. Only the player's cards are searched: a foe card that forces the foe credits nothing.
func _credit_forced_foe_stand(foe: Object, player: Object) -> void:
	if not _is_player(player) or not foe.has_signal(ALL_STAND_EFFECTS_DONE):
		return
	for connection in foe.get_signal_connection_list(ALL_STAND_EFFECTS_DONE):
		var callable: Callable = connection["callable"]
		var target: Object = callable.get_object()
		if not is_instance_valid(target) or not (target is Resource):
			continue
		var card: Object = _player_card_with_effect(player, target)
		if card != null:
			_card_stats.append(_benefit_of(card, "foe_stand"))
			return


# The player's card whose effect resource is the given one, or null. The Chariot is in the burn pile by the time it forces the
# stand, so every pile of the player's is read. A card that is no longer valid is skipped.
func _player_card_with_effect(player: Object, resource: Object) -> Object:
	for pile_name in ["sleeve_pile", "draw_pile", "play_pile", "discard_pile", "burn_pile"]:
		var cards: Variant = player.get(pile_name)
		if typeof(cards) != TYPE_ARRAY:
			continue
		for card in cards:
			if is_instance_valid(card) and Utilities.get_effective_card_effect_resource(card) == resource:
				return card
	return null


func _result_stood(controller: Variant, key: String) -> bool:
	if not is_instance_valid(controller):
		return false
	return str(controller.get(key)) == STAYED_RESULT


func _on_player_busted() -> void:
	_bust_signalled(PLAYER_NODE, "you", _entry("bust", "You busted", {"side": "you"}))


func _on_opponent_busted() -> void:
	_bust_signalled(OPPONENT_NODE, "foe", _entry("bust", "Foe busted", {"side": "foe"}))


# A moon-shrouded side's bust is hidden from the player: the game shows neither its score nor its bust while the shroud is on,
# and it reveals the busts at the round's end (AfterRoundPhase, which the round entry reports). So the bust is no log entry
# while the shroud is on; it is kept as a hidden bust for the round statistics only.
func _bust_signalled(side_name: String, side: String, entry: Dictionary) -> void:
	var controller := _live_controller()
	var side_node: Node = controller.get_node_or_null(side_name) if controller != null else null
	if is_instance_valid(side_node) and side_node.get("moon_shroud_effect_active") == true and str(controller.get("current_state")) != AFTER_ROUND_NODE:
		_hidden_busts.append(side)
		return
	_signalled.append(entry)


func _on_damage_determined(round_result: Dictionary) -> void:
	_signalled.append(_entry("round", _round_text(round_result), _round_data(round_result)))
	_card_round_events(round_result)


# A choice was made on either side: the player's pick, relayed from the ChoiceController, or the foe AI's pick (DeckController.choice_made).
# The choice handler applies the change and completes the effect in one call stack, so _is_chosen_target reads this record for it.
# It only records: no game call is made here.
func _on_choice_made(origin, choice_array, choice_index) -> void:
	_chosen = {}
	if not is_instance_valid(origin) or typeof(choice_array) != TYPE_ARRAY or typeof(choice_index) != TYPE_INT:
		return
	var choices: Array = choice_array
	if choice_index < 0 or choice_index >= choices.size():
		return
	var picked: Variant = choices[choice_index]
	if not is_instance_valid(picked) or not (picked is Card):
		return
	var origin_id: int = int(origin.get_instance_id())
	var origin_cause: Dictionary = {}
	if not _cause.is_empty() and int(_cause["id"]) == origin_id:
		origin_cause = _cause
	var activation: int = int(origin_cause.get("activation", 0))
	if activation == 0:
		_activation += 1
		activation = _activation
	_chosen = {
		"origin": origin_id,
		"target": int(picked.get_instance_id()),
		"frame": _frame,
		"is_player": _origin_is_player(origin),
		"is_card": _is_card_node(origin),
		"effect_type": str(origin_cause.get("effect_type", "play_effect")),
		"activation": activation,
	}


# Whether a node is the player's: it is a card or lucky charm of the player's side, found through the side's DeckController.
func _origin_is_player(origin: Object) -> bool:
	if not (origin is Node):
		return false
	var node: Node = origin as Node
	while node != null:
		var node_name := str(node.name)
		if node_name == PLAYER_NODE:
			return true
		if node_name == OPPONENT_NODE:
			return false
		node = node.get_parent()
	return false


func _round_text(round_result: Dictionary) -> String:
	var winner: Variant = round_result.get("winner", null)
	if not is_instance_valid(winner):
		var controller := _live_controller()
		var you_node: Node = controller.get_node_or_null(PLAYER_NODE) if controller != null else null
		var foe_node: Node = controller.get_node_or_null(OPPONENT_NODE) if controller != null else null
		return "Round tied, final scores: you %s, foe %s: no damage" % [_final_score_text(you_node), _final_score_text(foe_node)]
	var you_won := _is_player(winner)
	var head := "You won the round" if you_won else "The foe won the round"
	var target := "the foe" if you_won else "you"
	var damage := int(round_result.get("damage", 0))
	var parts := PackedStringArray()
	if bool(round_result.get("winner_blackjacked", false)):
		parts.append("blackjack")
	for part in ROUND_PARTS:
		var amount := int(round_result.get(part[0], 0))
		if amount != 0:
			parts.append("%s %d" % [part[1], amount])
	var multiplier := int(round_result.get("multiplier_value", 1))
	if multiplier != 1:
		parts.append("x%d" % multiplier)
	# The scores the game compared. The foe's is not whatever it had when you stood: it may have drawn since.
	var loser: Variant = round_result.get("loser", null)
	var you_side: Variant = winner if you_won else loser
	var foe_side: Variant = loser if you_won else winner
	var text := "%s, final scores: you %s, foe %s: %d damage to %s" % [head, _final_score_text(you_side), _final_score_text(foe_side), damage, target]
	if not parts.is_empty():
		text += " (%s)" % ", ".join(parts)
	return text


# The round's numbers as data, the ones _round_text names. A tie has no winner, and its sides are the controller's.
func _round_data(round_result: Dictionary) -> Dictionary:
	var winner: Variant = round_result.get("winner", null)
	var winner_name: Variant = null
	var you_side: Variant = null
	var foe_side: Variant = null
	if is_instance_valid(winner):
		var you_won := _is_player(winner)
		winner_name = "you" if you_won else "foe"
		var loser: Variant = round_result.get("loser", null)
		you_side = winner if you_won else loser
		foe_side = loser if you_won else winner
	else:
		var controller := _live_controller()
		if controller != null:
			you_side = controller.get_node_or_null(PLAYER_NODE)
			foe_side = controller.get_node_or_null(OPPONENT_NODE)
	var data: Dictionary = {
		"winner": winner_name,
		"damage": int(round_result.get("damage", 0)),
		"blackjack": bool(round_result.get("winner_blackjacked", false)),
	}
	for part in ROUND_PARTS:
		data[part[1]] = int(round_result.get(part[0], 0))
	data["multiplier"] = int(round_result.get("multiplier_value", 1))
	data["youScore"] = _final_score(you_side)
	data["foeScore"] = _final_score(foe_side)
	data["youBusted"] = _side_busted(you_side)
	data["foeBusted"] = _side_busted(foe_side)
	return data


# The score the round was decided on: a busted side counts as 0 (AfterRoundPhase.get_effective_score). Null when the
# side is not there.
func _final_score(side: Variant) -> Variant:
	if not is_instance_valid(side):
		return null
	if _side_busted(side):
		return 0
	return int(side.get("score"))


func _final_score_text(side: Variant) -> String:
	if not is_instance_valid(side):
		return "?"
	if _side_busted(side):
		return "0 (busted)"
	return str(int(side.get("score")))


func _side_busted(side: Variant) -> bool:
	if not is_instance_valid(side):
		return false
	var score_card: Node = side.get_node_or_null(SCORE_CARD_NODE)
	return score_card != null and int(side.get("score")) > int(score_card.get("max_score"))


func _is_player(side: Object) -> bool:
	return str(side.get("name")) == PLAYER_NODE


func _card_name(card_id: Variant) -> String:
	return str(_views.card_view_from_id(str(card_id), false, null)["name"])


func _entry(event: String, text: String, data: Dictionary = {}) -> Dictionary:
	var entry := {"kind": "game", "event": event, "text": text}
	if not data.is_empty():
		entry["data"] = data
	return entry
