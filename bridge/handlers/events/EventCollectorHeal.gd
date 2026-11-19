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
		if not _is_live_card(card):
			continue
		var option: Dictionary = {
			"name": _trade_card_name(card),
			"text": views.plain_text(views.card_description(card)),
		}
		# The option carries the card that burning it removes, so the agent can read its id from the deck it knows.
		# The trade card is a copy of that deck card, so its live x value and card value are passed on.
		var card_id := _trade_card_id(card)
		if not card_id.is_empty():
			option["cards"] = [views.card_view_from_id(card_id, bool(card.get("is_foil")), card.get("x_value"), card.get("card_value"))]
		options.append(option)
	if clickable != null and _can_skip(ctx):
		var clickable_name := _trade_card_name(clickable)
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


# The name of the card the trade card offers. The game copies the deck card into the trade card
# (Utilities.initialise_copy_of_instanced_card calls set_card_id, EventCollectorHeal.gd:80) and only afterwards
# overwrites card_id with the "175" placeholder (EventCollectorHeal.gd:95), so the name stays the real card's.
# The name must come from the node and not from the run deck: the deck shrinks with every burn
# (MacroController.logically_remove_card_from_deck, MacroController.gd:1378) while player_deck_card_indexes keeps
# pointing at the positions the deck had when the event started, so a deck lookup names the wrong card from the
# second burn on. This is the name the game shows for the card (HoverController.gd:60).
func _trade_card_name(card) -> String:
	if not _is_live_card(card):
		return "a deck card"
	var card_name: String = card.get_card_name()
	if card_name.is_empty():
		return "a deck card"
	return card_name


# The real card's id. card_id is the "175" placeholder the game writes over it (EventCollectorHeal.gd:95), but
# original_card_id keeps the id the copy was made from (Card.set_card_id only sets it when it is still empty,
# Card.gd:128-130).
func _trade_card_id(card) -> String:
	if not _is_live_card(card):
		return ""
	var original_id: Variant = card.get("original_card_id")
	if typeof(original_id) != TYPE_STRING:
		return ""
	return str(original_id)


# A card node that can still be read: valid, in the tree, not on its way out, and a Card.
func _is_live_card(card) -> bool:
	if not is_instance_valid(card) or not (card is Card):
		return false
	var node := card as Node
	return node.is_inside_tree() and not node.is_queued_for_deletion()


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
