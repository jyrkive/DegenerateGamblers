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
const BIRTHDAY_CARD_ID := "070"
const BASEBALL_CARD_ID := "182"
const AGILE_AGENDA_CARD_ID := "322"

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


# A run-deck card has no live node, so its value is the printed one, except for the three cards whose value the game
# derives from their x value every time it builds the card (see run_card_value). Callers without an x value get the
# printed value.
func card_view_from_id(card_id: String, foil: bool, x_value: Variant, value_override: Variant = null) -> Dictionary:
	var entry: Dictionary = CardList.CARD_DICTIONARY.get(card_id, {})
	var suit: Variant = entry.get("suit", null)
	var value: Variant = entry.get("value", null)
	if value_override != null:
		# A card's live value can differ from its printed one: a hit fires the card's play effect, and a card that is
		# not flexible keeps the value it gained when it is shuffled back into the draw pile.
		value = value_override
	else:
		value = run_card_value(card_id, value, x_value)
	return {
		"id": card_id,
		"name": CardList.get_loc_card_name(card_id) if CardList.CARD_DICTIONARY.has(card_id) else card_id,
		"suit": null if suit == null else suit_word(str(suit)),
		"value": null if value == null else int(value),
		"x": null if x_value == null else int(x_value),
		"foil": foil,
		"text": _dictionary_text(entry),
		"flags": [],
	}


# The value a run-deck card has, from its persisted x value. The game builds three cards' values from their x value
# every time it makes the card (Card.set_card_effect runs the card's instanced effect), and the run deck keeps only the
# x value. The Birthday Card's value is its x value (CardEffect070.gd:44). The Baseball Card's is its x value when that
# is positive, 0 when it is negative, and the printed value at 0 (CardEffect182.gd:15-20). The Agile Agenda's is its x
# value when that is not 0, and the printed value at 0 (CardEffect322.gd:22-25). Every other card keeps its printed value,
# since its x value is a counter. A null printed value or x value gives the printed value.
func run_card_value(card_id: String, printed: Variant, x_value: Variant) -> Variant:
	if printed == null or x_value == null:
		return printed
	var x: int = int(x_value)
	if card_id == BIRTHDAY_CARD_ID:
		return x
	if card_id == BASEBALL_CARD_ID:
		if x > 0:
			return x
		if x < 0:
			return 0
		return printed
	if card_id == AGILE_AGENDA_CARD_ID and x != 0:
		return x
	return printed


# The text the game writes on the card a card id names, from its dictionary entry, translated as card_view_from_data does.
func _dictionary_text(entry: Dictionary) -> String:
	var raw_format: Variant = entry.get("description_format", {})
	var format_values: Dictionary = raw_format if typeof(raw_format) == TYPE_DICTIONARY else {}
	return plain_text(CardList.get_keyworded_description(_translate(str(entry.get("description", "")), format_values)))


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
	if bool(_prop(card, "yellow_carded", false)):
		flags.append("marked")
	return {
		"id": str(card.card_id),
		"name": card.get_card_name(),
		"suit": suit_word(str(card.card_suit)),
		"value": int(card.card_value),
		"x": int(card.x_value),
		"foil": bool(card.is_foil),
		"text": card_text(card),
		"flags": flags,
	}


# A card's text as the game shows it, with the Origin keyword and the Yellow Card's mark resolved. The game shows
# the origin in the card's keyword bubble as "Created by {card_name}." (KeywordBubbleController.gd), which is how a
# player knows that the Red Card in their draw pile came from the Yellow Card. The bubble is not part of the card's
# own description, so the bridge adds it to the text.
func card_text(card) -> String:
	var text := plain_text(card_description(card))
	var origin := origin_text(card)
	if origin != "":
		text = origin if text.is_empty() else text + "\n" + origin
	return text


# The Origin keyword of a card as a line of text, or "" when the card has no origin. The origin is the card that
# created this one: "189" (Yellow Card) for the Red Card it puts into the draw pile. The game's own bubble names
# the difficulty chips, the Dealer and the charms by their own names; those are not cards, so they are left out.
func origin_text(card) -> String:
	var origin_id := str(_prop(card, "origin_card_id", ""))
	if origin_id.is_empty() or not CardList.CARD_DICTIONARY.has(origin_id):
		return ""
	return "Created by %s." % str(CardList.get_loc_card_name(origin_id))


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


# The cards of a pile that are valid instances, in pile order. The observation numbers cards over this list, so an
# action's index is the card's position in the observed pile.
func valid_cards(cards: Array) -> Array:
	var valid: Array = []
	for card in cards:
		if is_instance_valid(card):
			valid.append(card)
	return valid


