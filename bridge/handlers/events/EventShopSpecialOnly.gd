extends RefCounted

const EVENT_NAME := "EventShopSpecialOnly"
const CARD_ARRAY := "card_array"
const CARD_CLICK_METHOD := "_on_Card_clicked"
const LEAVE_METHOD := "_on_SkipEventButton_button_pressed"
const BUY_PREFIX := "buy:"
const LEAVE_ACTION := "leave"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The cards are shown and wired at frame 14 of the intro, after the dialogue clear may already have set PLAYING.
# Affordability is not part of readiness: an unaffordable card is simply not offered.
func is_ready(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null or InteractionState.current_state != InteractionState.States.PLAYING or event.get("ending_event"):
		return false
	var shop_cards: Node2D = event.get("shop_cards")
	if not is_instance_valid(shop_cards) or not shop_cards.visible:
		return false
	for card in event.get(CARD_ARRAY):
		if is_instance_valid(card) and not card.is_queued_for_deletion() and not ctx["views"].is_connected_to(card, "card_clicked", event, CARD_CLICK_METHOD):
			return false
	return true


func event_node(ctx: Dictionary) -> Variant:
	return _event(ctx)


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var price := int(event.get("shop_card_price"))
	var cards: Array = event.get(CARD_ARRAY)
	# An invalid card is no option, so the card's place is not the option's position. optionActions gives each option's pick.
	var option_actions: Array = []
	for index in cards.size():
		var card = cards[index]
		if not is_instance_valid(card):
			continue
		options.append(views.card_view(card, false))
		var option_action: Variant = null
		if _can_buy(ctx, index):
			option_action = BUY_PREFIX + str(index)
			actions.append({"id": option_action, "label": "Buy %s for %d chips" % [card.get_card_name(), price]})
		option_actions.append(option_action)
	if views.is_usable_button(event.get("shop_finished_button")):
		actions.append({"id": LEAVE_ACTION, "label": "Leave the shop"})
	return {"prompt": "Buy a card or leave.", "actions": actions, "options": options, "optionActions": option_actions}


func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	return ctx["views"].card_offers(event.get(CARD_ARRAY))


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == LEAVE_ACTION and ctx["views"].is_usable_button(event.get("shop_finished_button")):
		event.call(LEAVE_METHOD)
		return true
	if not action_id.begins_with(BUY_PREFIX):
		return false
	var index := action_id.trim_prefix(BUY_PREFIX).to_int()
	if not _can_buy(ctx, index):
		return false
	event.get(CARD_ARRAY)[index].card_clicked.emit()
	return true


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	return "chips=%d,price=%d,left=%d,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("shop_card_price")),
		(event.get(CARD_ARRAY) as Array).size(),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# A card is buyable when the game's click handler is connected and the player can pay the price.
func _can_buy(ctx: Dictionary, index: int) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return false
	var cards: Array = event.get(CARD_ARRAY)
	if index < 0 or index >= cards.size():
		return false
	var card = cards[index]
	var views = ctx["views"]
	if not is_instance_valid(card) or not views.is_shown(card) or card.is_queued_for_deletion():
		return false
	if not views.is_connected_to(card, "card_clicked", event, CARD_CLICK_METHOD):
		return false
	return int(macro.get_player_chips()) >= int(event.get("shop_card_price"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
