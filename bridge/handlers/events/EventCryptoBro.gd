extends RefCounted

const EVENT_NAME := "EventCryptoBro"
const BUY_METHOD := "_on_Card_clicked"
const BUY_ACTION := "buy"
const SELL_ACTION := "sell"
const SKIP_ACTION := "skip"
const TICK_TIMER := "tick_timer"
# The chart stops once the coin sprite reaches this x (EventCryptoBro.gd:127-214, end of the chart).
const CHART_END_X := 429.0

# Tick history is recorded by a timeout connection made after the game's own tick handler, so each entry holds the
# value the game has just computed. Live values are realtime only and stay out of the settled fingerprint.
var _tick_event_id := 0
var _tick_source: Variant = null
var _last_value := 0
var _history: Array = []


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Ready when buy, sell or skip is legal. While the chart runs with nothing to do the decision is empty, so the bridge
# stays busy until the next change.
func is_ready(ctx: Dictionary) -> bool:
	return not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	if event == null:
		return {"prompt": "", "actions": [], "options": []}
	_track_ticks(event)
	return {
		"prompt": _prompt(event),
		"actions": _legal_actions(ctx),
		"options": [],
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == BUY_ACTION:
		var card = _buy_card(ctx)
		if not _buy_legal(ctx, card):
			return false
		card.card_clicked.emit()
		return true
	if action_id == SELL_ACTION:
		if not _sell_legal(ctx):
			return false
		_sell_button(event).interact_with_button()
		return true
	if action_id == SKIP_ACTION:
		if not _skip_legal(ctx):
			return false
		event._on_SkipEventButton_button_pressed()
		return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var legal := PackedStringArray()
	for action in _legal_actions(ctx):
		legal.append(str(action["id"]))
	return "chips=%d,cost=%d,bought=%d,sold=%d,canSell=%d,buyOffered=%d,skip=%d,dialogue=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("chipcoin_cost")),
		int(_bought(event)),
		int(bool(event.get("coin_sold"))),
		int(_sell_legal(ctx)),
		int(_buy_legal(ctx, _buy_card(ctx))),
		int(_skip_legal(ctx)),
		int(_dialogue_showing(ctx)),
		",".join(legal),
		int(InteractionState.current_state),
	]


# Real-time shape: elapsedMs is the game time since the buy (0 before it), the live price and sale fields go in values,
# and the per-tick history sits at the top level. highestValue and soldValue are shown only after the sale.
func realtime(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var timer = event.get(TICK_TIMER)
	var wait := 0.2
	var running := false
	var seconds_to_next: Variant = null
	if timer != null and is_instance_valid(timer):
		wait = float(timer.wait_time)
		running = not timer.is_stopped()
		if running:
			seconds_to_next = snapped(float(timer.time_left), 0.01)
	var bought := _bought(event)
	var elapsed := 0.0
	if bought:
		elapsed = float(event.get("tick_count")) * wait
		if running:
			elapsed += wait - float(timer.time_left)
	var sprite = event.get("coin_sprite")
	var chart_ended: bool = sprite != null and is_instance_valid(sprite) and sprite.position.x >= CHART_END_X
	var sold := bool(event.get("coin_sold"))
	var sold_value: Variant = null
	var highest: Variant = null
	if sold:
		sold_value = int(event.get("sold_value"))
		highest = int(event.get("highest_value"))
	return {
		"elapsedMs": int(round(elapsed * 1000.0)),
		"values": {
			"currentValue": int(event.get("current_value")),
			"tickCount": int(event.get("tick_count")),
			"chipcoinCost": int(event.get("chipcoin_cost")),
			"bought": bought,
			"sold": sold,
			"canSell": _sell_legal(ctx),
			"chartEnded": chart_ended,
			"secondsToNextTick": seconds_to_next,
			"soldValue": sold_value,
			"highestValue": highest,
		},
		"history": _history.duplicate(true),
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	if _buy_legal(ctx, _buy_card(ctx)):
		actions.append({"id": BUY_ACTION, "label": "Buy a coin (%d chips)" % int(event.get("chipcoin_cost"))})
	if _sell_legal(ctx):
		actions.append({"id": SELL_ACTION, "label": "Sell for %d chips" % int(event.get("current_value"))})
	if _skip_legal(ctx):
		actions.append({"id": SKIP_ACTION, "label": "Skip"})
	return actions


# The buy card is the child whose card_clicked is wired to the game's handler. It is hidden on the buy, but its wiring
# stays, so bought is read from the sale state instead (EventCryptoBro.gd:82-96).
func _buy_card(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	for child in event.get_children():
		if child.has_signal("card_clicked") and ctx["views"].is_connected_to(child, "card_clicked", event, BUY_METHOD):
			return child
	return null


func _buy_legal(ctx: Dictionary, card) -> bool:
	var event = _event(ctx)
	if card == null or not is_instance_valid(card) or not _is_playing():
		return false
	if not ctx["views"].is_shown(card) or _bought(event):
		return false
	if int(ctx["macro"].get_player_chips()) < int(event.get("chipcoin_cost")):
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", event, BUY_METHOD)


# Bought means the coin is held: the sell button is armed, or the coin has been sold already (EventCryptoBro.gd:92, 226).
func _bought(event) -> bool:
	if bool(event.get("coin_sold")):
		return true
	var button = _sell_button(event)
	return button != null and bool(button.get("can_be_pressed"))


# Sell is gated on PLAYING in the bridge, because the button itself does not check the interaction state.
func _sell_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if not _is_playing() or bool(event.get("coin_sold")):
		return false
	var button = _sell_button(event)
	return button != null and bool(button.get("can_be_pressed"))


func _skip_legal(ctx: Dictionary) -> bool:
	return _is_playing() and ctx["views"].is_usable_button(_event(ctx).get("skip_event_button"))


func _sell_button(event) -> Variant:
	var button = event.get("sell_anim_button")
	if button == null or not is_instance_valid(button):
		return null
	return button


# Record each tick once per event instance. Connected here, so it runs after the game's own TickTimer handler.
func _track_ticks(event) -> void:
	if event.get_instance_id() != _tick_event_id:
		_tick_event_id = event.get_instance_id()
		_tick_source = event
		_last_value = int(event.get("chipcoin_cost"))
		_history = []
	var timer = event.get(TICK_TIMER)
	if timer != null and is_instance_valid(timer) and not timer.timeout.is_connected(_record_tick):
		timer.timeout.connect(_record_tick)


func _record_tick() -> void:
	if not is_instance_valid(_tick_source):
		return
	var event = _tick_source
	var value := int(event.get("current_value"))
	var direction := "flat"
	if value > _last_value:
		direction = "up"
	elif value < _last_value:
		direction = "down"
	_history.append({"tick": int(event.get("tick_count")), "value": value, "direction": direction})
	_last_value = value


func _prompt(event) -> String:
	if _bought(event):
		return "Crypto Bro: the coin price moves every tick. Sell it whenever you want."
	return "Crypto Bro: buy a coin for %d chips, then sell it when the price suits you." % int(event.get("chipcoin_cost"))


func _dialogue_showing(ctx: Dictionary) -> bool:
	var manager: Variant = ctx["views"].valid_object(ctx["macro"], "dialogue_manager")
	return manager != null and bool(manager.get("showing_dialogue"))


func _is_playing() -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
