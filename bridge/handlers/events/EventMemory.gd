extends RefCounted

const EVENT_NAME := "EventMemory"
const CARDS_NODE := "MemoryCards"
const FLIP_METHOD := "_on_Card_clicked"
const FLIP_PREFIX := "flip:"
const SKIP_ACTION := "skip"

# Card ids seen face up, per slot, for the current event instance. A human sees a card while it is up, so the
# bridge remembers what was shown (realtime only; nothing face down is ever recorded).
var _seen_event_id := 0
var _seen: Dictionary = {}


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Flips are offered only while PLAYING and with the first card's readiness settled (EventMemory.gd:118-133, 84-89).
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	_remember_face_up(ctx)
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	var cards := _slot_cards(ctx)
	for slot in cards.size():
		options.append({"name": "Slot %d" % (slot + 1), "text": _slot_text(ctx, cards[slot], views)})
	return {
		"prompt": "Flip two face-down cards per attempt. A matching pair is added to your deck. Attempts left: %d." % int(event.get("attempts")),
		"actions": _legal_actions(ctx),
		"options": options,
	}


# The cards face up now and still in play (a matched pair leaves card_array).
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var in_play: Variant = event.get("card_array")
	if typeof(in_play) != TYPE_ARRAY:
		return []
	var face_up: Array = []
	for card in _slot_cards(ctx):
		if is_instance_valid(card) and (in_play as Array).has(card) and not bool(card.get("card_shrouded")):
			face_up.append(card)
	return ctx["views"].card_offers(face_up)


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id.begins_with(FLIP_PREFIX):
		var slot := int(action_id.trim_prefix(FLIP_PREFIX))
		var cards := _slot_cards(ctx)
		if slot < 0 or slot >= cards.size() or not _flip_legal(ctx, cards[slot]):
			return false
		cards[slot].card_clicked.emit()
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
	var states := PackedStringArray()
	var cards := _slot_cards(ctx)
	var in_play: Array = event.get("card_array")
	for card in cards:
		var state := "gone"
		if in_play.has(card):
			state = "down" if bool(card.get("card_shrouded")) else "up"
		states.append(state)
	var ids := PackedStringArray()
	for action in _legal_actions(ctx):
		ids.append(str(action["id"]))
	return "chips=%d,attempts=%d,slots=%s,first=%d,second=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("attempts")),
		",".join(states),
		_slot_of(ctx, event.get("first_card")),
		_slot_of(ctx, event.get("second_card")),
		",".join(ids),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# Slow-changing event state for the agent: each slot's state (gone, down or up) with the card id while it is up,
# the attempts left, the slots of the picked cards, and the ids seen face up so far.
func event_state(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var in_play: Array = event.get("card_array")
	var slots: Array[Dictionary] = []
	var cards := _slot_cards(ctx)
	for slot in cards.size():
		var card = cards[slot]
		var state := _slot_state(card, in_play)
		var card_id: Variant = null
		if state == "up":
			card_id = str(card.card_id)
		slots.append({"slot": slot, "state": state, "cardId": card_id})
	var revealed := {}
	for slot in _seen.keys():
		revealed[str(slot)] = _seen[slot]
	return {
		"slots": slots,
		"attempts": int(event.get("attempts")),
		"firstCardSlot": _slot_of(ctx, event.get("first_card")),
		"secondCardSlot": _slot_of(ctx, event.get("second_card")),
		"seenCardIds": revealed,
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	var cards := _slot_cards(ctx)
	for slot in cards.size():
		if _flip_legal(ctx, cards[slot]):
			actions.append({"id": FLIP_PREFIX + str(slot), "label": "Flip slot %d" % (slot + 1)})
	if _skip_legal(ctx):
		actions.append({"id": SKIP_ACTION, "label": "Skip (leave the event)"})
	return actions


# A card can be flipped while it is shrouded, still in play and its click handler is connected. The handler
# disconnects itself on the first reveal, so a connected card is unused (EventMemory.gd:82). Only one card may be up
# before the second is chosen, and nothing may be flipped while a pair is still resolving.
func _flip_legal(ctx: Dictionary, card) -> bool:
	var event = _event(ctx)
	var views = ctx["views"]
	if card == null or not is_instance_valid(card) or not views.is_shown(card):
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	if not bool(card.get("card_shrouded")) or not (event.get("card_array") as Array).has(card):
		return false
	if event.get("second_card") != null or int(event.get("attempts")) <= 0:
		return false
	return views.is_connected_to(card, "card_clicked", event, FLIP_METHOD)


# The skip button is disabled while a card is face up (EventMemory.gd:79, 102). It is also refused while a pair is
# resolving, because the game's own resolution still uses the first and second cards (EventMemory.gd:120-133).
func _skip_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if event == null or event.get("first_card") != null or event.get("second_card") != null:
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	return ctx["views"].is_usable_button(event.get("skip_event_button"))


func _remember_face_up(ctx: Dictionary) -> void:
	var event = _event(ctx)
	if event == null:
		return
	if event.get_instance_id() != _seen_event_id:
		_seen_event_id = event.get_instance_id()
		_seen = {}
	var cards := _slot_cards(ctx)
	for slot in cards.size():
		var card = cards[slot]
		if is_instance_valid(card) and ctx["views"].is_shown(card) and not bool(card.get("card_shrouded")):
			_seen[slot] = str(card.card_id)


func _slot_text(ctx: Dictionary, card, views) -> String:
	if card == null or not is_instance_valid(card):
		return "Gone."
	if not (_event(ctx).get("card_array") as Array).has(card):
		return "Matched and gone."
	if bool(card.get("card_shrouded")):
		return "Face down."
	return "Face up: %s." % views.plain_text(str(card.get_card_name()))


func _slot_state(card, in_play: Array) -> String:
	if card == null or not is_instance_valid(card) or not in_play.has(card):
		return "gone"
	return "down" if bool(card.get("card_shrouded")) else "up"


func _slot_of(ctx: Dictionary, card) -> int:
	if card == null:
		return -1
	return _slot_cards(ctx).find(card)


# Slot order is the child order of MemoryCards, which is also the order the game assigns card ids in (EventMemory.gd:48-57).
func _slot_cards(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var node: Node = event.get_node_or_null(CARDS_NODE)
	if node == null:
		return []
	return node.get_children()


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
