extends RefCounted

const CARD_ARRAY := "card_array"
const EVENT_PREFIX := "event:"


func matches(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return event != null and event.get(CARD_ARRAY) is Array and not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards: Array = _event(ctx).get(CARD_ARRAY)
	for index in cards.size():
		var card = cards[index]
		if not is_instance_valid(card) or bool(card.card_locked):
			continue
		var option_name: String = card.get_card_name()
		options.append({"name": option_name, "text": views.plain_text(views.card_description(card))})
		actions.append({"id": EVENT_PREFIX + str(index + 1), "label": option_name})
	return {"prompt": "Choose one.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null or not action_id.begins_with(EVENT_PREFIX):
		return false
	var cards: Array = event.get(CARD_ARRAY)
	var position := action_id.trim_prefix(EVENT_PREFIX).to_int() - 1
	if position < 0 or position >= cards.size():
		return false
	var card = cards[position]
	if not is_instance_valid(card):
		return false
	card.card_clicked.emit()
	return true


func fingerprint(_ctx: Dictionary) -> String:
	return ""


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _is_blocking_state() -> bool:
	var state := InteractionState.current_state
	return state == InteractionState.States.CHOOSING or state == InteractionState.States.PREVIEWING or state == InteractionState.States.PEEKING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	for child in macro.get_children():
		if child.is_in_group("events") and child.get(CARD_ARRAY) is Array:
			return child
	return null
