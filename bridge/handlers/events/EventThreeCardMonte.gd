extends RefCounted

const EVENT_NAME := "EventThreeCardMonte"
const CARDS_NODE := "MonteCards"
const PICK_METHOD := "_on_Card_clicked"
const WANT_PREFIX := "want:"
const SKIP_ACTION := "skip"
const STAGE_START := "start"
const STAGE_SHUFFLE := "shuffle"
const STAGE_PICK := "pick"
const SLOT_COUNT := 3
# A declared wish is kept with this probability. Otherwise the bridge gives one of the other two cards (coordinator ruling).
const WISH_CHANCE := 2.0 / 3.0

# The bridge's own RNG (never the game's): it decides whether the wish is kept and which card the other outcome gives.
var _rng := RandomNumberGenerator.new()
# Per event instance state, reset when the instance changes (see _sync_instance).
var _event_id := 0
var _cards: Array = []          # face-up ids by slot, recorded during the start stage
var _wanted_card: Variant = null  # the card node the agent declared
var _wanted_id: Variant = null    # its id, null before the wish
var _target: Variant = null       # the card node the bridge clicks in the pick stage
var _picked := false


func _init() -> void:
	_rng.randomize()


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Start is the only stage with decisions. During the shuffle and the pick the decision is empty, so the bridge stays busy.
func is_ready(ctx: Dictionary) -> bool:
	return not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var stage := _stage(ctx)
	var options: Array[Dictionary] = []
	if stage == STAGE_START:
		var cards := _slot_cards(ctx)
		for slot in cards.size():
			var card = cards[slot]
			options.append({"name": "Slot %d" % (slot + 1), "text": "Face up: %s (%s)." % [ctx["views"].plain_text(str(card.get_card_name())), str(card.card_id)]})
	return {
		"prompt": _prompt(stage),
		"actions": _legal_actions(ctx),
		"options": options,
	}


# The face-up cards before the shuffle are the offers. Once the shuffle starts, the cards are no longer shown.
func offers(ctx: Dictionary) -> Array:
	if _stage(ctx) != STAGE_START:
		return []
	return ctx["views"].card_offers(_slot_cards(ctx))


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	_sync_instance(event)
	if action_id.begins_with(WANT_PREFIX):
		var slot := int(action_id.trim_prefix(WANT_PREFIX))
		var cards := _slot_cards(ctx)
		if slot < 0 or slot >= cards.size() or _stage(ctx) != STAGE_START or not _start_legal(ctx):
			return false
		var wanted = cards[slot]
		_wanted_card = wanted
		_wanted_id = str(wanted.card_id)
		_target = wanted if _rng.randf() < WISH_CHANCE else _other_card(cards, slot)
		event._on_StartEventButton_button_pressed()
		return true
	if action_id == SKIP_ACTION:
		if not _skip_legal(ctx):
			return false
		event._on_SkipEventButton_button_pressed()
		return true
	return false


# Runs once per process frame. Records the face-up ids in the start stage and, in the pick stage, clicks the target card.
func tick(ctx: Dictionary) -> String:
	var event = _event(ctx)
	if event == null:
		return ""
	_sync_instance(event)
	var stage := _stage(ctx)
	if stage == STAGE_START:
		_record_cards(ctx)
		return ""
	if stage != STAGE_PICK or _picked:
		return ""
	var cards := _slot_cards(ctx)
	var wished := _target != null
	if not wished:
		_target = cards[_rng.randi_range(0, cards.size() - 1)]
	if not _pick_legal(ctx, _target):
		return ""
	var slot := cards.find(_target) + 1
	_target.card_clicked.emit()
	_picked = true
	if not wished:
		return "Three card monte: picked slot %d (no wish recorded, random pick)" % slot
	if _target == _wanted_card:
		return "Three card monte: picked slot %d (the wanted card)" % slot
	return "Three card monte: picked slot %d (not the wanted card)" % slot


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var legal := PackedStringArray()
	for action in _legal_actions(ctx):
		legal.append(str(action["id"]))
	return "stage=%s,chips=%d,cost=%d,legal=%s,ist=%d" % [
		_stage(ctx),
		int(macro.get_player_chips()),
		int(event.get("event_chip_cost")),
		",".join(legal),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# cards are the face-up ids by slot, recorded before Start. wantedCardId is the agent's declared card, null before the wish.
# The shuffle and the final slot-to-card mapping are never included.
func event_state(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	_sync_instance(event)
	return {
		"stage": _stage(ctx),
		"cards": _cards,
		"wantedCardId": _wanted_id,
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null or _stage(ctx) != STAGE_START:
		return actions
	if _start_legal(ctx):
		var cards := _slot_cards(ctx)
		var cost := int(event.get("event_chip_cost"))
		for slot in cards.size():
			var card = cards[slot]
			actions.append({
				"id": WANT_PREFIX + str(slot),
				"label": "Pay %d chips and go for %s (2/3 chance to get it, else one of the other two)" % [cost, ctx["views"].plain_text(str(card.get_card_name()))],
			})
	if _skip_legal(ctx):
		actions.append({"id": SKIP_ACTION, "label": "Skip (lose %d HP)" % int(event.get("event_skip_health_cost"))})
	return actions


func _start_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if not _is_playing() or not ctx["views"].is_usable_button(event.get("start_button")):
		return false
	return int(ctx["macro"].get_player_chips()) >= int(event.get("event_chip_cost"))


# The skip button costs HP with no check, and burns the cards (EventThreeCardMonte.gd:295-306).
func _skip_legal(ctx: Dictionary) -> bool:
	return _is_playing() and ctx["views"].is_usable_button(_event(ctx).get("skip_button"))


# The pick is made by the bridge once the shuffle has finished and the handler is connected (EventThreeCardMonte.gd:128-131, 232).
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


# Per-instance state is reset when the event node changes, so a new event never reuses an old wish or target.
func _sync_instance(event) -> void:
	if event.get_instance_id() == _event_id:
		return
	_event_id = event.get_instance_id()
	_cards = []
	_wanted_card = null
	_wanted_id = null
	_target = null
	_picked = false


func _record_cards(ctx: Dictionary) -> void:
	var ids: Array = []
	for card in _slot_cards(ctx):
		ids.append(str(card.card_id))
	_cards = ids


# The two cards the wish did not name, chosen uniformly with the bridge's RNG.
func _other_card(cards: Array, wanted_slot: int) -> Variant:
	var others: Array = []
	for index in cards.size():
		if index != wanted_slot:
			others.append(cards[index])
	return others[_rng.randi_range(0, others.size() - 1)]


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
			return "Three card monte: declare the card you want and pay to play. You get it with probability 2/3; otherwise you get one of the other two. Or skip for the HP cost."
		STAGE_PICK:
			return "Three card monte: your card is being picked. The other two burn."
	return "The cards are shuffling."


func _is_playing() -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
