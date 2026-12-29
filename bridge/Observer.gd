extends RefCounted

const SCENE_BOOT := "BootScene"
const SCENE_TITLE := "TitleScreen"
const SCENE_MACRO := "MacroController"

const EVENT_PLAYER_LOST := "EventPlayerLost"
const EVENT_PLAYER_WON_RUN := "EventPlayerWonRun"

const PHASE_BOOT := "boot"
const PHASE_TITLE := "title"
const PHASE_ENCOUNTER_CHOICE := "encounter_choice"
const PHASE_LAND_CARD_CHOICE := "land_card_choice"
const PHASE_BUSY := "busy"
const PHASE_UNKNOWN := "unknown"

const ID_CARD_NODE := "IDCard"
const SCORE_CARD_NODE := "ScoreCard"
const DECK_DISPLAY_NODE := "DeckDisplay"
const LUCKY_CHARM_CONTROLLER_NODE := "LuckyCharmController"
const GAME_CONTROLLER_NODE := "GameController"
const CHOICE_CONTROLLER_FILE := "ChoiceController.gd"
const CARD_CLICKED_SIGNAL := "card_clicked"
const CLICKABLE_RELIC_IDS := ["001", "002"]
# Relics that carry unspent Advantage between encounters, in the macro's chipmunk_stored_advantage: Chip in a Bottle
# ("007") and Chipmunk ("010").
const ADVANTAGE_CARRYING_RELIC_IDS := ["007", "010"]

# The room types that are fights: a fight is not an event, so the floor's events leave them out.
const FLOOR_FIGHT_TYPES: Array = ["opponent", "boss"]

var _views: Variant
var _hidden_cards_logged := false


func setup(views: Variant) -> void:
	_views = views


func is_macro(scene: Node) -> bool:
	return is_instance_valid(scene) and is_scene(scene, SCENE_MACRO)


func is_scene(node: Node, scene_name: String) -> bool:
	if node.name == scene_name:
		return true
	return _script_path(node).get_file() == scene_name + ".gd"


func is_script(node: Node, script_file: String) -> bool:
	return is_instance_valid(node) and _script_path(node).get_file() == script_file


func find_child_scene(parent: Node, scene_name: String) -> Node:
	for child in parent.get_children():
		if is_scene(child, scene_name):
			return child
	return null


func has_group_child(parent: Node, group: String) -> bool:
	if not is_instance_valid(parent):
		return false
	for child in parent.get_children():
		if child.is_in_group(group):
			return true
	return false


func fallback_phase(scene: Node, macro: Node, game_controller: Node) -> String:
	if not is_instance_valid(scene):
		return PHASE_BUSY
	if is_scene(scene, SCENE_BOOT):
		return PHASE_BOOT
	if is_scene(scene, SCENE_TITLE):
		return PHASE_TITLE
	if not is_scene(scene, SCENE_MACRO):
		return PHASE_UNKNOWN
	if _views.valid_object(macro, "land_card_choice") != null:
		return PHASE_LAND_CARD_CHOICE
	if is_instance_valid(game_controller) and InteractionState.current_state == InteractionState.States.CHOOSING:
		return PHASE_ENCOUNTER_CHOICE
	if has_group_child(macro, "events"):
		return PHASE_UNKNOWN
	return PHASE_BUSY