func card_views(cards: Array) -> Array[Dictionary]:
	var views: Array[Dictionary] = []
	for card in valid_cards(cards):
		views.append(card_view(card, false))
	return views


func collection_order(card_id: String) -> int:
	var entry: Dictionary = CardList.CARD_DICTIONARY.get(card_id, {})
	return int(entry.get("collection_order", 0))


# A charm on a side (owner is that side's DeckController), or a charm only offered (owner null, as the game sees it).
func charm_view(charm, owner: Object = null) -> Dictionary:
	var charm_name: String = tr(str(charm.charm_name))
	var x_value: Variant = charm.x_value
	var missing_hp := 0
	var card_id := ""
	if is_instance_valid(owner):
		missing_hp = int(owner.get("max_hitpoints")) - int(owner.get("hitpoints"))
		card_id = card_id_at(owner.get("deck_storage"), x_value)
	var view := {
		"id": int(charm.id),
		"name": charm_name,
		"x": null if x_value == null else int(x_value),
		"text": charm_description(int(charm.id), x_value, missing_hp, card_id, voodoo_pins(charm), four_stands(charm)),
		"clickable": charm_is_clickable(charm),
	}
	var state := charm_state(int(charm.id), charm.get("effect_resource"), missing_hp)
	if state != "":
		view["state"] = state
	return view


# The text the game shows for a lucky charm: the dictionary description with its format values filled in, as
# LuckyCharm.initialise_lucky_charm and update_description_format fill them, then keyworded as Views always did.
# Built from the dictionary alone, so no charm node is needed. missing_hp is the owner's max minus current HP;
# card_id is the card White Elephant names, "" when it names none; pins is the Voodoo Doll's pin count. Any missing piece leaves its placeholder as is.
func charm_description(charm_id: int, x_value: Variant, missing_hp: int, card_id: String, pins: int = 0, stands: int = 0) -> String:
	var entry: Dictionary = LuckyCharmList.LUCKY_CHARM_DICTIONARY.get(charm_id, {})
	var description: String = tr(str(entry.get(DataAccess.DESC, "")))
	var format_values: Dictionary = {}
	var raw_format: Variant = entry.get(DataAccess.FRMT, {})
	if typeof(raw_format) == TYPE_DICTIONARY:
		format_values = raw_format.duplicate()
	if x_value != null and format_values.has("x_value"):
		format_values["x_value"] = str(int(x_value))
	var x_number: int = -1 if x_value == null else int(x_value)
	if charm_id == LuckyCharmList.Charm.WALKING_UNDER_LADDER:
		format_values["total_extra_damage"] = walking_under_ladder_extra(missing_hp)
	elif charm_id == LuckyCharmList.Charm.VOODOO_DOLL:
		format_values["num_pins"] = pins
	elif charm_id == LuckyCharmList.Charm.FOUR:
		format_values["stand_count"] = str(stands)
	elif charm_id == LuckyCharmList.Charm.WHITE_ELEPHANT:
		var chosen_card: String = tr("CHOSEN_CARD")
		if x_number > 0 and not card_id.is_empty():
			chosen_card = "{card_" + card_id + "}"
		format_values["card_name"] = chosen_card
	var text: String = description.format(format_values)
	return plain_text(CardList.get_keyworded_description(text, false, {}))


# The pins in a Voodoo Doll, which the game counts on the encounter's charm node (effect_resource) and writes into the
# node's description_format. 0 for any other charm and for a charm with no node.
func voodoo_pins(charm) -> int:
	if int(charm.id) != LuckyCharmList.Charm.VOODOO_DOLL:
		return 0
	var effect: Variant = charm.get("effect_resource")
	if typeof(effect) != TYPE_OBJECT or not is_instance_valid(effect):
		return 0
	var pins: Variant = effect.get("times_lost_hp_this_encounter")
	return 0 if pins == null else int(pins)


# The stands the 4 has counted, kept on the encounter's charm node (effect_resource) as stand_count. 0 for any other charm
# and for a charm with no node.
func four_stands(charm) -> int:
	if int(charm.id) != LuckyCharmList.Charm.FOUR:
		return 0
	var effect: Variant = charm.get("effect_resource")
	if typeof(effect) != TYPE_OBJECT or not is_instance_valid(effect):
		return 0
	var stands: Variant = effect.get("stand_count")
	return 0 if stands == null else int(stands)


