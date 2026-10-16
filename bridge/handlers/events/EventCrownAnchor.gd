extends RefCounted

const EVENT_NAME := "EventCrownAnchor"
const SUITS := ["hearts", "crowns", "diamonds", "spades", "anchors", "clubs"]
const SELECT_METHOD := "_on_CandASymbol_symbol_selected"
const ROLL_METHOD := "_on_RollButton_button_pressed"
const ROLL_ACTION := "roll"
const LEAVE_ACTION := "leave"
const SELECT_PREFIX := "select:"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Symbols are selectable once the dialogue clears (the state is PLAYING). Rolling and leaving are gated by the
# buttons (EventCrownAnchor.gd:85-104, 234-257). The win pickers are handled by MacroChoice.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var actions := _legal_actions(ctx)
	var options: Array[Dictionary] = []
	for suit in SUITS:
		var symbol = event.get("symbol_" + suit)
		if not is_instance_valid(symbol):
			continue
		var state := "won" if bool(symbol.get("already_won")) else ("selected" if bool(symbol.get("selected")) else "available")
		options.append({"name": suit.capitalize(), "text": "%s, costs %d chips." % [state.capitalize(), int(symbol.get("cost"))]})
	return {"prompt": "Select symbols for chips, then roll the die.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == ROLL_ACTION:
		if not _roll_legal(ctx):
			return false
		event._on_RollButton_button_pressed()
		return true
	if action_id == LEAVE_ACTION:
		if not _leave_legal(ctx):
			return false
		event._on_LeaveButton_button_pressed()
		return true
	if action_id.begins_with(SELECT_PREFIX):
		var suit := action_id.trim_prefix(SELECT_PREFIX)
		if not _select_legal(ctx, suit):
			return false
		event.get("symbol_" + suit).select_symbol()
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
	var selected := ",".join(PackedStringArray(event.get("selected_symbols") as Array))
	return "chips=%d,selected=%s,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		selected,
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
	for suit in SUITS:
		if _select_legal(ctx, suit):
			var symbol = event.get("symbol_" + suit)
			actions.append({
				"id": SELECT_PREFIX + suit,
				"label": "Select %s for %d chips" % [suit.capitalize(), int(symbol.get("cost"))],
			})
	if _roll_legal(ctx):
		actions.append({"id": ROLL_ACTION, "label": "Roll the die"})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


func _select_legal(ctx: Dictionary, suit: String) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var views = ctx["views"]
	var symbol = event.get("symbol_" + suit)
	if not is_instance_valid(symbol) or not views.is_shown(symbol):
		return false
	if bool(symbol.get("selected")) or bool(symbol.get("already_won")):
		return false
	if int(macro.get_player_chips()) < int(symbol.get("cost")):
		return false
	return views.is_connected_to(symbol, "symbol_selected", event, SELECT_METHOD)


func _roll_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var selected: Array = event.get("selected_symbols")
	return not selected.is_empty() and ctx["views"].is_usable_button(event.get_node_or_null("PositionNode/RollButton"))


func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("LeaveButton"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