func build_run_state(scene: Node, game_controller: Node) -> Variant:
	if not is_macro(scene):
		return null
	var deck: Array[Dictionary] = []
	var deck_ids: Array = _prop(scene, "player_deck", [])
	var x_values: Array = _prop(scene, "player_x_values", [])
	var foil_flags: Array = _prop(scene, "player_foil_cards", [])
	# During an encounter the run's x values are the ones the deck had when it started: the game rewrites them from
	# the live cards only at the encounter's end (MacroController.gd:941-957). A card whose counter grows mid-encounter
	# (Loyalty Card's stamps) would then show two different x values in one observation, so the live card's x is
	# used instead where the card can be found. The same goes for a card's value: a card that gained value during the
	# encounter (5 of Swords is worth 5 after a hit, not its printed 0) is worth the live value, and the score counts
	# that one, so the deck shows it too.
	var live_cards := _live_deck_cards(game_controller, deck_ids, foil_flags)
	for index in deck_ids.size():
		var x: Variant = _at(x_values, index, null)
		var value: Variant = null
		var live: Variant = live_cards.get(int(index))
		if live != null:
			x = live["x"]
			value = live["value"]
		deck.append(_views.card_view_from_id(
			str(deck_ids[index]),
			bool(_at(foil_flags, index, false)),
			x,
			value,
		))
	var relics: Array[Dictionary] = []
	for relic_id in _prop(scene, "player_relics", []):
		relics.append(_relic_view(str(relic_id)))
	var charms: Array[Dictionary] = []
	var vitals := run_vitals(scene, game_controller)
	# The game's missing-HP input for Walking Under Ladder: max minus current, from the same values as the run state.
	var missing_hp: int = int(vitals["maxHp"]) - int(vitals["hp"])
	for charm in _prop(scene, "player_lucky_charms", []):
		if typeof(charm) == TYPE_DICTIONARY:
			charms.append(_charm_dict_view(charm, missing_hp, deck_ids))
	return {
		"seed": SeededRNG.get_run_seed(),
		"floor": str(_prop(scene, "floor_name", "")),
		"encounterCount": int(_prop(scene, "encounter_count", 0)),
		"hp": vitals["hp"],
		"maxHp": vitals["maxHp"],
		"chips": vitals["chips"],
		"advantage": vitals["advantage"],
		"deck": deck,
		"relics": relics,
		"luckyCharms": charms,
		"room": _room_view(_prop(scene, "current_room", null)),
		"floorRooms": _floor_rooms(scene),
		"floorEvents": _floor_events(scene),
	}


# During an encounter the run's values are the encounter's player side, which the game copies back to the run only at
# the encounter's end. Outside encounters the run state is read from the macro. Advantage follows the same split: in an
# encounter it is the player side's, outside it is the carried chipmunk_stored_advantage when a carrying relic is held.
func run_vitals(scene: Node, game_controller: Node) -> Dictionary:
	var side := _views.valid_object(game_controller, "player") as Node
	if side == null:
		var carried_advantage := 0
		var relic_ids: Variant = _prop(scene, "player_relics", [])
		if typeof(relic_ids) == TYPE_ARRAY:
			for relic_id in relic_ids:
				if str(relic_id) in ADVANTAGE_CARRYING_RELIC_IDS:
					carried_advantage = int(_prop(scene, "chipmunk_stored_advantage", 0))
					break
		return {
			"hp": int(_call(scene, "get_player_hitpoints", 0)),
			"maxHp": int(_prop(scene, "player_max_hitpoints", 0)),
			"chips": int(_call(scene, "get_player_chips", 0)),
			"advantage": carried_advantage,
		}
	return {
		"hp": int(side.get("hitpoints")),
		"maxHp": int(side.get("max_hitpoints")),
		"chips": int(side.get("chips")),
		"advantage": int(side.get("advantage")),
	}


func deck_size(macro: Node) -> int:
	return (_prop(macro, "player_deck", []) as Array).size()


# The rest position of the deck display varies with context (6,265 in deck selection, 0,420 in events), so it is not
# compared here. The bridge tracks whether the position stays unchanged across frames. Busy means a deck display
# tween is running or a card copy is left under the macro.
func deck_display_position(macro: Node) -> Variant:
	var deck_display := _views.valid_object(macro, "deck_display") as Node2D
	if deck_display == null:
		return null
	return deck_display.position


