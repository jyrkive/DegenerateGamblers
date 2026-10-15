extends RefCounted

const EVENT_NAME := "EventStartOfFloor"
const CLICK_METHOD := "_on_Card_card_clicked"
const CONTINUE_ACTION := "continue"


func matches(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return event != null and not bool(event.get("card_clicked"))


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if InteractionState.current_state != InteractionState.States.PLAYING or event == null:
		return false
	var done_card = event.get("done_card")
	return is_instance_valid(done_card) and ctx["views"].is_connected_to(done_card, "card_clicked", event, CLICK_METHOD)


func decision(_ctx: Dictionary) -> Dictionary:
	return {
		"prompt": "Start of the floor.",
		"actions": [{"id": CONTINUE_ACTION, "label": "Continue"}],
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null or action_id != CONTINUE_ACTION:
		return false
	var done_card = event.get("done_card")
	if not is_instance_valid(done_card):
		return false
	done_card.card_clicked.emit()
	return true


func fingerprint(_ctx: Dictionary) -> String:
	return ""


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
