extends RefCounted

const EVENT_NAME := "EventThreeCardMonte"
const CARDS_NODE := "MonteCards"
const PICK_METHOD := "_on_Card_clicked"
const PICK_PREFIX := "pick:"
const START_ACTION := "start"
const SKIP_ACTION := "skip"
const STAGE_START := "start"
const STAGE_SHUFFLE := "shuffle"
const STAGE_PICK := "pick"
const SLOT_COUNT := 3
const SETTLE_DISTANCE := 1.0

# Harness ruling (architecture.md, Three card monte): the agent does not see the shuffle, only the same information a
# watching player has. The bridge samples the left-to-right order of the cards every frame during the shuffle and logs
# each change as a permutation of the previous order. Nothing about the final slot-to-card mapping is exposed.
var _event_id := 0
var _initial_ids: Array = []
var _previous_order: Array = []
var _shuffle_log: Array = []
var _shuffle_done := false


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Start and pick are the only decisions. During the shuffle the decision is empty, so the bridge stays busy.
func is_ready(ctx: Dictionary) -> bool:
	return not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	_track(ctx)
	var stage := _stage(ctx)
	var options: Array[Dictionary] = []
	var cards := _slot_cards(ctx)
	if stage == STAGE_START:
		for slot in cards.size():
			var card = cards[slot]
			options.append({"name": "Slot %d" % (slot + 1), "text": "Face up: %s (%s)." % [ctx["views"].plain_text(str(card.get_card_name())), str(card.card_id)]})
	elif stage == STAGE_PICK:
		for slot in cards.size():
			options.append({"name": "Slot %d" % (slot + 1), "text": "Face down."})
	return {
		"prompt": _prompt(stage),
		"actions": _legal_actions(ctx),
		"options": options,
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == START_ACTION:
		if not _start_legal(ctx):
			return false
		event._on_StartEventButton_button_pressed()
		return true
	if action_id == SKIP_ACTION:
		if not _skip_legal(ctx):
			return false
		event._on_SkipEventButton_button_pressed()
		return true
	if action_id.begins_with(PICK_PREFIX):
		var slot := int(action_id.trim_prefix(PICK_PREFIX))
		var cards := _slot_cards(ctx)
		if slot < 0 or slot >= cards.size() or not _pick_legal(ctx, cards[slot]):
			return false
		cards[slot].card_clicked.emit()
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
	return "stage=%s,chips=%d,cost=%d,initial=%s,legal=%s,ist=%d" % [
		_stage(ctx),
		int(macro.get_player_chips()),
		int(event.get("event_chip_cost")),
		",".join(PackedStringArray(_initial_ids)),
		",".join(legal),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# initialCards is what was face up before Start (slot -> id). shuffleLog holds the permutations seen during the shuffle,
# each as indices into the previous left-to-right order. The final slot-to-card mapping is never included.
func event_state(ctx: Dictionary) -> Variant:
	if _event(ctx) == null:
		return null
	return {
		"stage": _stage(ctx),
		"initialCards": _initial_ids,
		"shuffleLog": _shuffle_log,
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	if _start_legal(ctx):
		actions.append({"id": START_ACTION, "label": "Start (pay %d chips)" % int(event.get("event_chip_cost"))})
	if _skip_legal(ctx):
		actions.append({"id": SKIP_ACTION, "label": "Skip (lose %d HP)" % int(event.get("event_skip_health_cost"))})
	var cards := _slot_cards(ctx)
	for slot in cards.size():
		if _pick_legal(ctx, cards[slot]):
			actions.append({"id": PICK_PREFIX + str(slot), "label": "Pick slot %d" % (slot + 1)})
	return actions


func _start_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if not _is_playing() or not ctx["views"].is_usable_button(event.get("start_button")):
		return false
	return int(ctx["macro"].get_player_chips()) >= int(event.get("event_chip_cost"))


# The skip button costs HP with no check, and burns the cards (EventThreeCardMonte.gd:295-306).
func _skip_legal(ctx: Dictionary) -> bool:
	return _is_playing() and ctx["views"].is_usable_button(_event(ctx).get("skip_button"))


# Picks are offered once the shuffle has finished and the handler is connected (EventThreeCardMonte.gd:128-131, 232).
func _pick_legal(ctx: Dictionary, card) -> bool:
	if card == null or not is_instance_valid(card) or not _is_playing():
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", _event(ctx), PICK_METHOD)


# Start stage: the start button is shown and the cards are face up (not shrouded). Pick stage: the three cards are
# wired to the pick handler. Anything else is the shuffle.
func _stage(ctx: Dictionary) -> String:
	var event = _event(ctx)
	if event == null:
		return STAGE_SHUFFLE
	var cards := _slot_cards(ctx)
	if cards.size() != SLOT_COUNT:
		return STAGE_SHUFFLE
	var all_connected := true
	var any_shrouded := false
	for card in cards:
		if not ctx["views"].is_connected_to(card, "card_clicked", event, PICK_METHOD):
			all_connected = false
		if bool(card.get("card_shrouded")):
			any_shrouded = true
	if all_connected and _is_playing():
		return STAGE_PICK
	if ctx["views"].is_shown(event.get("start_button")) and not any_shrouded and not all_connected:
		return STAGE_START
	return STAGE_SHUFFLE


# Records the face-up ids before Start and then logs every change of the left-to-right order until the cards are back
# in their slots. Called once per frame through decision(); it is idempotent within a frame.
func _track(ctx: Dictionary) -> void:
	var event = _event(ctx)
	if event == null:
		return
	if event.get_instance_id() != _event_id:
		_event_id = event.get_instance_id()
		_initial_ids = []
		_previous_order = []
		_shuffle_log = []
		_shuffle_done = false
	if _shuffle_done:
		return
	var stage := _stage(ctx)
	var order := _left_to_right(ctx)
	if stage == STAGE_START:
		_initial_ids = []
		for card in order:
			_initial_ids.append(str(card.card_id))
		_previous_order = order
		return
	if _previous_order.is_empty():
		_previous_order = order
		return
	if order != _previous_order:
		var entry := []
		for card in order:
			entry.append(_previous_order.find(card))
		_shuffle_log.append(entry)
		_previous_order = order
	if stage == STAGE_PICK and _at_slots(ctx):
		_shuffle_done = true


func _at_slots(ctx: Dictionary) -> bool:
	var slots: Array = _event(ctx).get("original_position_array")
	for card in _slot_cards(ctx):
		var near := false
		for slot_position in slots:
			if card.position.distance_to(slot_position) < SETTLE_DISTANCE:
				near = true
		if not near:
			return false
	return true


# Cards sorted by x, left to right (EventThreeCardMonte.gd:245-248).
func _left_to_right(ctx: Dictionary) -> Array:
	var cards: Array = _slot_cards(ctx).duplicate()
	cards.sort_custom(func(a, b): return a.position.x < b.position.x)
	return cards


func _slot_cards(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var node: Node = event.get_node_or_null(CARDS_NODE)
	if node == null:
		return []
	return node.get_children()


func _prompt(stage: String) -> String:
	match stage:
		STAGE_START:
			return "Three card monte: watch the three face-up cards, then start the shuffle or skip it for the HP cost."
		STAGE_PICK:
			return "Pick the card you tracked through the shuffle. The other two burn."
	return "The cards are shuffling. Watch the shuffle log."


func _is_playing() -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