func deck_idle(macro: Node) -> bool:
	# The tween can be freed when its movement ends; a method call on a freed object crashes the release build, so validate first.
	var deck_tween: Variant = macro.get("deck_display_movement_tween")
	if is_instance_valid(deck_tween) and deck_tween is Tween and (deck_tween as Tween).is_running():
		return false
	var hidden: Array = []
	for child in macro.get_children():
		if child is Card:
			# A hidden or freed card under the macro is not on screen, so it cannot be mid-animation.
			if child.visible and not child.is_queued_for_deletion():
				return false
			hidden.append(child)
	if not hidden.is_empty():
		_log_hidden_cards(hidden)
	return true


# Dev runs only, once per session: shows which hidden Card children deck_idle ignored, with their card ids.
func _log_hidden_cards(hidden: Array) -> void:
	if _hidden_cards_logged or not ("--harness-dev" in OS.get_cmdline_user_args()):
		return
	_hidden_cards_logged = true
	var ids := PackedStringArray()
	for card in hidden:
		ids.append(str(card.get("card_id")))
	print("Harness: deck_idle ignored %d hidden Card child(ren) under the macro: %s" % [hidden.size(), ", ".join(ids)])


func build_encounter_state(macro: Node, game_controller: Node) -> Variant:
	var player := _views.valid_object(game_controller, "player") as Node
	var opponent := _views.valid_object(game_controller, "opponent") as Node
	if player == null or opponent == null:
		return null
	return {
		"opponent": _opponent_view(macro, game_controller, opponent),
		"player": _side_state(game_controller, player, true),
		"opponentSide": _side_state(game_controller, opponent, false),
		"playOrderReversed": bool(game_controller.get("play_order_reversed")),
	}


func dialogue_text(macro: Node) -> Variant:
	var manager: Variant = _views.valid_object(macro, "dialogue_manager")
	if manager == null or not bool(manager.get("showing_dialogue")):
		return null
	var label := manager.get("dialogue_label") as Label
	if not is_instance_valid(label):
		return null
	return _views.plain_text(label.text)


func debug_dump(scene: Node) -> Dictionary:
	var macro_children: Array[Dictionary] = []
	var visible_choices: Array[Dictionary] = []
	var event_nodes: Array[Dictionary] = []
	if not is_instance_valid(scene):
		return {
			"scene": null,
			"scriptPath": "",
			"macroChildren": macro_children,
			"visibleChoices": visible_choices,
			"eventNodes": event_nodes,
			"choiceControllers": [],
			"gameState": null,
			"interactionState": int(InteractionState.current_state),
		}
	if is_macro(scene):
		for child in scene.get_children():
			macro_children.append(_describe(child))
	if scene.is_inside_tree():
		for node in scene.get_tree().get_nodes_in_group("choices"):
			if _views.is_shown(node):
				visible_choices.append(_describe(node))
		for node in scene.get_tree().get_nodes_in_group("events"):
			event_nodes.append(_describe(node))
	var game_controller := scene.get_node_or_null(GAME_CONTROLLER_NODE)
	return {
		"scene": str(scene.name),
		"scriptPath": _script_path(scene),
		"macroChildren": macro_children,
		"visibleChoices": visible_choices,
		"eventNodes": event_nodes,
		"choiceControllers": _choice_controllers(scene),
		"gameState": null if game_controller == null else str(game_controller.get("current_state")),
		"interactionState": int(InteractionState.current_state),
	}


func _opponent_view(macro: Node, game_controller: Node, opponent: Node) -> Dictionary:
	var name_text := ""
	var id_card := opponent.get_node_or_null(ID_CARD_NODE)
	if id_card != null and "name_label" in id_card:
		name_text = _views.localised_label(id_card.get("name_label"))
	var stands_at: Variant = null
	var indicator: Variant = _views.valid_object(game_controller, "opponent_intent_indicator")
	if indicator != null and "stand_point" in indicator and "bust_limit" in indicator:
		stands_at = int(indicator.get("bust_limit")) - int(indicator.get("stand_point"))
	return {
		"name": name_text,
		"roomId": _views.room_id_of(_prop(macro, "current_room", null)),
		"standsAt": stands_at,
		"deck": _opponent_deck(opponent),
	}


