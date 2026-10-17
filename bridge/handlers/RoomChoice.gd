extends RefCounted

const ROOM_UI := "RoomChoiceUI"
const CHOICES_GROUP := "choices"
const CLICK_METHOD := "_on_Card_clicked"
const ROOM_ID_ARGUMENT := 1
const ROOM_PREFIX := "room:"
const FOE_ROOM_TYPES := ["opponent", "boss"]


func matches(ctx: Dictionary) -> bool:
	return not _choices(ctx).is_empty()


func phase(_ctx: Dictionary) -> String:
	return "room_choice"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var hidden := HighStakesUtils.is_modifier_active(HighStakesParams.Modifier.HIDDEN_ROOM_CHOICE)
	var choices := _choices(ctx)
	for index in choices.size():
		if hidden:
			options.append({"hidden": true})
			actions.append({"id": ROOM_PREFIX + str(index), "label": "Go to unknown room %d" % (index + 1)})
			continue
		var card = choices[index]
		var room: Dictionary = views.room_view(_room_id(ctx, card))
		room["name"] = _visible_name(ctx, card, str(room["name"]))
		options.append(room)
		actions.append({"id": ROOM_PREFIX + str(index), "label": "Go to " + str(room["name"])})
	return {"prompt": "Choose the next room.", "actions": actions, "options": options}


# Opponent and boss rooms are foes. Hidden rooms (High Stakes) are not named, so they are not offered.
func offers(ctx: Dictionary) -> Array:
	var views = ctx["views"]
	var found: Array[Dictionary] = []
	if HighStakesUtils.is_modifier_active(HighStakesParams.Modifier.HIDDEN_ROOM_CHOICE):
		return found
	for card in _choices(ctx):
		var room: Dictionary = views.room_view(_room_id(ctx, card))
		if FOE_ROOM_TYPES.has(str(room["type"])):
			found.append(views.offer("foe", str(room["id"]), _visible_name(ctx, card, str(room["name"]))))
	return found


func perform(ctx: Dictionary, action_id: String) -> bool:
	if not action_id.begins_with(ROOM_PREFIX):
		return false
	var choices := _choices(ctx)
	var index := action_id.trim_prefix(ROOM_PREFIX).to_int()
	if index < 0 or index >= choices.size():
		return false
	choices[index].card_clicked.emit()
	return true


func fingerprint(_ctx: Dictionary) -> String:
	# _on_Card_clicked sets NO_INTERACTION synchronously; the pick otherwise animates ~1.3 s with unchanged cards.
	return "ist=%d" % int(InteractionState.current_state)


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _room_ui(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return macro.get_node_or_null(ROOM_UI)


# Only the offered rooms carry the click connection to RoomChoiceUI. The greyed history and future
# cards share the "choices" group but have no such connection, so they are skipped.
# Children are in display order, left to right.
func _choices(ctx: Dictionary) -> Array:
	var choices: Array = []
	var ui = _room_ui(ctx)
	if ui == null:
		return choices
	var views = ctx["views"]
	for child in ui.get_children():
		if not child.is_in_group(CHOICES_GROUP) or child.is_queued_for_deletion():
			continue
		if views.is_connected_to(child, "card_clicked", ui, CLICK_METHOD) and views.is_shown(child):
			choices.append(child)
	return choices


# The name a human reads on the card: the opponent name for encounter rooms, or the child label
# that create_event_text_and_add_as_child adds for event rooms. Falls back to the room name.
func _visible_name(ctx: Dictionary, card: Variant, fallback: String) -> String:
	var views = ctx["views"]
	var label = views.valid_object(card, "name_label")
	if label == null:
		for child in card.get_children():
			if child is Label:
				label = child
				break
	if label == null:
		return fallback
	var text: String = views.localised_label(label)
	return text if not text.is_empty() else fallback


func _room_id(ctx: Dictionary, card: Variant) -> String:
	var views = ctx["views"]
	var bound = views.bound_argument(card, "card_clicked", _room_ui(ctx), CLICK_METHOD, ROOM_ID_ARGUMENT)
	return str(bound) if typeof(bound) == TYPE_STRING else ""