# The live value a charm's text does not show, as the state line the bridge reports, or "" when there is none.
# Dark Medal and Spilled Milk keep their counter on the encounter's charm node (effect_resource). A run-state charm
# has no node, so it gets no line for them. Utilities.get_damage_with_adders is not called, because it plays animations.
func charm_state(charm_id: int, effect_resource: Variant, missing_hp: int) -> String:
	if charm_id == LuckyCharmList.Charm.DARK_MEDAL:
		var dark_extra: Variant = _extra_damage_of(effect_resource)
		return "" if dark_extra == null else "Currently +%d extra damage" % int(dark_extra)
	if charm_id == LuckyCharmList.Charm.SPILLED_MILK:
		var milk_extra: Variant = _extra_damage_of(effect_resource)
		return "" if milk_extra == null or int(milk_extra) <= 0 else "Currently +%d extra damage" % int(milk_extra)
	if charm_id == LuckyCharmList.Charm.WALKING_UNDER_LADDER:
		return "Currently +%d extra damage" % walking_under_ladder_extra(missing_hp)
	if charm_id == LuckyCharmList.Charm.ALLIGATOR_TEETH:
		return "+%d damage while the foe has shield" % LuckyCharmParameters.ALLIGATOR_TEETH_DAMAGE_INCREMENT
	return ""


func _extra_damage_of(effect_resource: Variant) -> Variant:
	if typeof(effect_resource) != TYPE_OBJECT or not is_instance_valid(effect_resource):
		return null
	return effect_resource.get("extra_damage")


# Walking Under Ladder's extra damage as Utilities.get_damage_with_adders counts it: one for the starting increase, plus
# one for each step of missing HP beyond the first (the game adds a step while max - 21 * (steps + 1) is above HP).
func walking_under_ladder_extra(missing_hp: int) -> int:
	var steps := 0
	while LuckyCharmParameters.WALKING_UNDER_LADDER_MISSING_HEALTH_DECREMENT * (steps + 1) < missing_hp:
		steps += 1
	return LuckyCharmParameters.WALKING_UNDER_LADDER_STARTING_DAMAGE_INCREASE + steps


# The id of the card at index x of a deck (card nodes, or ids as the run state holds them). Index 0 and anything out of
# range name no card; the game's own bound lets the index equal the size, which this guards against.
func card_id_at(cards: Variant, index: Variant) -> String:
	if typeof(cards) != TYPE_ARRAY or typeof(index) != TYPE_INT:
		return ""
	var position: int = index
	if position <= 0 or position >= cards.size():
		return ""
	var card: Variant = cards[position]
	if typeof(card) == TYPE_STRING:
		return str(card)
	if typeof(card) == TYPE_OBJECT and is_instance_valid(card):
		var card_id: Variant = card.get("card_id")
		if typeof(card_id) == TYPE_STRING:
			return str(card_id)
	return ""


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


# A room slot of the current floor (MacroController.floor_rooms_array), named as the room screen names it: an event or a
# shop by its room-choice label, any other room by its own name, and an unknown room by its id.
func floor_room_view(room_id: String) -> Dictionary:
	var room: Dictionary = RoomList.ROOM_DICTIONARY.get(room_id, {})
	var label := room_id
	if room.has("event_room_choice_name"):
		label = tr(str(room["event_room_choice_name"]))
	elif room.has("name"):
		label = tr(str(room["name"]))
	return {
		"id": room_id,
		"name": label,
		"type": str(room.get("type", "")),
	}


func room_id_of(room: Variant) -> String:
	if typeof(room) != TYPE_DICTIONARY:
		return ""
	for key in RoomList.ROOM_DICTIONARY:
		if RoomList.ROOM_DICTIONARY[key] == room:
			return str(key)
	return ""


# An offer (architecture.md section 3.1, Offers): what an action on the screen would add to the run or enter.
func offer(kind: String, id: String, name: String) -> Dictionary:
	return {"kind": kind, "id": id, "name": name}


# A card offer for each card that is on screen and face up. Hidden, shrouded and face-down cards are never offered.
# cards is an Array of Card nodes, or any Variant that is not an Array (no offers).
func card_offers(cards: Variant) -> Array[Dictionary]:
	var offers: Array[Dictionary] = []
	if typeof(cards) != TYPE_ARRAY:
		return offers
	for card in cards:
		if not is_instance_valid(card) or not (card is Node) or not ("card_id" in card):
			continue
		var node := card as Node
		if not node.is_inside_tree() or node.is_queued_for_deletion() or not is_shown(card) or _is_masked(card):
			continue
		offers.append(offer("card", str(card.card_id), card.get_card_name()))
	return offers


func relic_name(relic_id: String) -> String:
	var entry: Dictionary = RelicList.relic_dictionary.get(relic_id, {})
	return tr(str(entry.get(DataAccess.NAME, relic_id)))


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


func is_card_moving(card: Variant) -> bool:
	var movement: Variant = _prop(card, "movement_handler", null)
	var tween: Variant = _prop(movement, "position_tween", null)
	return is_instance_valid(tween) and tween is Tween and (tween as Tween).is_running()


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