func _side_state(game_controller: Node, side: Node, is_player: bool) -> Dictionary:
	var moon := bool(side.get("moon_shroud_effect_active"))
	var draw_pile: Array = _prop(side, "draw_pile", [])
	var discard_pile: Array = _prop(side, "discard_pile", [])
	var play_pile: Array = _prop(side, "play_pile", [])
	var sleeve_pile: Array = _prop(side, "sleeve_pile", [])
	var score_card := side.get_node_or_null(SCORE_CARD_NODE)
	var max_score := int(score_card.get("max_score")) if score_card != null else 0
	var draw_display := side.get_node_or_null(DECK_DISPLAY_NODE)
	var foresight := draw_display != null and bool(draw_display.get("foresight_active"))
	var next_draw: Variant = null
	if foresight and not moon and not draw_pile.is_empty() and is_instance_valid(draw_pile[0]):
		next_draw = _views.card_view(draw_pile[0], true)
	var result_key := "player_last_turn_result" if is_player else "opponent_last_turn_result"
	var result_value: Variant = _prop(game_controller, result_key, null)
	var result_text := "" if result_value == null else str(result_value)
	# "stay" and "no_input_possible" both count as stood (AfterRoundPhase.gd:44).
	var stood: bool = result_text == "stay" or result_text == "no_input_possible"
	var score: Variant = null if moon else int(side.get("score"))
	# The game's bust rule (AfterRoundPhase.get_effective_score). Null while the score is hidden, so it leaks nothing.
	var busted: Variant = null if score == null else int(score) > max_score
	# The opponent's relic controller is never initialised, so only the player has relics.
	var relics: Array[Dictionary] = []
	if is_player:
		relics = _side_relics(side)
	return {
		"hp": int(side.get("hitpoints")),
		"maxHp": int(side.get("max_hitpoints")),
		"shield": int(side.get("shieldpoints")),
		"chips": int(side.get("chips")),
		"score": score,
		"maxScore": max_score,
		"advantage": int(side.get("advantage")),
		"hand": _views.card_views(sleeve_pile) if is_player else [],
		"playPile": _views.card_views(play_pile),
		"discardPile": _views.sorted_card_views(discard_pile, not is_player),
		"drawPile": null if moon else _views.sorted_card_views(draw_pile, not is_player),
		"drawCount": draw_pile.size(),
		"nextDraw": next_draw,
		"luckyCharms": _side_charms(side),
		"relics": relics,
		"stood": stood,
		"busted": busted,
	}


# The odds of a hit for the player's side, read from the live cards before the hit is performed. A draw busts when the
# score with the drawn card, less what the play pile's flexible cards can still give up, is over the bust limit. A
# flexible card counts at its low value, and the game lowers the flexible cards not at their low value when a score
# goes over (ScoreCard.gd:342-391). A hit reshuffles the discard pile into an empty draw pile, so that pile is counted
# instead. The cards are read by property only, because the draw pile's cards are off the tree.
func hit_odds(game_controller: Node) -> Variant:
	var side: Node = _views.valid_object(game_controller, "player") as Node
	if side == null:
		return null
	var score_card: Node = side.get_node_or_null(SCORE_CARD_NODE)
	var max_score: int = int(score_card.get("max_score")) if score_card != null else 0
	var score: int = int(side.get("score"))
	var slack: int = _flexible_slack(side)
	var draw_pile: Array = _prop(side, "draw_pile", [])
	var reshuffled: bool = draw_pile.is_empty()
	var pile: Array = _prop(side, "discard_pile", []) if reshuffled else draw_pile
	var draw_count: int = 0
	var bust_count: int = 0
	for card in pile:
		if not is_instance_valid(card):
			continue
		draw_count += 1
		if _busts(score, _hit_value(card), slack, max_score):
			bust_count += 1
	var next_card: Variant = null
	if not reshuffled and is_instance_valid(draw_pile[0]):
		var top: Object = draw_pile[0]
		next_card = {
			"id": str(top.get("card_id")),
			"value": int(top.get("card_value")),
			"flexible": top.get("is_flexible") == true,
			"busts": _busts(score, _hit_value(top), slack, max_score),
		}
	return {
		"score": score,
		"maxScore": max_score,
		"shrouded": bool(side.get("moon_shroud_effect_active")),
		"drawCount": draw_count,
		"bustCount": bust_count,
		"next": next_card,
	}


