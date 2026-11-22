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
const GRAB_ACTION := "grab"
# If the removal's completion signal never arrives, the pending pick is released after this many idle frames.
const DECK_IDLE_FALLBACK_FRAMES := 30

var _pending_removal_id := 0
var _idle_frames := 0


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Choice cards are dealt in and the state becomes PLAYING on the first card (EventSofaSleeper.gd:153). The event is not
# ready from a remove pick until its removal animation has ended.
func is_ready(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null or InteractionState.current_state != InteractionState.States.PLAYING or _choice_cards(event).size() == 0:
		return false
	return _pending_removal_id != event.get_instance_id()


func event_node(ctx: Dictionary) -> Variant:
	return _event(ctx)


# Leave always exits: the game shows a dialogue, then tweens the cards away and emits event_completed while the state
# stays PLAYING, so the bridge must not settle on the event again after it (Bridge.gd _ended_events).
func ends_event(action_id: String) -> bool:
	return action_id == LEAVE_ACTION


# Fallback for a missing card_remove_animation_completed: a pending pick is released once the deck has been quiet for
# DECK_IDLE_FALLBACK_FRAMES consecutive frames after the pick. The returned note is logged by the bridge.
func tick(ctx: Dictionary) -> String:
	if _pending_removal_id == 0:
		return ""
	_idle_frames = _idle_frames + 1 if bool(ctx["deck_quiet"]) else 0
	if _idle_frames < DECK_IDLE_FALLBACK_FRAMES:
		return ""
	_pending_removal_id = 0
	_idle_frames = 0
	return "EventSofaSleeper: no card_remove_animation_completed after %d idle frames; pending pick released" % DECK_IDLE_FALLBACK_FRAMES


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


# The grab card is the one the player keeps: it is the offer. Wallet and remove give no card.
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	var views = ctx["views"]
	var found: Array[Dictionary] = []
	if event == null:
		return found
	for card in _choice_cards(event):
		if is_instance_valid(card) and _action_for(card) == GRAB_ACTION and _is_offered(ctx, card):
			found.append_array(views.card_offers([card]))
	return found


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
			if action_id == REMOVE_ACTION:
				_await_removal_pick(ctx["macro"], event, event.get("choice_controller"))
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


func _await_removal_pick(macro, event, controller) -> void:
	if not is_instance_valid(controller):
		return
	var on_pick := Callable(self, "_on_removal_picked").bind(macro, event.get_instance_id())
	if not controller.choice_made_with_origin.is_connected(on_pick):
		controller.choice_made_with_origin.connect(on_pick, CONNECT_ONE_SHOT)


func _on_removal_picked(_origin, _choices, _choice_index, macro, event_id: int) -> void:
	_pending_removal_id = event_id
	_idle_frames = 0
	if not macro.card_remove_animation_completed.is_connected(_on_removal_finished):
		macro.card_remove_animation_completed.connect(_on_removal_finished, CONNECT_ONE_SHOT)


func _on_removal_finished() -> void:
	_pending_removal_id = 0


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
