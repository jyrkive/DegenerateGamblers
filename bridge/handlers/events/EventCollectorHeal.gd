extends RefCounted

const EVENT_NAME := "EventCollectorHeal"
const CLICK_METHOD := "on_Card_clicked"
const BURN_ACTION := "burn"
const SKIP_ACTION := "skip"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Trade cards are dealt in one at a time and only the current one is clickable (EventCollectorHeal.gd:26-80, 180-190).
# The skip button is disabled as soon as a burn or the skip starts, so it is the gate for every action.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and _can_skip(ctx)


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var trade_cards := _trade_cards(ctx)
	var clickable = _clickable_card(ctx)
	for card in trade_cards:
		if not is_instance_valid(card):
			continue
		var option_name := _deck_card_name(ctx, trade_cards.find(card))
		options.append({"name": option_name, "text": views.plain_text(views.card_description(card))})
	if clickable != null and _can_skip(ctx):
		var clickable_name := _deck_card_name(ctx, trade_cards.find(clickable))
		actions.append({
			"id": BURN_ACTION,
			"label": "Burn %s to heal %d HP" % [clickable_name, int(event.get("heal_amount"))],
		})
	if _can_skip(ctx):
		actions.append({"id": SKIP_ACTION, "label": "Skip"})
	return {"prompt": "Choose a card to burn for healing. Each one heals more.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == BURN_ACTION:
		var card = _clickable_card(ctx)
		if card == null or not _can_skip(ctx):
			return false
		card.card_clicked.emit()
		return true
	if action_id == SKIP_ACTION and _can_skip(ctx):
		event._on_SkipRewardButton_button_pressed()
		return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	return "chips=%d,deck=%d,heal=%d,burnable=%s,skip=%s,ist=%d" % [
		int(macro.get_player_chips()),
		(macro.player_deck as Array).size(),
		int(event.get("heal_amount")),
		str(_clickable_card(ctx) != null),
		str(_can_skip(ctx)),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# The current trade card, only while its click handler is still connected (it is disconnected while burning).
func _clickable_card(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	var card = event.get("currently_clickable_card") if event != null else null
	if not is_instance_valid(card) or not ctx["views"].is_shown(card):
		return null
	if not ctx["views"].is_connected_to(card, "card_clicked", event, CLICK_METHOD):
		return null
	return card


func _can_skip(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return event != null and ctx["views"].is_usable_button(event.get("skip_reward_button"))


func _trade_cards(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	var trade = event.get_node_or_null("TradeCards") if event != null else null
	if trade == null:
		return []
	var cards: Array = []
	for card in trade.get_children():
		if is_instance_valid(card) and ctx["views"].is_shown(card):
			cards.append(card)
	return cards


# The trade card at position i offers the player's deck card player_deck_card_indexes[i] (EventCollectorHeal.gd:79).
func _deck_card_name(ctx: Dictionary, position: int) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var indexes: Array = event.get("player_deck_card_indexes")
	if position < 0 or position >= indexes.size():
		return "a deck card"
	var deck_index := int(indexes[position])
	if deck_index < 0 or deck_index >= (macro.player_deck as Array).size():
		return "a deck card"
	var view: Dictionary = ctx["views"].card_view_from_id(str(macro.player_deck[deck_index]), false, null)
	return str(view["name"])


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
