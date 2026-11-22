extends RefCounted

# Hosted by SimpleChoiceEvent: the three removal tiers are its choice cards.
const EVENT_NAME := "EventShopCardRemoval"
const SIMPLE_CHOICE_CARDS := "card_array"
const CARD_CLICK_METHOD := "_on_Card_clicked"
const LEAVE_METHOD := "_on_SkipEventButton_button_pressed"
const SKIP_BUTTON := "SkipEventButton"
const CHOICE_CONTROLLER := "ChoiceController"
const CHOICE_PREFIX := "event:"
const LEAVE_ACTION := "leave"
const TIER_COST_PROPERTIES := {
	"EVENT_REMOVAL_SHOP_CHOICE_ONE_NAME": "removal_one_cost",
	"EVENT_REMOVAL_SHOP_CHOICE_TWO_NAME": "removal_two_cost",
	"EVENT_REMOVAL_SHOP_CHOICE_THREE_NAME": "removal_three_cost",
}


# If the removal's completion signal never arrives, the pending pick is released after this many idle frames.
const DECK_IDLE_FALLBACK_FRAMES := 30

var _pending_removal_id := 0
var _idle_frames := 0


func matches(ctx: Dictionary) -> bool:
	return _removal(ctx) != null and not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(ctx: Dictionary) -> bool:
	var removal = _removal(ctx)
	if removal == null or InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	return not _removal_pending(removal) and not _leave_disabled(removal)


func event_node(ctx: Dictionary) -> Variant:
	return _removal(ctx)


func ends_event(action_id: String) -> bool:
	return action_id == LEAVE_ACTION


# Fallback for a missing card_remove_animation_completed: a pending pick is released once the deck has been idle
# for DECK_IDLE_FALLBACK_FRAMES consecutive quiet frames (idle, PLAYING, no dialogue) after the pick. The note is logged by the bridge.
func tick(ctx: Dictionary) -> String:
	if _pending_removal_id == 0:
		return ""
	_idle_frames = _idle_frames + 1 if bool(ctx["deck_quiet"]) else 0
	if _idle_frames < DECK_IDLE_FALLBACK_FRAMES:
		return ""
	_pending_removal_id = 0
	_idle_frames = 0
	return "EventShopCardRemoval: no card_remove_animation_completed after %d idle frames; pending pick released" % DECK_IDLE_FALLBACK_FRAMES


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var simple = _simple_choice(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards: Array = simple.get(SIMPLE_CHOICE_CARDS)
	# An invalid card is no option, so the card's place is not the option's position. optionActions gives each option's pick.
	var option_actions: Array = []
	for index in cards.size():
		var card = cards[index]
		if not is_instance_valid(card):
			continue
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
		var option_action: Variant = null
		if _can_pick(ctx, card):
			option_action = CHOICE_PREFIX + str(index + 1)
			actions.append({
				"id": option_action,
				"label": "Remove a card for %d chips" % _tier_cost(ctx, card),
			})
		option_actions.append(option_action)
	if _can_leave(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave the shop"})
	return {"prompt": "Pay to remove a card, or leave.", "actions": actions, "options": options, "optionActions": option_actions}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var removal = _removal(ctx)
	if removal == null:
		return false
	if action_id == LEAVE_ACTION:
		if not _can_leave(ctx):
			return false
		removal.call(LEAVE_METHOD)
		return true
	if not action_id.begins_with(CHOICE_PREFIX):
		return false
	var cards: Array = _simple_choice(ctx).get(SIMPLE_CHOICE_CARDS)
	var position := action_id.trim_prefix(CHOICE_PREFIX).to_int() - 1
	if position < 0 or position >= cards.size():
		return false
	var card = cards[position]
	if not _can_pick(ctx, card):
		return false
	_await_removal_pick(ctx["macro"], removal, removal.get_node_or_null(CHOICE_CONTROLLER))
	card.card_clicked.emit()
	return true


func fingerprint(ctx: Dictionary) -> String:
	var macro = ctx["macro"]
	var simple = _simple_choice(ctx)
	if macro == null or simple == null:
		return ""
	var locked := 0
	for card in simple.get(SIMPLE_CHOICE_CARDS):
		if is_instance_valid(card) and bool(card.card_locked):
			locked += 1
	return "chips=%d,deck=%d,locked=%d,ist=%d" % [
		int(macro.get_player_chips()),
		(macro.get("player_deck") as Array).size(),
		locked,
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# Mirrors the game's _on_Card_clicked: an unlocked tier, enough chips, and a non-empty deck.
func _can_pick(ctx: Dictionary, card: Variant) -> bool:
	var macro = ctx["macro"]
	var removal = _removal(ctx)
	if macro == null or removal == null or not is_instance_valid(card):
		return false
	if bool(card.card_locked) or not ctx["views"].is_connected_to(card, "card_clicked", removal, CARD_CLICK_METHOD):
		return false
	if (macro.get("player_deck") as Array).is_empty():
		return false
	return int(macro.get_player_chips()) >= _tier_cost(ctx, card)


func _can_leave(ctx: Dictionary) -> bool:
	var removal = _removal(ctx)
	if removal == null:
		return false
	return ctx["views"].is_usable_button(removal.get_node_or_null(SKIP_BUTTON))


func _tier_cost(ctx: Dictionary, card: Variant) -> int:
	var removal = _removal(ctx)
	var property := str(TIER_COST_PROPERTIES.get(str(card.card_name), ""))
	if removal == null or property.is_empty():
		return 0
	return int(removal.get(property))


func _is_blocking_state() -> bool:
	var state := InteractionState.current_state
	return state == InteractionState.States.CHOOSING or state == InteractionState.States.PREVIEWING or state == InteractionState.States.PEEKING


func _simple_choice(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	for child in macro.get_children():
		if child.is_in_group("events") and child.get(SIMPLE_CHOICE_CARDS) is Array:
			if ctx["observer"].find_child_scene(child, EVENT_NAME) != null:
				return child
	return null


func _removal(ctx: Dictionary) -> Variant:
	var simple = _simple_choice(ctx)
	if simple == null:
		return null
	return ctx["observer"].find_child_scene(simple, EVENT_NAME)


func _leave_disabled(removal) -> bool:
	var button = removal.get_node_or_null(SKIP_BUTTON)
	return not is_instance_valid(button) or bool(button.get("is_disabled"))


func _removal_pending(removal) -> bool:
	return _pending_removal_id == removal.get_instance_id()


# The pick in the event's ChoiceController starts the removal, which changes the deck until its animation ends.
func _await_removal_pick(macro, removal, controller) -> void:
	if not is_instance_valid(controller):
		return
	var on_pick := Callable(self, "_on_removal_picked").bind(macro, removal.get_instance_id())
	if not controller.choice_made_with_origin.is_connected(on_pick):
		controller.choice_made_with_origin.connect(on_pick, CONNECT_ONE_SHOT)


func _on_removal_picked(_origin, _choices, _choice_index, macro, removal_id: int) -> void:
	_pending_removal_id = removal_id
	_idle_frames = 0
	if not macro.card_remove_animation_completed.is_connected(_on_removal_finished):
		macro.card_remove_animation_completed.connect(_on_removal_finished, CONNECT_ONE_SHOT)


func _on_removal_finished() -> void:
	_pending_removal_id = 0
