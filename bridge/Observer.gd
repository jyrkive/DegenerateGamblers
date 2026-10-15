extends RefCounted

const SCENE_BOOT := "BootScene"
const SCENE_TITLE := "TitleScreen"
const SCENE_MACRO := "MacroController"

const EVENT_PLAYER_LOST := "EventPlayerLost"
const EVENT_PLAYER_WON_RUN := "EventPlayerWonRun"
const STARTING_DECK_CHOICE := "StartingDeckChoice"
const ROOM_CHOICE_UI := "RoomChoiceUI"

const PHASE_BOOT := "boot"
const PHASE_TITLE := "title"
const PHASE_DECK_SELECTION := "deck_selection"
const PHASE_ENCOUNTER := "encounter"
const PHASE_ENCOUNTER_CHOICE := "encounter_choice"
const PHASE_REWARD := "reward"
const PHASE_ROOM_CHOICE := "room_choice"
const PHASE_EVENT := "event"
const PHASE_LAND_CARD_CHOICE := "land_card_choice"
const PHASE_RUN_LOST := "run_lost"
const PHASE_RUN_WON := "run_won"
const PHASE_BUSY := "busy"
const PHASE_UNKNOWN := "unknown"


func detect_phase(scene: Node) -> String:
	if not is_instance_valid(scene):
		return PHASE_UNKNOWN
	if _is_scene(scene, SCENE_BOOT):
		return PHASE_BOOT
	if _is_scene(scene, SCENE_TITLE):
		return PHASE_TITLE
	if _is_scene(scene, SCENE_MACRO):
		return _macro_phase(scene)
	return PHASE_UNKNOWN


func build_run_state(scene: Node) -> Variant:
	if not _is_macro(scene):
		return null
	var deck: Array[Dictionary] = []
	var deck_ids: Array = _prop(scene, "player_deck", [])
	var x_values: Array = _prop(scene, "player_x_values", [])
	var foil_flags: Array = _prop(scene, "player_foil_cards", [])
	for index in deck_ids.size():
		deck.append(_card_view(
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
			charms.append(_charm_view(charm))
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


func debug_dump(scene: Node) -> Dictionary:
	var macro_children: Array[Dictionary] = []
	var visible_choices: Array[Dictionary] = []
	if not is_instance_valid(scene):
		return {
			"scene": null,
			"scriptPath": "",
			"macroChildren": macro_children,
			"visibleChoices": visible_choices,
		}
	if _is_scene(scene, SCENE_MACRO):
		for child in scene.get_children():
			macro_children.append(_describe(child))
	if scene.is_inside_tree():
		for node in scene.get_tree().get_nodes_in_group("choices"):
			if _is_visible(node):
				visible_choices.append(_describe(node))
	return {
		"scene": str(scene.name),
		"scriptPath": _script_path(scene),
		"macroChildren": macro_children,
		"visibleChoices": visible_choices,
	}


func _macro_phase(macro: Node) -> String:
	if _find_child_scene(macro, EVENT_PLAYER_LOST) != null:
		return PHASE_RUN_LOST
	if _find_child_scene(macro, EVENT_PLAYER_WON_RUN) != null:
		return PHASE_RUN_WON
	if _valid_object(macro, "land_card_choice") != null:
		return PHASE_LAND_CARD_CHOICE
	if _find_child_scene(macro, STARTING_DECK_CHOICE) != null:
		return PHASE_DECK_SELECTION
	if _valid_object(macro, "game_controller") != null:
		if InteractionState.current_state == InteractionState.States.CHOOSING:
			return PHASE_ENCOUNTER_CHOICE
		return PHASE_ENCOUNTER
	if _reward_visible(macro):
		return PHASE_REWARD
	var room_choice_ui := macro.get_node_or_null(ROOM_CHOICE_UI)
	if is_instance_valid(room_choice_ui) and not _find_in_group(room_choice_ui, "choices").is_empty():
		return PHASE_ROOM_CHOICE
	if not _find_in_group(macro, "events").is_empty():
		return PHASE_EVENT
	return PHASE_BUSY


func _reward_visible(macro: Node) -> bool:
	var choice_ui := _valid_object(macro, "choice_ui")
	if choice_ui == null:
		return false
	var reward := _valid_object(choice_ui, "reward_card_choice") as CanvasItem
	return reward != null and reward.visible


func _is_macro(scene: Node) -> bool:
	return is_instance_valid(scene) and _is_scene(scene, SCENE_MACRO)


func _is_scene(node: Node, scene_name: String) -> bool:
	if node.name == scene_name:
		return true
	return _script_path(node).get_file() == scene_name + ".gd"


func _script_path(node: Node) -> String:
	var attached: Script = node.get_script()
	if attached == null:
		return ""
	return attached.resource_path


func _find_child_scene(parent: Node, scene_name: String) -> Node:
	for child in parent.get_children():
		if _is_scene(child, scene_name):
			return child
	return null


func _find_in_group(parent: Node, group: String) -> Array[Node]:
	var found: Array[Node] = []
	for child in parent.get_children():
		if child.is_in_group(group):
			found.append(child)
	return found


func _card_view(card_id: String, foil: bool, x_value: Variant) -> Dictionary:
	var entry: Dictionary = CardList.CARD_DICTIONARY.get(card_id, {})
	var card_name := card_id
	if CardList.CARD_DICTIONARY.has(card_id):
		card_name = CardList.get_loc_card_name(card_id)
	var suit: Variant = entry.get("suit", null)
	var value: Variant = entry.get("value", null)
	return {
		"id": card_id,
		"name": card_name,
		"suit": null if suit == null else str(suit),
		"value": null if value == null else int(value),
		"x": null if x_value == null else int(x_value),
		"foil": foil,
		"text": "",
		"flags": [],
	}


func _charm_view(charm: Dictionary) -> Dictionary:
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
	if typeof(current_room) != TYPE_DICTIONARY:
		return null
	var room_id := ""
	for key in RoomList.ROOM_DICTIONARY:
		if RoomList.ROOM_DICTIONARY[key] == current_room:
			room_id = str(key)
			break
	return {
		"id": room_id,
		"name": tr(str(current_room.get("name", ""))),
		"type": str(current_room.get("type", "")),
	}


func _describe(node: Node) -> Dictionary:
	var groups: Array[String] = []
	for group in node.get_groups():
		groups.append(str(group))
	return {
		"name": str(node.name),
		"script": _script_path(node),
		"groups": groups,
		"visible": _is_visible(node),
	}


func _is_visible(node: Node) -> bool:
	var item := node as CanvasItem
	return item != null and item.visible


func _valid_object(obj: Object, prop: String) -> Object:
	var value: Variant = obj.get(prop)
	if typeof(value) != TYPE_OBJECT or not is_instance_valid(value):
		return null
	return value


func _prop(obj: Object, prop: String, fallback: Variant) -> Variant:
	var value: Variant = obj.get(prop)
	return fallback if value == null else value


func _call(obj: Object, method: String, fallback: Variant) -> Variant:
	if obj.has_method(method):
		return obj.call(method)
	return fallback


func _at(list: Array, index: int, fallback: Variant) -> Variant:
	return list[index] if index < list.size() else fallback
