extends RefCounted

const EVENT_NAME := "EventCounterfeiterSticker"
const CLICK_METHOD := "_on_ChoiceCard_clicked"
const STICKER_ACTION := "sticker"
const LEAVE_ACTION := "leave"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The sticker card is ready once the start dialogue clears (EventCounterfeiterSticker.gd:135-139).
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	var card = event.get("choice_card")
	if is_instance_valid(card) and views.is_shown(card):
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
	return {"prompt": "Put a counterfeit sticker on a card. Each sticker costs more chips than the last.", "actions": _legal_actions(ctx), "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == STICKER_ACTION:
		if not _sticker_legal(ctx):
			return false
		event.get("choice_card").card_clicked.emit()
		return true
	if action_id == LEAVE_ACTION:
		if not _leave_legal(ctx):
			return false
		event._on_SkipEventButton_button_pressed()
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
	return "chips=%d,cost=%d,stickers=%d,unstickered=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("chip_cost")),
		int(event.get("num_stickers_bought")),
		_unstickered_count(ctx),
		",".join(ids),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	if event == null:
		return actions
	if _sticker_legal(ctx):
		actions.append({"id": STICKER_ACTION, "label": "Put a sticker on a card for %d chips" % int(event.get("chip_cost"))})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


# The game refuses the sticker when no card is left without one, and it needs chips strictly above the cost
# (EventCounterfeiterSticker.gd:142-160).
func _sticker_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var views = ctx["views"]
	var card = event.get("choice_card")
	if not is_instance_valid(card) or not views.is_shown(card):
		return false
	if not views.is_connected_to(card, "card_clicked", event, CLICK_METHOD):
		return false
	if _unstickered_count(ctx) == 0:
		return false
	return int(macro.get_player_chips()) > int(event.get("chip_cost"))


func _unstickered_count(ctx: Dictionary) -> int:
	var macro = ctx["macro"]
	var stickers: Array = macro.player_counterfeited_sticker if macro.player_counterfeited_sticker != null else []
	var count := 0
	for i in (macro.player_deck as Array).size():
		var sticker: Dictionary = stickers[i] if i < stickers.size() and stickers[i] is Dictionary else {}
		if not sticker.has("art_index"):
			count += 1
	return count


func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipEventButton"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
