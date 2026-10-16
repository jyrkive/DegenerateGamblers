extends RefCounted

const EVENT_NAME := "EventSofaSleeper"
const CLICK_METHOD := "_on_Card_clicked"
const LEAVE_ACTION := "leave"
# Choice cards by their game name (EventSofaSleeper.gd choice_dictionary). Actions are keyed by name, not by position.
const CHOICE_ACTIONS := {
	"EVENT_SOFA_SLEEPER_CHOICE_ONE_NAME": "grab",
	"EVENT_SOFA_SLEEPER_CHOICE_THREE_NAME": "remove",
	"EVENT_SOFA_SLEEPER_CHOICE_TWO_NAME": "wallet",
}
const REMOVE_ACTION := "remove"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Choice cards are dealt in and the state becomes PLAYING on the first card (EventSofaSleeper.gd:153).
func is_ready(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return InteractionState.current_state == InteractionState.States.PLAYING and event != null and (_choice_cards(event)).size() > 0


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	for card in _choice_cards(event):
		if not is_instance_valid(card):
			continue
		var action_id := _action_for(card)
		if action_id == "":
			continue
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
		if _is_offered(ctx, card):
			actions.append({"id": action_id, "label": "Choose " + card.get_card_name()})
	if views.is_usable_button(event.get("leave_button")):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	var prompt := "Choose a card. Chance to wake: %s%%." % str(event.get("chance_to_wake_display"))
	return {"prompt": prompt, "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == LEAVE_ACTION:
		if not ctx["views"].is_usable_button(event.get("leave_button")):
			return false
		event._on_LeaveButton_button_pressed()
		return true
	for card in _choice_cards(event):
		if is_instance_valid(card) and _action_for(card) == action_id and _is_offered(ctx, card):
			card.card_clicked.emit()
			return true
	return false


# The wake chance, deck size and chips are in the key so that every pick changes the fingerprint.
func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	return "chips=%d,deck=%d,wake=%s,damage=%s,ist=%d" % [
		int(macro.get_player_chips()),
		(macro.player_deck as Array).size(),
		str(event.get("chance_to_wake_display")),
		str(bool(event.get("fail_damage_dealt"))),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _action_for(card) -> String:
	return str(CHOICE_ACTIONS.get(str(card.card_name), ""))


# A card is offered when it is shown and still wired to the event's click handler. Remove needs a deck card, as
# the game's own choice does (EventSofaSleeper.gd:265-272).
func _is_offered(ctx: Dictionary, card) -> bool:
	var event = _event(ctx)
	var views = ctx["views"]
	if not views.is_shown(card) or not views.is_connected_to(card, "card_clicked", event, CLICK_METHOD):
		return false
	if _action_for(card) == REMOVE_ACTION:
		return (ctx["macro"].player_deck as Array).size() > 0
	return true


# The choice cards are a local in the game's _ready() (EventSofaSleeper.gd:91), so they are found in the scene tree.
func _choice_cards(event) -> Array:
	return event.find_children("*", "Card", true, false)


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
