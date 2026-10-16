extends RefCounted

# The game log entries of an act (docs/architecture.md section 5.5, item E). Every process frame the bridge compares
# what the screen shows with the frame before, and each change becomes one entry, in the order it happened. The game's
# signals and the error bubbles add entries of their own. Only what a human can see is named: a hidden card is
# "a hidden card".

const INPUT_STAND_NODE := "InputStand"
const SCORE_UPDATE_NODE := "ScoreUpdate"
const AFTER_ROUND_NODE := "AfterRoundPhase"
const SCORE_CARD_NODE := "ScoreCard"
const PLAYER_NODE := "Player"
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

var _views: Variant
var _observer: Variant
# Entries the game's signals produced since the last track call. The signals fire outside the bridge's frame.
var _signalled: Array[Dictionary] = []
var _controller: Node = null
var _controller_id := 0
# The previous frame's values. An empty dictionary means there is no baseline yet, so the first frame adds no entries.
var _run_values: Dictionary = {}
var _deck: Array = []
var _deck_known := false
var _side_values: Dictionary = {}
var _cards: Dictionary = {}
var _encounter_known := false
var _bubbles: Dictionary = {}
# The open value entries of the current act, by key. A value that changes again within the act updates its entry.
var _open: Dictionary = {}
# True while the bridge performs the player's own stand action; the game's signal for that stand is then skipped.
var _player_stand_open := false


func setup(views: Variant, observer: Variant) -> void:
	_views = views
	_observer = observer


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
		return entries
	_connect_controller(controller)
	var encounter := _in_encounter(controller)
	_track_run(scene, controller, encounter, entries)
	_track_deck(macro, encounter, entries)
	if encounter:
		_track_encounter(controller, entries)
	else:
		_forget_encounter()
	_track_bubbles(macro, entries)
	return entries


# Ends an act's log: the value entries that ended where they started are dropped, the rest lose their internal fields,
# and the open values are forgotten, so the next act starts its own entries.
func finish_act(act_log: Array[Dictionary]) -> Array[Dictionary]:
	var entries: Array[Dictionary] = []
	for entry in act_log:
		if bool(entry.get("_unchanged", false)):
			continue
		entries.append(_public_entry(entry))
	_open.clear()
	return entries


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
	_side_values = {}
	_cards = {}
	_encounter_known = false


func _in_encounter(controller: Node) -> bool:
	return _views.valid_object(controller, "player") != null and _views.valid_object(controller, "opponent") != null


# The run's HP, max HP and chips. Inside an encounter they are the player side's values, so the run's own numbers are only
# refreshed there; the changes are logged per side instead.
func _track_run(scene: Node, controller: Node, encounter: bool, entries: Array[Dictionary]) -> void:
	var vitals: Dictionary = _observer.run_vitals(scene, controller)
	var values := {"hp": int(vitals["hp"]), "maxhp": int(vitals["maxHp"]), "chips": int(vitals["chips"])}
	if not _run_values.is_empty() and not encounter:
		_compare_value(entries, "run|hp", "hp", YOUR + " HP", int(_run_values["hp"]), values["hp"], true)
		_compare_value(entries, "run|maxhp", "hp", YOUR + " max HP", int(_run_values["maxhp"]), values["maxhp"], true)
		_compare_value(entries, "run|chips", "chips", YOUR + " chips", int(_run_values["chips"]), values["chips"], true)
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


func _track_encounter(controller: Node, entries: Array[Dictionary]) -> void:
	var player: Node = _views.valid_object(controller, "player") as Node
	var opponent: Node = _views.valid_object(controller, "opponent") as Node
	var values := {
		"you": _side_snapshot(player),
		"foe": _side_snapshot(opponent),
	}
	var cards: Dictionary = {}
	_collect_cards(player, true, cards)
	_collect_cards(opponent, false, cards)
	if _encounter_known:
		_compare_side(entries, "you", YOU, _side_values["you"], values["you"])
		_compare_side(entries, "foe", FOE, _side_values["foe"], values["foe"])
		_compare_cards(_cards, cards, entries)
	_side_values = values
	_cards = cards
	_encounter_known = true


func _side_snapshot(side: Node) -> Dictionary:
	var score_card: Node = side.get_node_or_null(SCORE_CARD_NODE)
	var snapshot := {
		"hp": int(side.get("hitpoints")),
		"maxhp": int(side.get("max_hitpoints")),
		"shield": int(side.get("shieldpoints")),
		"chips": int(side.get("chips")),
		"advantage": int(side.get("advantage")),
		"maxscore": int(score_card.get("max_score")) if score_card != null else 0,
	}
	# The score is hidden while the side is moon-shrouded, so it is compared only when it is shown in both frames.
	if side.get("moon_shroud_effect_active") != true:
		snapshot["score"] = int(side.get("score"))
	return snapshot


