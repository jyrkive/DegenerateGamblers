extends RefCounted

const EVENT_NAME := "EventShopRerollable"
const CARD_PROPERTIES := ["shop_card_1", "shop_card_2", "shop_card_3"]
const SPIN_ACTION := "spin"
const BUY_ACTION := "buy_all"
const LEAVE_ACTION := "leave"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	for property in CARD_PROPERTIES:
		var card = event.get(property)
		if is_instance_valid(card):
			options.append(views.card_view(card, false))
	if _can_spin(ctx):
		actions.append({"id": SPIN_ACTION, "label": "Spin for %d chips" % int(event.get("spin_price"))})
	if _can_buy_all(ctx):
		actions.append({"id": BUY_ACTION, "label": "Buy all three for %d chips" % int(event.get("buy_price"))})
	if views.is_usable_button(event.get("shop_finished_button")):
		actions.append({"id": LEAVE_ACTION, "label": "Leave the shop"})
	return {"prompt": "Spin, buy the lineup, or leave.", "actions": actions, "options": options}


func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var cards: Array = []
	for property in CARD_PROPERTIES:
		cards.append(event.get(property))
	return ctx["views"].card_offers(cards)


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	match action_id:
		SPIN_ACTION:
			if not _can_spin(ctx):
				return false
			event._on_SpinButton_button_pressed()
			return true
		BUY_ACTION:
			if not _can_buy_all(ctx):
				return false
			event._on_BuyButton_button_pressed()
			return true
		LEAVE_ACTION:
			if not ctx["views"].is_usable_button(event.get("shop_finished_button")):
				return false
			event._on_ShopFinishedButton_button_pressed()
			return true
		_:
			return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var ids := PackedStringArray()
	for property in CARD_PROPERTIES:
		var card = event.get(property)
		ids.append(str(card.card_id) if is_instance_valid(card) else "")
	return "chips=%d,ids=%s,ist=%d" % [int(macro.get_player_chips()), "|".join(ids), int(InteractionState.current_state)]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _can_spin(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return false
	if int(macro.get_player_chips()) < int(event.get("spin_price")):
		return false
	return ctx["views"].is_usable_button(event.get("spin_button"))


func _can_buy_all(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return false
	if int(macro.get_player_chips()) < int(event.get("buy_price")):
		return false
	return ctx["views"].is_usable_button(event.get("buy_button"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
