extends RefCounted

const BBCODE_TAG_PATTERN := r"\[/?(color|center)[^\]]*\]"
const SUIT_LOCALISATION_KEYS := {
	"spades": "SUIT_SPADES",
	"clubs": "SUIT_CLUBS",
	"diamonds": "SUIT_DIAMONDS",
	"hearts": "SUIT_HEARTS",
	"special": "SUIT_NOTHINGS",
	"all_suits_at_once": "SUIT_ALL_AT_ONCE",
}
const HIDDEN_CARD := {"hidden": true}

var _tag_regex := RegEx.new()


func _init() -> void:
	_tag_regex.compile(BBCODE_TAG_PATTERN)


func plain_text(text: String) -> String:
	return _tag_regex.sub(text, "", true).strip_edges()


func suit_word(raw_suit: String) -> Variant:
	if raw_suit.is_empty():
		return null
	if SUIT_LOCALISATION_KEYS.has(raw_suit):
		return tr(SUIT_LOCALISATION_KEYS[raw_suit])
	return raw_suit


func card_view_from_id(card_id: String, foil: bool, x_value: Variant) -> Dictionary:
	var entry: Dictionary = CardList.CARD_DICTIONARY.get(card_id, {})
	var suit: Variant = entry.get("suit", null)
	var value: Variant = entry.get("value", null)
	return {
		"id": card_id,
		"name": CardList.get_loc_card_name(card_id) if CardList.CARD_DICTIONARY.has(card_id) else card_id,
		"suit": null if suit == null else suit_word(str(suit)),
		"value": null if value == null else int(value),
		"x": null if x_value == null else int(x_value),
		"foil": foil,
		"text": "",
		"flags": [],
	}


# A card view from a card data dictionary (Utilities.get_card_data_dictionary_from_card) without
# instancing a Card. Used for the opponent deck, where the Card nodes are not in the tree.
func card_view_from_data(data: Dictionary) -> Dictionary:
	if bool(data.get("card_shrouded", false)) or bool(data.get("card_facedown", false)):
		return HIDDEN_CARD.duplicate()
	var flags: Array[String] = []
	if bool(data.get("card_locked", false)):
		flags.append("locked")
	var card_name := _translate(str(data.get("card_name", "")), data.get("card_name_format", {}))
	var description := _translate(str(data.get("card_description", "")), data.get("card_description_format", {}))
	return {
		"id": str(data.get("card_id", "")),
		"name": card_name,
		"suit": suit_word(str(data.get("card_suit", ""))),
		"value": _int_or_null(data.get("card_value", null)),
		"x": _int_or_null(data.get("x_value", null)),
		"foil": bool(data.get("is_foil", false)),
		"text": plain_text(CardList.get_keyworded_description(description)),
		"flags": flags,
	}


func _translate(text: String, format_values: Dictionary) -> String:
	var translated := {}
	for key in format_values:
		translated[key] = tr(str(format_values[key]))
	return tr(text).format(translated)


func _int_or_null(value: Variant) -> Variant:
	return null if value == null else int(value)


func card_view(card, reveal_masked: bool) -> Dictionary:
	if not reveal_masked and _is_masked(card):
		return HIDDEN_CARD.duplicate()
	var flags: Array[String] = []
	if bool(_prop(card, "card_locked", false)):
		flags.append("locked")
	return {
		"id": str(card.card_id),
		"name": card.get_card_name(),
		"suit": suit_word(str(card.card_suit)),
		"value": int(card.card_value),
		"x": int(card.x_value),
		"foil": bool(card.is_foil),
		"text": plain_text(card_description(card)),
		"flags": flags,
	}


# Card.get_card_description() dereferences get_parent() unconditionally, which
# crashes a release build for cards that are not in the tree (e.g. draw piles).
# This mirrors the game's own path for cards outside a deck controller.
func card_description(card) -> String:
	if card.get_parent() != null:
		return card.get_card_description()
	var translated_format := {}
	for key in card.card_description_format:
		translated_format[key] = tr(str(card.card_description_format[key]))
	return CardList.get_keyworded_description(tr(card.card_description).format(translated_format))


func sorted_card_views(cards: Array, reverse: bool) -> Array[Dictionary]:
	var entries: Array[Dictionary] = []
	for card in cards:
		if not is_instance_valid(card):
			continue
		entries.append({
			"order": collection_order(str(card.card_id)),
			"view": card_view(card, true),
		})
	entries.sort_custom(_compare_entries)
	var views: Array[Dictionary] = []
	for entry in entries:
		views.append(entry["view"])
	if reverse:
		views.reverse()
	return views