func _compare_side(entries: Array[Dictionary], key: String, who: String, previous: Dictionary, current: Dictionary) -> void:
	var word := YOUR if who == YOU else FOE
	_compare_value(entries, key + "|hp", "hp", word + " HP", int(previous["hp"]), int(current["hp"]), true)
	_compare_value(entries, key + "|maxhp", "hp", word + " max HP", int(previous["maxhp"]), int(current["maxhp"]), true)
	_compare_value(entries, key + "|shield", "shield", word + " shield", int(previous["shield"]), int(current["shield"]), true)
	_compare_value(entries, key + "|chips", "chips", word + " chips", int(previous["chips"]), int(current["chips"]), true)
	_compare_value(entries, key + "|advantage", "advantage", word + " advantage", int(previous["advantage"]), int(current["advantage"]), true)
	if previous.has("score") and current.has("score"):
		_compare_value(entries, key + "|score", "score", word + " score", int(previous["score"]), int(current["score"]), false)
	_compare_value(entries, key + "|maxscore", "score", word + " max score", int(previous["maxscore"]), int(current["maxscore"]), false)


# One value's change. A value that changes again within the act updates the act's entry for it, so the entry reads
# "from -> to" from the first value of the act to the last.
func _compare_value(entries: Array[Dictionary], key: String, event: String, label: String, previous: int, current: int, with_delta: bool) -> void:
	if previous == current:
		return
	if _open.has(key):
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
			out[card.get_instance_id()] = {
				"who": who,
				"name": _shown_card_name(card, is_player, pile_name, moon),
				"pile": pile_name,
			}


# A card's name as the screen shows it. The observation hides shrouded and face-down cards, the foe's hand, and the draw
# pile under moon shroud. Draw-pile cards are off the tree, so only the card's id is read.
func _shown_card_name(card: Object, is_player: bool, pile_name: String, moon: bool) -> String:
	var masked: bool = card.get("card_shrouded") == true or card.get("card_facedown") == true
	var hidden := masked or (not is_player and pile_name == PILE_HAND) or (moon and pile_name == PILE_DRAW)
	if hidden:
		return HIDDEN_CARD
	return _card_name(card.get("card_id"))


func _compare_cards(previous: Dictionary, current: Dictionary, entries: Array[Dictionary]) -> void:
	for id in current:
		var now: Dictionary = current[id]
		if not previous.has(id):
			entries.append(_entry("card", "%s: %s appears in %s" % [now["who"], now["name"], now["pile"]]))
		elif previous[id]["pile"] != now["pile"]:
			entries.append(_entry("card", "%s: %s %s -> %s" % [now["who"], now["name"], previous[id]["pile"], now["pile"]]))
	for id in previous:
		if not current.has(id):
			var gone: Dictionary = previous[id]
			entries.append(_entry("card", "%s: %s leaves %s" % [gone["who"], gone["name"], gone["pile"]]))


# Error bubbles are found by polling: a Card's own label, and the labels Utilities.show_custom_error adds to a parent (in
# the error_label group). A bubble is one entry each time it appears; it stays on screen for its own time.
func _track_bubbles(macro: Node, entries: Array[Dictionary]) -> void:
	var shown: Dictionary = {}
	_collect_card_bubbles(macro, shown)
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


func _connect_controller(controller: Node) -> void:
	if not is_instance_valid(controller):
		_controller = null
		_controller_id = 0
		return
	if controller.get_instance_id() == _controller_id:
		return
	_controller = controller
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


func _on_has_stood(current_player: Object, other_player: Object) -> void:
	if not is_instance_valid(current_player) or not is_instance_valid(other_player):
		return
	var is_player := _is_player(current_player)
	if is_player and _player_stand_open:
		return
	var other_key := PLAYER_RESULT if _is_player(other_player) else OPPONENT_RESULT
	_signalled.append(_entry("stand", _stand_text(is_player, _result_stood(_controller, other_key))))


func _stand_text(is_player: bool, other_stood: bool) -> String:
	var head := "You stood" if is_player else "Foe stood"
	var other := "the foe" if is_player else "you"
	return "%s; %s had %s stood" % [head, other, "already" if other_stood else "not"]


func _result_stood(controller: Variant, key: String) -> bool:
	if not is_instance_valid(controller):
		return false
	return str(controller.get(key)) == STAYED_RESULT


func _on_player_busted() -> void:
	_signalled.append(_entry("bust", "You busted"))


func _on_opponent_busted() -> void:
	_signalled.append(_entry("bust", "Foe busted"))


func _on_damage_determined(round_result: Dictionary) -> void:
	_signalled.append(_entry("round", _round_text(round_result)))


func _round_text(round_result: Dictionary) -> String:
	var winner: Variant = round_result.get("winner", null)
	if not is_instance_valid(winner):
		return "Round tied: no damage"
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
	var text := "%s: %d damage to %s" % [head, damage, target]
	if not parts.is_empty():
		text += " (%s)" % ", ".join(parts)
	return text


func _is_player(side: Object) -> bool:
	return str(side.get("name")) == PLAYER_NODE


func _card_name(card_id: Variant) -> String:
	return str(_views.card_view_from_id(str(card_id), false, null)["name"])


func _entry(event: String, text: String) -> Dictionary:
	return {"kind": "game", "event": event, "text": text}
