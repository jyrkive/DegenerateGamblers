extends RefCounted

const LOST_EVENT := "EventPlayerLost"
const WON_EVENT := "EventPlayerWonRun"
const CLICK_METHOD := "_on_Card_card_clicked"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(ctx: Dictionary) -> String:
	return "run_lost" if ctx["observer"].is_scene(_event(ctx), LOST_EVENT) else "run_won"


func is_ready(ctx: Dictionary) -> bool:
	var event: Node = _event(ctx)
	if InteractionState.current_state != InteractionState.States.PLAYING or event == null:
		return false
	var views: Variant = ctx["views"]
	return _card_wired(views, event, "done_card") and _card_wired(views, event, "try_again_card")


func decision(ctx: Dictionary) -> Dictionary:
	return {
		"prompt": "The run is over.",
		"actions": [
			{"id": "main_menu", "label": "Return to the main menu"},
			{"id": "try_again", "label": "Try again with a new run"},
		],
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event: Node = _event(ctx)
	if event == null:
		return false
	var card_name := ""
	match action_id:
		"main_menu":
			card_name = "done_card"
		"try_again":
			card_name = "try_again_card"
		_:
			return false
	var card = event.get(card_name)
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


func _event(ctx: Dictionary) -> Node:
	var macro: Node = ctx["macro"]
	if macro == null:
		return null
	var observer: Variant = ctx["observer"]
	var lost: Node = observer.find_child_scene(macro, LOST_EVENT)
	if lost != null:
		return lost
	return observer.find_child_scene(macro, WON_EVENT)


func _card_wired(views: Variant, event: Node, card_name: String) -> bool:
	var card: Variant = event.get(card_name)
	if not is_instance_valid(card):
		return false
	return views.is_connected_to(card, "card_clicked", event, CLICK_METHOD)
