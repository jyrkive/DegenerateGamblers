extends RefCounted

const EVENT_NAME := "EventRoulette"
const SPIN_METHOD := "_on_SpinButton_button_pressed"
const SPIN_ACTION := "spin"
const LEAVE_ACTION := "leave"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The spin button gets PLAYING once the dialogue clears (EventRoulette.gd:67-68) and is re-enabled after each spin.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = [{
		"name": "Roulette",
		"text": views.plain_text(str(event.get("event_description_label").text)),
	}]
	return {"prompt": "Spin the wheel. Every standard card in your deck becomes a copy of one random card.", "actions": _legal_actions(ctx), "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	match action_id:
		SPIN_ACTION:
			if not _spin_legal(ctx):
				return false
			event.get_node("SpinButton").button_pressed.emit()
			return true
		LEAVE_ACTION:
			if not _leave_legal(ctx):
				return false
			event._on_LeaveButton_button_pressed()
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
	return "chips=%d,cost=%d,played=%d,deck=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("spin_cost")),
		int(event.get("number_times_played")),
		(macro.player_deck as Array).size(),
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
	if _spin_legal(ctx):
		actions.append({"id": SPIN_ACTION, "label": "Spin the wheel for %d chips" % int(event.get("spin_cost"))})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


# The spin needs chips, at least one standard card in the deck (otherwise the game shows an error), and a ready button.
func _spin_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var views = ctx["views"]
	var spin = event.get_node_or_null("SpinButton")
	if spin == null or not is_instance_valid(spin) or not views.is_shown(spin) or not bool(spin.get("can_be_pressed")):
		return false
	if not views.is_connected_to(spin, "button_pressed", event, SPIN_METHOD):
		return false
	if int(macro.get_player_chips()) < int(event.get("spin_cost")):
		return false
	var standard: Array = event.get("standard_card_ids")
	for card_id in macro.player_deck as Array:
		if standard.has(str(card_id)):
			return true
	return false


func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("LeaveButton"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
