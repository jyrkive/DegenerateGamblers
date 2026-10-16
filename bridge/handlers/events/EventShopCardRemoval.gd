extends RefCounted

# Hosted by SimpleChoiceEvent: the three removal tiers are its choice cards.
const EVENT_NAME := "EventShopCardRemoval"
const SIMPLE_CHOICE_CARDS := "card_array"
const CARD_CLICK_METHOD := "_on_Card_clicked"
const LEAVE_METHOD := "_on_SkipEventButton_button_pressed"
const SKIP_BUTTON := "SkipEventButton"
const CHOICE_PREFIX := "event:"
const LEAVE_ACTION := "leave"
const TIER_COST_PROPERTIES := {
	"EVENT_REMOVAL_SHOP_CHOICE_ONE_NAME": "removal_one_cost",
	"EVENT_REMOVAL_SHOP_CHOICE_TWO_NAME": "removal_two_cost",
	"EVENT_REMOVAL_SHOP_CHOICE_THREE_NAME": "removal_three_cost",
}


func matches(ctx: Dictionary) -> bool:
	return _removal(ctx) != null and not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var simple = _simple_choice(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards: Array = simple.get(SIMPLE_CHOICE_CARDS)
	for index in cards.size():
		var card = cards[index]
		if not is_instance_valid(card):
			continue
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
		if _can_pick(ctx, card):
			actions.append({
				"id": CHOICE_PREFIX + str(index + 1),
				"label": "Remove a card for %d chips" % _tier_cost(ctx, card),
			})
	if _can_leave(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave the shop"})
	return {"prompt": "Pay to remove a card, or leave.", "actions": actions, "options": options}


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