func card_views(cards: Array) -> Array[Dictionary]:
	var views: Array[Dictionary] = []
	for card in cards:
		if is_instance_valid(card):
			views.append(card_view(card, false))
	return views


func collection_order(card_id: String) -> int:
	var entry: Dictionary = CardList.CARD_DICTIONARY.get(card_id, {})
	return int(entry.get("collection_order", 0))


func charm_view(charm) -> Dictionary:
	var charm_name: String = tr(str(charm.charm_name))
	return {
		"id": int(charm.id),
		"name": charm_name,
		"x": null if charm.x_value == null else int(charm.x_value),
		"text": charm_text(charm),
		"clickable": charm_is_clickable(charm),
	}


func charm_text(charm) -> String:
	var description: String = tr(str(charm.description))
	description = description.format(charm.description_format)
	return plain_text(CardList.get_keyworded_description(description, false, {}))


func charm_is_clickable(charm) -> bool:
	var effect: Variant = charm.get("effect_resource")
	if typeof(effect) != TYPE_OBJECT or not is_instance_valid(effect):
		return false
	var effects: Variant = effect.get("effects_list")
	if typeof(effects) != TYPE_ARRAY:
		return false
	return effects.has(LuckyCharmParameters.EFFECT_CLICKED_CONDITIONAL) and bool(effect.get("can_be_clicked"))


func room_view(room_id: String) -> Dictionary:
	var room: Dictionary = RoomList.ROOM_DICTIONARY.get(room_id, {})
	return {
		"id": room_id,
		"name": tr(str(room.get("name", room_id))),
		"type": str(room.get("type", "")),
	}


func room_id_of(room: Variant) -> String:
	if typeof(room) != TYPE_DICTIONARY:
		return ""
	for key in RoomList.ROOM_DICTIONARY:
		if RoomList.ROOM_DICTIONARY[key] == room:
			return str(key)
	return ""


func localised_label(label: Object) -> String:
	if not is_instance_valid(label) or not ("text" in label):
		return ""
	return localised(str(label.get("text")))


func localised(text: String) -> String:
	var stripped := plain_text(text)
	if stripped.is_empty() or stripped != stripped.to_upper() or stripped.contains(" "):
		return stripped
	return tr(stripped)


func find_connection(source: Object, signal_name: String, target: Object, method: String) -> Callable:
	if not is_instance_valid(source):
		return Callable()
	for connection in source.get_signal_connection_list(signal_name):
		var callable: Callable = connection["callable"]
		if callable.get_object() == target and str(callable.get_method()) == method:
			return callable
	return Callable()


func is_connected_to(source: Object, signal_name: String, target: Object, method: String) -> bool:
	return find_connection(source, signal_name, target, method).is_valid()


func bound_argument(source: Object, signal_name: String, target: Object, method: String, index: int) -> Variant:
	var callable := find_connection(source, signal_name, target, method)
	if not callable.is_valid():
		return null
	var bound: Array = callable.get_bound_arguments()
	return bound[index] if index < bound.size() else null


func is_shown(node: Variant) -> bool:
	var item := node as CanvasItem
	return is_instance_valid(item) and item.is_visible_in_tree()


func is_usable_button(button: Variant) -> bool:
	if not is_instance_valid(button) or not is_shown(button):
		return false
	return not bool(_prop(button, "is_disabled", false))


func valid_object(obj: Object, prop_name: String) -> Object:
	if not is_instance_valid(obj):
		return null
	var value: Variant = obj.get(prop_name)
	if typeof(value) != TYPE_OBJECT or not is_instance_valid(value):
		return null
	return value


func has_effect(resource: Variant, effect_name: String) -> bool:
	if typeof(resource) != TYPE_OBJECT or not is_instance_valid(resource):
		return false
	var effects: Variant = resource.get("effects_list")
	return typeof(effects) == TYPE_ARRAY and effects.has(effect_name)


func _is_masked(card) -> bool:
	return bool(_prop(card, "card_shrouded", false)) or bool(_prop(card, "card_facedown", false))


func _prop(obj: Object, prop_name: String, fallback: Variant) -> Variant:
	if not is_instance_valid(obj):
		return fallback
	var value: Variant = obj.get(prop_name)
	return fallback if value == null else value


func _compare_entries(a: Dictionary, b: Dictionary) -> bool:
	var order_a := int(a["order"])
	var order_b := int(b["order"])
	if order_a != order_b:
		return order_a < order_b
	return str(a["view"]["id"]) < str(b["view"]["id"])
