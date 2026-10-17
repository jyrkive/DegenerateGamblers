extends RefCounted

const EVENT_NAME := "EventFortuneTellerThree"
const CARDS_NODE := "FortuneTellerCards"
const FLIPPED_PROPERTIES := ["card1_flipped", "card2_flipped", "card3_flipped"]
const CARD_CLICK_METHOD := "_on_CardBack_clicked"
const FLIP_PREFIX := "flip:"
const PICK_PREFIX := "pick:"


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
	var cards := _cards(ctx)
	var all_flipped := _all_flipped(event)
	for index in cards.size():
		var flipped := _is_flipped(event, index)
		options.append(views.card_view(cards[index], false) if flipped else {"hidden": true})
		if not views.is_connected_to(cards[index], "card_clicked", event, CARD_CLICK_METHOD):
			continue
		if all_flipped:
			actions.append({"id": PICK_PREFIX + str(index), "label": "Take the tarot card in slot %d" % (index + 1)})
		elif not flipped:
			actions.append({"id": FLIP_PREFIX + str(index), "label": "Flip card %d" % (index + 1)})
	return {"prompt": "Flip a tarot card." if not all_flipped else "Choose a tarot card.", "actions": actions, "options": options}


func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var flipped: Array = []
	var cards := _cards(ctx)
	for index in cards.size():
		if _is_flipped(event, index):
			flipped.append(cards[index])
	return ctx["views"].card_offers(flipped)


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	var prefix := FLIP_PREFIX if action_id.begins_with(FLIP_PREFIX) else PICK_PREFIX
	if not action_id.begins_with(prefix):
		return false
	var cards := _cards(ctx)
	var index := action_id.trim_prefix(prefix).to_int()
	if index < 0 or index >= cards.size():
		return false
	if prefix == FLIP_PREFIX and (_all_flipped(event) or _is_flipped(event, index)):
		return false
	if prefix == PICK_PREFIX and not _all_flipped(event):
		return false
	cards[index].card_clicked.emit()
	return true


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	if event == null:
		return ""
	var flipped := 0
	for index in FLIPPED_PROPERTIES.size():
		if _is_flipped(event, index):
			flipped += 1
	var ids := PackedStringArray()
	for card in _cards(ctx):
		ids.append(str(card.card_id))
	return "flipped=%d,ids=%s,ist=%d" % [flipped, "|".join(ids), int(InteractionState.current_state)]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# Card nodes in child order, matching the game's card.get_index() indexing.
func _cards(ctx: Dictionary) -> Array:
	var cards: Array = []
	var event = _event(ctx)
	if event == null:
		return cards
	var holder = event.get_node_or_null(CARDS_NODE)
	if holder == null:
		return cards
	for child in holder.get_children():
		if is_instance_valid(child) and child.has_signal("card_clicked"):
			cards.append(child)
	return cards


func _is_flipped(event: Variant, index: int) -> bool:
	return index < FLIPPED_PROPERTIES.size() and bool(event.get(FLIPPED_PROPERTIES[index]))


func _all_flipped(event: Variant) -> bool:
	for index in FLIPPED_PROPERTIES.size():
		if not _is_flipped(event, index):
			return false
	return true


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
