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

var _views: Variant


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


func build_run_state(scene: Node) -> Variant:
	if not is_macro(scene):
		return null
	var deck: Array[Dictionary] = []
	var deck_ids: Array = _prop(scene, "player_deck", [])
	var x_values: Array = _prop(scene, "player_x_values", [])
	var foil_flags: Array = _prop(scene, "player_foil_cards", [])
	for index in deck_ids.size():
		deck.append(_views.card_view_from_id(
			str(deck_ids[index]),
			bool(_at(foil_flags, index, false)),
			_at(x_values, index, null),
		))
	var relics: Array[Dictionary] = []
	for relic_id in _prop(scene, "player_relics", []):
		relics.append({"id": str(relic_id), "name": str(relic_id), "text": ""})
	var charms: Array[Dictionary] = []
	for charm in _prop(scene, "player_lucky_charms", []):
		if typeof(charm) == TYPE_DICTIONARY:
			charms.append(_charm_dict_view(charm))
	return {
		"seed": SeededRNG.get_run_seed(),
		"floor": str(_prop(scene, "floor_name", "")),
		"encounterCount": int(_prop(scene, "encounter_count", 0)),
		"hp": int(_call(scene, "get_player_hitpoints", 0)),
		"maxHp": int(_prop(scene, "player_max_hitpoints", 0)),
		"chips": int(_call(scene, "get_player_chips", 0)),
		"deck": deck,
		"relics": relics,
		"luckyCharms": charms,
		"room": _room_view(_prop(scene, "current_room", null)),
	}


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
	return {
		"scene": str(scene.name),
		"scriptPath": _script_path(scene),
		"macroChildren": macro_children,
		"visibleChoices": visible_choices,
		"eventNodes": event_nodes,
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
		"deck": [],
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
	return {
		"hp": int(side.get("hitpoints")),
		"maxHp": int(side.get("max_hitpoints")),
		"shield": int(side.get("shieldpoints")),
		"chips": int(side.get("chips")),
		"score": null if moon else int(side.get("score")),
		"maxScore": max_score,
		"advantage": int(side.get("advantage")),
		"hand": _views.card_views(sleeve_pile) if is_player else [],
		"playPile": _views.card_views(play_pile),
		"discardPile": _views.sorted_card_views(discard_pile, not is_player),
		"drawPile": null if moon else _views.sorted_card_views(draw_pile, not is_player),
		"drawCount": draw_pile.size(),
		"nextDraw": next_draw,
		"luckyCharms": _side_charms(side),
		"lastTurnResult": "" if result_value == null else str(result_value),
	}


func _side_charms(side: Node) -> Array[Dictionary]:
	var charms: Array[Dictionary] = []
	var controller := side.get_node_or_null(LUCKY_CHARM_CONTROLLER_NODE)
	if controller == null:
		return charms
	var charm_list: Array = _prop(controller, "lucky_charm_list", [])
	for charm in charm_list:
		if is_instance_valid(charm):
			charms.append(_views.charm_view(charm))
	return charms


func _charm_dict_view(charm: Dictionary) -> Dictionary:
	var charm_id := int(charm.get(DataAccess.ID, -1))
	var entry: Dictionary = LuckyCharmList.LUCKY_CHARM_DICTIONARY.get(charm_id, {})
	var x_value: Variant = charm.get(DataAccess.X_VAL, null)
	return {
		"id": charm_id,
		"name": tr(str(entry.get(DataAccess.NAME, str(charm_id)))),
		"x": null if x_value == null else int(x_value),
		"text": "",
	}


func _room_view(current_room: Variant) -> Variant:
	var room_id: String = _views.room_id_of(current_room)
	if room_id.is_empty():
		return null
	return _views.room_view(room_id)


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


func _call(obj: Object, method: String, fallback: Variant) -> Variant:
	if obj.has_method(method):
		return obj.call(method)
	return fallback


func _at(list: Array, index: int, fallback: Variant) -> Variant:
	return list[index] if index < list.size() else fallback