# How much the play pile's flexible cards can give up: each one not at its low value gives up its value less its low
# value, which is what ScoreCard.change_any_other_values lowers it by.
func _flexible_slack(side: Node) -> int:
	var slack: int = 0
	var play_pile: Array = _prop(side, "play_pile", [])
	for card in play_pile:
		if not is_instance_valid(card) or card.get("is_flexible") != true:
			continue
		var low: int = int(card.get("flexible_low_value"))
		var value: int = int(card.get("card_value"))
		if value != low:
			slack += value - low
	return slack


# The value a drawn card counts at for the bust check: its low value when it is flexible, else its live value.
func _hit_value(card: Object) -> int:
	if card.get("is_flexible") == true:
		return int(card.get("flexible_low_value"))
	return int(card.get("card_value"))


func _busts(score: int, value: int, slack: int, max_score: int) -> bool:
	return score + value - slack > max_score


# The side's live relic controller list (relic_array), in controller order. Freed entries are skipped here and in
# Encounter.gd's _player_relics, so an activate_relic index means the same entry in both.
func _side_relics(side: Node) -> Array[Dictionary]:
	var relics: Array[Dictionary] = []
	var controller: Object = _views.valid_object(side, "relic_controller")
	if controller == null:
		return relics
	var relic_list: Variant = controller.get("relic_array")
	if typeof(relic_list) != TYPE_ARRAY:
		return relics
	for relic in relic_list:
		if is_instance_valid(relic):
			relics.append(_relic_view(str(relic.get("this_relic_id"))))
	return relics


func _side_charms(side: Node) -> Array[Dictionary]:
	var charms: Array[Dictionary] = []
	var controller := side.get_node_or_null(LUCKY_CHARM_CONTROLLER_NODE)
	if controller == null:
		return charms
	var charm_list: Array = _prop(controller, "lucky_charm_list", [])
	for charm in charm_list:
		if is_instance_valid(charm):
			charms.append(_views.charm_view(charm, side))
	return charms


# Relics the bridge can click (see CLICKABLE_RELIC_IDS) are the only ones with a relic_clicked connection.
# This is the static capability; availability is in the encounter actions.
func _relic_view(relic_id: String) -> Dictionary:
	var entry: Dictionary = RelicList.relic_dictionary.get(relic_id, {})
	return {
		"id": relic_id,
		"name": tr(str(entry.get(DataAccess.NAME, relic_id))),
		"text": _views.plain_text(RelicList.get_unique_chip_description(relic_id, false)),
		"clickable": CLICKABLE_RELIC_IDS.has(relic_id),
	}


# The opponent's deck as listed in the encounter (original_deck_data), so the shown cards are the
# cards that will be drawn, not the shuffled draw order. Built without opening the preview.
func _opponent_deck(opponent: Node) -> Array[Dictionary]:
	var deck: Array[Dictionary] = []
	var data_list: Variant = _prop(opponent, "original_deck_data", [])
	if typeof(data_list) != TYPE_ARRAY:
		return deck
	for data in data_list:
		if typeof(data) == TYPE_DICTIONARY:
			deck.append(_views.card_view_from_data(data))
	return deck


# A run-state charm: its text as the game shows it, with the run's missing HP and the deck's card at its x value.
func _charm_dict_view(charm: Dictionary, missing_hp: int, deck_ids: Array) -> Dictionary:
	var charm_id := int(charm.get(DataAccess.ID, -1))
	var entry: Dictionary = LuckyCharmList.LUCKY_CHARM_DICTIONARY.get(charm_id, {})
	var x_value: Variant = charm.get(DataAccess.X_VAL, null)
	var view := {
		"id": charm_id,
		"name": tr(str(entry.get(DataAccess.NAME, str(charm_id)))),
		"x": null if x_value == null else int(x_value),
		"text": _views.charm_description(charm_id, x_value, missing_hp, _views.card_id_at(deck_ids, x_value)),
	}
	# A run-state charm has no charm node, so Dark Medal and Spilled Milk get no state line here.
	var state: String = _views.charm_state(charm_id, null, missing_hp)
	if state != "":
		view["state"] = state
	return view


