extends RefCounted

const EVENT_NAME := "EventCardPrinter"
const CLICK_METHOD := "_on_Card_clicked"
const MISPRINTED_CARD_ID := "259"
const THROWING_CARD_ID := "262"
# Choice cards by their game name (EventCardPrinter.gd choice_dictionary). Actions are keyed by name.
const CHOICE_ACTIONS := {
	"EVENT_CARD_PRINTER_CHOICE_ONE_NAME": "print",
	"EVENT_CARD_PRINTER_CHOICE_TWO_NAME": "damage",
}


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The two choice cards are dealt in and the state becomes PLAYING after the deal (EventCardPrinter.gd:84).
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _offered_cards(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	for card in _choice_cards(ctx):
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
	for card in _offered_cards(ctx):
		var action_id := _action_for(card)
		actions.append({"id": action_id, "label": "Choose " + card.get_card_name()})
	return {"prompt": "Choose one option.", "actions": actions, "options": options}


# The printer's two fixed cards, while the choices can still be picked: the Misprinted Card (print) and the Throwing
# Card (damage). The random cards that print offers are not named.
func offers(ctx: Dictionary) -> Array:
	var views = ctx["views"]
	var found: Array[Dictionary] = []
	if _offered_cards(ctx).is_empty():
		return found
	for card_id in [MISPRINTED_CARD_ID, THROWING_CARD_ID]:
		var view: Dictionary = views.card_view_from_id(card_id, false, null)
		found.append(views.offer("card", card_id, str(view["name"])))
	return found


func perform(ctx: Dictionary, action_id: String) -> bool:
	for card in _offered_cards(ctx):
		if _action_for(card) == action_id:
			card.card_clicked.emit()
			return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var offered := PackedStringArray()
	for card in _offered_cards(ctx):
		offered.append(_action_for(card))
	return "chips=%d,deck=%d,hp=%d,offered=%s,ist=%d" % [
		int(macro.get_player_chips()),
		(macro.player_deck as Array).size(),
		int(macro.get_player_hitpoints()),
		",".join(offered),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _action_for(card) -> String:
	return str(CHOICE_ACTIONS.get(str(card.card_name), ""))


# The choice cards that are still shown and wired to the event's click handler.
func _offered_cards(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	var views = ctx["views"]
	var offered: Array = []
	for card in _choice_cards(ctx):
		if views.is_shown(card) and views.is_connected_to(card, "card_clicked", event, CLICK_METHOD):
			offered.append(card)
	return offered


func _choice_cards(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var cards: Array = []
	for card in event.find_children("*", "Card", false, false):
		if _action_for(card) != "":
			cards.append(card)
	return cards


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
