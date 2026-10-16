extends RefCounted

const EVENT_NAME := "EventMontyHall"
const POTIONS_NODE := "Potions"
const FIRST_METHOD := "_on_Teleporter_interacted_first"
const SECOND_METHOD := "_on_Teleporter_interacted_second"
const REPLAY_METHOD := "_on_PlayAgainCard_clicked"
const PICK_PREFIX := "pick:"
const STAY_ACTION := "stay"
const SWITCH_ACTION := "switch"
const REPLAY_ACTION := "replay"
const LEAVE_ACTION := "leave"
const STAGE_FIRST := "first_pick"
const STAGE_SECOND := "second_pick"
const STAGE_REPLAY := "replay"
const STAGE_BUSY := "busy"

# The teleporter the player picked first. The game drops the connections on the first pick (EventMontyHall.gd:118-120),
# so the bridge keeps it for the second pick (stay = the same teleporter, switch = the other one).
var _first_pick := -1


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Stage is read from the teleporter connections, not from the state alone: the state is NO_INTERACTION while the
# teleporters animate (EventMontyHall.gd:101, 115, 167-175).
func is_ready(ctx: Dictionary) -> bool:
	return not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var options: Array[Dictionary] = []
	var teleporters := _teleporters(ctx)
	# A new round starts with the first pick, so the previous round's pick is forgotten.
	if _stage(ctx) == STAGE_FIRST:
		_first_pick = -1
	for index in teleporters.size():
		options.append({"name": "Teleporter %d" % (index + 1), "text": _teleporter_text(teleporters[index])})
	return {
		"prompt": _prompt(ctx, event),
		"actions": _legal_actions(ctx),
		"options": options,
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	var teleporters := _teleporters(ctx)
	if action_id.begins_with(PICK_PREFIX):
		var index := int(action_id.trim_prefix(PICK_PREFIX))
		if index < 0 or index >= teleporters.size() or not _first_pick_legal(ctx, teleporters[index]):
			return false
		_remember_first_pick(event, index)
		teleporters[index].interact_with_teleporter()
		return true
	if action_id == STAY_ACTION or action_id == SWITCH_ACTION:
		var index := _second_pick_index(ctx, action_id)
		if index < 0 or not _second_pick_legal(ctx, teleporters[index]):
			return false
		teleporters[index].interact_with_teleporter()
		return true
	if action_id == REPLAY_ACTION:
		var card = _replay_card(ctx)
		if not _replay_legal(ctx, card):
			return false
		card.card_clicked.emit()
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
	var open := PackedStringArray()
	var connections := PackedStringArray()
	for teleporter in _teleporters(ctx):
		open.append("1" if bool(teleporter.get("is_open")) else "0")
		connections.append("%s%s" % [
			"f" if _first_pick_legal(ctx, teleporter) else "-",
			"s" if _second_pick_legal(ctx, teleporter) else "-",
		])
	var legal := PackedStringArray()
	for action in _legal_actions(ctx):
		legal.append(str(action["id"]))
	return "chips=%d,stage=%s,pick=%d,open=%s,conn=%s,replay=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		_stage(ctx),
		_first_pick,
		",".join(open),
		",".join(connections),
		int(event.get("current_replay_chip_cost")),
		",".join(legal),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# Potion sizes are shown only for teleporters that are open (the reveal is visible). The final placement of the
# closed ones is hidden (section 6).
func event_state(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var teleporters: Array[Dictionary] = []
	var teleporter_nodes := _teleporters(ctx)
	for index in teleporter_nodes.size():
		var teleporter = teleporter_nodes[index]
		var potion: Variant = null
		if bool(teleporter.get("is_open")):
			potion = _potion_size(event, index)
		teleporters.append({
			"number": index + 1,
			"open": bool(teleporter.get("is_open")),
			"potion": potion,
		})
	return {
		"stage": _stage(ctx),
		"firstPick": _first_pick + 1 if _first_pick >= 0 else null,
		"teleporters": teleporters,
		"replayChipCost": int(event.get("current_replay_chip_cost")),
		"timesPlayed": int(event.get("number_times_played")),
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	var teleporters := _teleporters(ctx)
	match _stage(ctx):
		STAGE_FIRST:
			for index in teleporters.size():
				actions.append({"id": PICK_PREFIX + str(index), "label": "Pick teleporter %d" % (index + 1)})
		STAGE_SECOND:
			for index in teleporters.size():
				if not _second_pick_legal(ctx, teleporters[index]):
					continue
				if index == _first_pick:
					actions.append({"id": STAY_ACTION, "label": "Stay with teleporter %d" % (index + 1)})
				else:
					actions.append({"id": SWITCH_ACTION, "label": "Switch to teleporter %d" % (index + 1)})
		STAGE_REPLAY:
			var card = _replay_card(ctx)
			if _replay_legal(ctx, card):
				actions.append({"id": REPLAY_ACTION, "label": "Play again (%d chips)" % int(event.get("current_replay_chip_cost"))})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


# Stage is the one the game is in, derived from the connections (EventMontyHall.gd:111-115, 160-164, 183-185).
func _stage(ctx: Dictionary) -> String:
	var event = _event(ctx)
	if event == null:
		return STAGE_BUSY
	if _replay_card(ctx) != null:
		return STAGE_REPLAY
	var teleporters := _teleporters(ctx)
	var first_count := 0
	var second_count := 0
	for teleporter in teleporters:
		if _first_pick_legal(ctx, teleporter):
			first_count += 1
		if _second_pick_legal(ctx, teleporter):
			second_count += 1
	if first_count == teleporters.size():
		return STAGE_FIRST
	if second_count > 0:
		return STAGE_SECOND
	return STAGE_BUSY


func _first_pick_legal(ctx: Dictionary, teleporter) -> bool:
	if not _is_playing():
		return false
	return ctx["views"].is_connected_to(teleporter, "teleporter_interacted", _event(ctx), FIRST_METHOD)


func _second_pick_legal(ctx: Dictionary, teleporter) -> bool:
	if not _is_playing():
		return false
	if bool(teleporter.get("is_open")):
		return false
	return ctx["views"].is_connected_to(teleporter, "teleporter_interacted", _event(ctx), SECOND_METHOD)


func _replay_legal(ctx: Dictionary, card) -> bool:
	var event = _event(ctx)
	if card == null or not is_instance_valid(card) or not _is_playing():
		return false
	if int(ctx["macro"].get_player_chips()) < int(event.get("current_replay_chip_cost")):
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", event, REPLAY_METHOD)


# Leaving is offered only once the choice is up: before the first pick or once a replay is shown (EventMontyHall.gd:236-237).
func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if not _is_playing():
		return false
	var stage := _stage(ctx)
	if stage != STAGE_FIRST and stage != STAGE_REPLAY:
		return false
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipEventButton"))


func _second_pick_index(ctx: Dictionary, action_id: String) -> int:
	var teleporters := _teleporters(ctx)
	if action_id == STAY_ACTION:
		return _first_pick
	for index in teleporters.size():
		if index != _first_pick and _second_pick_legal(ctx, teleporters[index]):
			return index
	return -1


func _remember_first_pick(_event_node, index: int) -> void:
	_first_pick = index


func _prompt(ctx: Dictionary, event) -> String:
	var parts := PackedStringArray()
	parts.append("Monty Hall: one teleporter holds a large healing potion, one a medium and one a small.")
	match _stage(ctx):
		STAGE_FIRST:
			parts.append("Pick a teleporter. The host will open one of the others that does not hold the large potion.")
		STAGE_SECOND:
			parts.append("Stay with your first pick or switch to the other closed teleporter.")
		STAGE_REPLAY:
			parts.append("Play again for %d chips, or leave." % int(event.get("current_replay_chip_cost")))
	return " ".join(parts)


func _teleporter_text(teleporter) -> String:
	if bool(teleporter.get("is_open")):
		return "Open."
	return "Closed."


func _potion_size(event, index: int) -> String:
	if index == int(event.get("big_potion_final_index")):
		return "large"
	if index == int(event.get("med_potion_final_index")):
		return "medium"
	if index == int(event.get("small_potion_final_index")):
		return "small"
	return "unknown"


func _replay_card(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	for child in event.get_children():
		if child.has_signal("card_clicked") and ctx["views"].is_connected_to(child, "card_clicked", event, REPLAY_METHOD):
			return child
	return null


func _teleporters(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var node: Node = event.get_node_or_null(POTIONS_NODE)
	if node == null:
		return []
	return node.get_children()


func _is_playing() -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
