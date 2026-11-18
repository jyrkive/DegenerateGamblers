extends RefCounted

const EVENT_NAME := "EventTradeOffer"
const LEAVE_ACTION := "leave"
const SWAP_PREFIX := "swap:"
# Each trade column: its swap button, the player's card (face up) and the Collector's card (EventTradeOffer.gd:158-210).
const SWAPS := [
	{"index": "1", "button": "SwapButton1", "method": "_on_SwapButton1_pressed", "player": "PlayerTradeCards/Card4", "collector": "OpponentTradeCards/Card"},
	{"index": "2", "button": "SwapButton2", "method": "_on_SwapButton2_pressed", "player": "PlayerTradeCards/Card5", "collector": "OpponentTradeCards/Card2"},
	{"index": "3", "button": "SwapButton3", "method": "_on_SwapButton3_pressed", "player": "PlayerTradeCards/Card6", "collector": "OpponentTradeCards/Card3"},
]


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The decision is ready only once the deal is over and no swap is still running. The game slides each swap button in
# after the six cards and plays its `bounce_swap` animation when it lands. A pressed swap plays the button's animation
# for 0.7 s before the player's card moves, then the deck animation (which the bridge waits on) changes the deck.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty() and _dealt(ctx) and not _swap_in_flight(ctx) and not _cards_moving(ctx)


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	for swap in SWAPS:
		var player = _node(ctx, swap["player"])
		var collector = _node(ctx, swap["collector"])
		if not views.is_shown(player) or not views.is_shown(collector):
			continue
		var player_name := _card_name(ctx, player)
		var collector_name := _card_name(ctx, collector)
		var option := {
			"name": "Column %s" % swap["index"],
			"text": "You give %s and receive %s." % [player_name, collector_name],
		}
		# The option carries the card it gives the player (the Collector's), when that card is face up.
		var received: Dictionary = views.card_view(collector, false)
		if not received.has("hidden"):
			option["cards"] = [received]
		options.append(option)
	return {"prompt": "Trade cards with the Collector, or leave.", "actions": _legal_actions(ctx), "options": options}


# The Collector's cards on screen are the offers.
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var collector = event.get("opponent_trade_cards")
	if not is_instance_valid(collector):
		return []
	return ctx["views"].card_offers(collector.get_children())


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == LEAVE_ACTION:
		if not _leave_legal(ctx):
			return false
		event._on_SkipRewardButton_button_pressed()
		return true
	if action_id.begins_with(SWAP_PREFIX):
		for swap in SWAPS:
			if action_id == SWAP_PREFIX + swap["index"] and _swap_legal(ctx, swap):
				event.get_node(swap["button"]).pressed.emit()
				return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var ids := PackedStringArray()
	for action in _legal_actions(ctx):
		ids.append(str(action["id"]))
	return "chips=%d,deck=%d,collector_extra=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		(macro.player_deck as Array).size(),
		(macro.collector_extra_cards as Array).size(),
		",".join(ids),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	for swap in SWAPS:
		if _swap_legal(ctx, swap):
			actions.append({"id": SWAP_PREFIX + swap["index"], "label": "Trade column %s" % swap["index"]})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


# A swap is legal while its button is still connected (it disconnects itself on press), shown and not disabled,
# and both cards of the column are still on screen.
func _swap_legal(ctx: Dictionary, swap: Dictionary) -> bool:
	var event = _event(ctx)
	var views = ctx["views"]
	var button = _node(ctx, swap["button"])
	if not views.is_usable_button(button) or not views.is_connected_to(button, "pressed", event, swap["method"]):
		return false
	return views.is_shown(_node(ctx, swap["player"])) and views.is_shown(_node(ctx, swap["collector"]))


func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipRewardButton"))


# Every existing swap has either been used (its press was disconnected) or has slid in and played bounce_swap.
func _dealt(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	for swap in SWAPS:
		var button = _node(ctx, swap["button"])
		if not is_instance_valid(button) or button.is_queued_for_deletion():
			continue
		if not ctx["views"].is_connected_to(button, "pressed", event, swap["method"]):
			continue
		var sprite = ctx["views"].valid_object(button, "button_sprite")
		if not ctx["views"].is_shown(button) or sprite == null or str(sprite.get("animation")) != "bounce_swap":
			return false
	return true


# A swap was pressed (its button disconnected) while its player's card is still on screen.
func _swap_in_flight(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	for swap in SWAPS:
		var button = _node(ctx, swap["button"])
		if not is_instance_valid(button) or button.is_queued_for_deletion():
			continue
		if not ctx["views"].is_connected_to(button, "pressed", event, swap["method"]) and ctx["views"].is_shown(_node(ctx, swap["player"])):
			return true
	return false


# A trade card of any column that is still sliding in or out.
func _cards_moving(ctx: Dictionary) -> bool:
	var views = ctx["views"]
	for swap in SWAPS:
		if views.is_card_moving(_node(ctx, swap["player"])) or views.is_card_moving(_node(ctx, swap["collector"])):
			return true
	return false


func _card_name(ctx: Dictionary, card) -> String:
	var view: Dictionary = ctx["views"].card_view_from_id(str(card.card_id), false, null)
	return str(view["name"])


func _node(ctx: Dictionary, path: String) -> Variant:
	var event = _event(ctx)
	return event.get_node_or_null(path) if event != null else null


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