func _room_view(current_room: Variant) -> Variant:
	var room_id: String = _views.room_id_of(current_room)
	if room_id.is_empty():
		return null
	return _views.room_view(room_id)


# The rooms of the current floor, one entry per slot of MacroController.floor_rooms_array in order: a room view for a slot
# that names a room, null for a slot not picked yet. Empty when the floor is not populated yet.
func _floor_rooms(scene: Node) -> Array:
	var slots: Variant = _prop(scene, "floor_rooms_array", [])
	var rooms: Array = []
	if typeof(slots) != TYPE_ARRAY:
		return rooms
	for slot in slots:
		var room_id: String = ""
		if typeof(slot) == TYPE_STRING or typeof(slot) == TYPE_STRING_NAME:
			room_id = str(slot)
		if room_id.is_empty():
			rooms.append(null)
		else:
			rooms.append(_views.floor_room_view(room_id))
	return rooms


# The events (every room that is not a fight) that an undecided slot from encounter_count on can still hold, by the game's
# own selection rule (RoomSelectionRuleEnforcer.get_next_room_possibilities), asked for each undecided slot but the last.
# Deduplicated, in the order the rule gives them. Empty when the floor is not populated yet.
func _floor_events(scene: Node) -> Array:
	var slots: Variant = _prop(scene, "floor_rooms_array", [])
	var events: Array = []
	if typeof(slots) != TYPE_ARRAY:
		return events
	var seen_shops: Array = []
	var raw_seen: Variant = _prop(scene, "seen_shops_array", [])
	if typeof(raw_seen) == TYPE_ARRAY:
		seen_shops = raw_seen.duplicate()
	var floor_name: String = str(_prop(scene, "floor_name", ""))
	var first: int = maxi(int(_prop(scene, "encounter_count", 0)), 0)
	var room_ids: Array = []
	for index in range(first, slots.size() - 1):
		if slots[index] != null:
			continue
		var possible: Variant = RoomSelectionRuleEnforcer.get_next_room_possibilities(floor_name, index, slots.duplicate(), seen_shops.duplicate())
		if typeof(possible) != TYPE_ARRAY:
			continue
		for room in possible:
			if typeof(room) != TYPE_STRING and typeof(room) != TYPE_STRING_NAME:
				continue
			var room_id: String = str(room)
			if not RoomList.ROOM_DICTIONARY.has(room_id) or room_ids.has(room_id):
				continue
			var entry: Dictionary = RoomList.ROOM_DICTIONARY[room_id]
			if FLOOR_FIGHT_TYPES.has(str(entry.get("type", ""))):
				continue
			room_ids.append(room_id)
	for room_id in room_ids:
		events.append(_views.floor_room_view(str(room_id)))
	return events


# Every shown ChoiceController under the scene, with its cards and the methods their card_clicked
# signal is connected to. This is how a picker is told apart from the other "choices" nodes.
func _choice_controllers(scene: Node) -> Array[Dictionary]:
	var controllers: Array[Dictionary] = []
	_collect_choice_controllers(scene, controllers)
	return controllers


func _collect_choice_controllers(node: Node, controllers: Array[Dictionary]) -> void:
	if is_script(node, CHOICE_CONTROLLER_FILE) and _views.is_shown(node):
		controllers.append(_describe_controller(node))
	for child in node.get_children():
		_collect_choice_controllers(child, controllers)


