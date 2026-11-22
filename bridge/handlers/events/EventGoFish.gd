extends RefCounted

const EVENT_NAME := "EventGoFish"
const ASK_METHOD := "_on_Card_clicked"
const ASK_PREFIX := "ask:"
const LEAVE_ACTION := "leave"
# If the add animation's completion signal never arrives, the ask is released after this many idle frames.
const DECK_IDLE_FALLBACK_FRAMES := 30

var _pending_add_id := 0
var _idle_frames := 0


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Asks are offered while PLAYING with no dialogue up. The opening deal is complete once the hand and the opponent's
# hand are full and the skip button is shown (EventGoFish.gd:256-263).
# An ask adds a card to the deck only once its add animation has ended, so the event is not ready until then.
func is_ready(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null or _pending_add_id == event.get_instance_id() or _leave_disabled(event):
		return false
	return not _legal_actions(ctx).is_empty()


func event_node(ctx: Dictionary) -> Variant:
	return _event(ctx)


func ends_event(action_id: String) -> bool:
	return action_id == LEAVE_ACTION


# Fallback for a missing card_add_animation_completed: an ask is released once the deck has been quiet for
# DECK_IDLE_FALLBACK_FRAMES consecutive quiet frames (idle, PLAYING, no dialogue) after the perform. The note is logged by the bridge.
func tick(ctx: Dictionary) -> String:
	if _pending_add_id == 0:
		return ""
	_idle_frames = _idle_frames + 1 if bool(ctx["deck_quiet"]) else 0
	if _idle_frames < DECK_IDLE_FALLBACK_FRAMES:
		return ""
	_pending_add_id = 0
	_idle_frames = 0
	return "EventGoFish: no card_add_animation_completed after %d idle frames; pending ask released" % DECK_IDLE_FALLBACK_FRAMES


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	# An invalid hand card is no option, so the hand index is not the option's position. optionActions gives each option's pick.
	var option_actions: Array = []
	var hand: Array = event.get("player_cards")
	for index in hand.size():
		var card = hand[index]
		if is_instance_valid(card):
			options.append({"name": "Hand %d: %s" % [index + 1, views.plain_text(str(card.get_card_name()))], "text": "Ask the opponent for this card."})
			var option_action: Variant = null
			if _ask_legal(ctx, card):
				option_action = ASK_PREFIX + str(index)
			option_actions.append(option_action)
	return {
		"prompt": "Go Fish: ask the opponent for a card from your hand. A match is added to your deck; otherwise you draw from the pile.",
		"actions": _legal_actions(ctx),
		"options": options,
		"optionActions": option_actions,
	}


# A match adds a copy of the asked card, so the player's hand cards are the offers.
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	return ctx["views"].card_offers(event.get("player_cards"))


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id.begins_with(ASK_PREFIX):
		var index := int(action_id.trim_prefix(ASK_PREFIX))
		var hand: Array = event.get("player_cards")
		if index < 0 or index >= hand.size() or not _ask_legal(ctx, hand[index]):
			return false
		_await_card_added(ctx, event)
		hand[index].card_clicked.emit()
		return true
	if action_id == LEAVE_ACTION:
		if not _leave_legal(ctx):
			return false
		event._on_SkipRewardButton_button_pressed()
		return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var ids := PackedStringArray()
	for card in event.get("player_cards") as Array:
		ids.append(str(card.card_id) if is_instance_valid(card) else "?")
	var legal := PackedStringArray()
	for action in _legal_actions(ctx):
		legal.append(str(action["id"]))
	return "chips=%d,hand=%s,opp=%d,draw=%d,discard=%d,dialogue=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		",".join(ids),
		(event.get("opponent_cards") as Array).size(),
		(event.get("deck_cards") as Array).size(),
		(event.get("discarded_cards") as Array).size(),
		int(_dialogue_showing(ctx)),
		",".join(legal),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# Opponent ids and the draw pile are never exposed (section 6). The counts are visible on the table.
func event_state(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var hand := []
	for card in event.get("player_cards") as Array:
		if is_instance_valid(card):
			hand.append(str(card.card_id))
	return {
		"hand": hand,
		"opponentHandCount": (event.get("opponent_cards") as Array).size(),
		"drawPileCount": (event.get("deck_cards") as Array).size(),
		"discardCount": (event.get("discarded_cards") as Array).size(),
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	var hand: Array = event.get("player_cards")
	for index in hand.size():
		if _ask_legal(ctx, hand[index]):
			actions.append({"id": ASK_PREFIX + str(index), "label": "Ask for %s" % ctx["views"].plain_text(str(hand[index].get_card_name()))})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave (skip the rest of the game)"})
	return actions


# A hand card can be asked for while PLAYING, with no dialogue up, and while its click handler is still connected
# (the handler disconnects itself on the click, EventGoFish.gd:266-267).
func _ask_legal(ctx: Dictionary, card) -> bool:
	var event = _event(ctx)
	if card == null or not is_instance_valid(card) or not ctx["views"].is_shown(card):
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING or _dialogue_showing(ctx):
		return false
	if bool(card.get("card_facedown")) or not (event.get("player_cards") as Array).has(card):
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", event, ASK_METHOD)


# Leaving is the only exit: with an empty hand nothing auto-completes (EventGoFish.gd:348-363). With cards in hand it
# is offered only while PLAYING, so it is not offered mid-resolution.
func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null or _dialogue_showing(ctx):
		return false
	if not ctx["views"].is_usable_button(event.get("skip_reward_button")):
		return false
	return InteractionState.current_state == InteractionState.States.PLAYING or (event.get("player_cards") as Array).is_empty()


func _dialogue_showing(ctx: Dictionary) -> bool:
	var manager: Variant = ctx["views"].valid_object(ctx["macro"], "dialogue_manager")
	return manager != null and bool(manager.get("showing_dialogue"))


func _leave_disabled(event) -> bool:
	var button = event.get("skip_reward_button")
	return not is_instance_valid(button) or bool(button.get("is_disabled"))


func _await_card_added(ctx: Dictionary, event) -> void:
	_pending_add_id = event.get_instance_id()
	_idle_frames = 0
	var macro = ctx["macro"]
	if not macro.card_add_animation_completed.is_connected(_on_card_added):
		macro.card_add_animation_completed.connect(_on_card_added, CONNECT_ONE_SHOT)


func _on_card_added() -> void:
	_pending_add_id = 0


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