func _describe_controller(controller: Node) -> Dictionary:
	var children: Array[Dictionary] = []
	for child in controller.get_children():
		var methods: Array[String] = []
		if child.has_signal(CARD_CLICKED_SIGNAL):
			for connection in child.get_signal_connection_list(CARD_CLICKED_SIGNAL):
				methods.append(str(connection["callable"].get_method()))
		children.append({
			"name": str(child.name),
			"groups": _groups_of(child),
			"clickedMethods": methods,
		})
	return {
		"path": str(controller.get_path()),
		"childCount": controller.get_child_count(),
		"children": children,
	}


func _groups_of(node: Node) -> Array[String]:
	var groups: Array[String] = []
	for group in node.get_groups():
		groups.append(str(group))
	return groups


func _describe(node: Node) -> Dictionary:
	var groups: Array[String] = []
	for group in node.get_groups():
		groups.append(str(group))
	return {
		"name": str(node.name),
		"script": _script_path(node),
		"groups": groups,
		"visible": _views.is_shown(node),
	}


func _script_path(node: Node) -> String:
	var attached: Script = node.get_script()
	if attached == null:
		return ""
	return attached.resource_path


func _prop(obj: Object, prop: String, fallback: Variant) -> Variant:
	if not is_instance_valid(obj):
		return fallback
	var value: Variant = obj.get(prop)
	return fallback if value == null else value


# The x value and the live value of each card of the run's deck, taken from the live card nodes during an encounter,
# by deck index. The player's DeckController.deck_storage holds one card node per entry of macro.player_deck, in the
# same order (DeckController.build_draw_pile_from_deck), and those nodes are the ones whose counters and values change
# during the encounter. A card that is not there (one the game created during the encounter) leaves its index out, so
# the run-level value is used for it.
#
# The two are read in one pass because they come from the same nodes. The value is the live one, not the printed one:
# a hit fires the card's play effect (states/InputHit.gd:161), so a card whose text reads "On play: +5 value" is worth
# 5 after a hit, and a card that is not flexible keeps that value when it is shuffled back into the draw pile
# (DeckController.gd:479), so a second hit adds 5 to the value it already has. The score counts the live value, so
# the deck has to show it too.
func _live_deck_cards(game_controller: Node, deck_ids: Array, foil_flags: Array) -> Dictionary:
	var values: Dictionary = {}
	var player := _views.valid_object(game_controller, "player") as Node
	if player == null:
		return values
	var storage: Variant = player.get("deck_storage")
	if typeof(storage) != TYPE_ARRAY:
		return values
	# The deck's own order is the storage's order, so a card that was taken out mid-encounter (a shred) is matched by
	# what is left of it rather than by its index.
	var index := 0
	for card in storage:
		if not is_instance_valid(card):
			continue
		if index >= deck_ids.size():
			break
		if str(card.get("card_id")) != str(deck_ids[index]):
			# The card at this index is not the one the storage holds, so the storage's order has shifted: find the
			# deck entry this card belongs to instead of assuming the index.
			index = _deck_index_of(card, deck_ids, foil_flags, index)
			if index < 0:
				continue
		values[int(index)] = {"x": int(card.get("x_value")), "value": int(card.get("card_value"))}
		index += 1
	return values


# The index in the run's deck of the card the given node is, or -1 when it is not one of the deck's cards. A card is
# matched by its id and foil, and only among the entries at or after the given index, so a repeated card is taken in
# the order the deck holds it.
func _deck_index_of(card, deck_ids: Array, foil_flags: Array, from_index: int) -> int:
	var card_id := str(card.get("card_id"))
	var is_foil := bool(card.get("is_foil"))
	for index in range(from_index, deck_ids.size()):
		if str(deck_ids[index]) != card_id:
			continue
		if bool(_at(foil_flags, index, false)) != is_foil:
			continue
		return index
	return -1


func _call(obj: Object, method: String, fallback: Variant) -> Variant:
	if obj.has_method(method):
		return obj.call(method)
	return fallback


func _at(list: Array, index: int, fallback: Variant) -> Variant:
	return list[index] if index < list.size() else fallback
