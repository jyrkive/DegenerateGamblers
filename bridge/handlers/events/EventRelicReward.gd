extends RefCounted

const EVENT_NAME := "EventRelicReward"
const RELIC_PROPERTIES := ["relic_choice_one", "relic_choice_two", "relic_choice_three"]
const RELIC_ID_PROPERTIES := ["relic_one_id", "relic_two_id", "relic_three_id"]
const RELIC_CLICK_METHOD := "_on_RelicChoice_relic_clicked"
const RELIC_PREFIX := "relic:"
const REROLL_ACTION := "reroll"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Relic click connections are made at the end of the move-in tween (EventRelicReward.gd:177), so settle only then.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _offered_relics(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var offered := _offered_relics(ctx)
	for index in offered.size():
		var relic_id := str(event.get(RELIC_ID_PROPERTIES[offered[index]]))
		var option_name := _relic_name(relic_id)
		options.append({"name": option_name, "text": views.plain_text(RelicList.get_unique_chip_description(relic_id, false))})
		actions.append({"id": RELIC_PREFIX + str(index), "label": "Take " + option_name})
	if not offered.is_empty() and _can_reroll(ctx):
		actions.append({
			"id": REROLL_ACTION,
			"label": "Reroll the relics for %d chips" % int(event.get("reroll_cost")),
		})
	return {"prompt": "Choose a relic.", "actions": actions, "options": options}


func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	var views = ctx["views"]
	var found: Array[Dictionary] = []
	if event == null:
		return found
	for index in _offered_relics(ctx):
		var relic_id := str(event.get(RELIC_ID_PROPERTIES[index]))
		found.append(views.offer("chip", relic_id, _relic_name(relic_id)))
	return found


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id.begins_with(RELIC_PREFIX):
		var offered := _offered_relics(ctx)
		var index := action_id.trim_prefix(RELIC_PREFIX).to_int()
		if index < 0 or index >= offered.size():
			return false
		event.get(RELIC_PROPERTIES[offered[index]]).relic_clicked.emit()
		return true
	if action_id == REROLL_ACTION and _can_reroll(ctx):
		event._on_RerollButton_button_pressed()
		return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var ids := PackedStringArray()
	for property in RELIC_ID_PROPERTIES:
		ids.append(str(event.get(property)))
	return "chips=%d,ids=%s,taken=%s,ist=%d" % [
		int(macro.get_player_chips()),
		"|".join(ids),
		str(bool(event.get("choice_made"))),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _can_reroll(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null or bool(event.get("choice_made")):
		return false
	if int(macro.get_player_chips()) < int(event.get("reroll_cost")):
		return false
	return ctx["views"].is_usable_button(event.get("reroll_button"))


# Indices into RELIC_PROPERTIES for the relics the player can still take, in display order.
func _offered_relics(ctx: Dictionary) -> Array:
	var offered: Array = []
	var event = _event(ctx)
	if event == null or bool(event.get("choice_made")):
		return offered
	var views = ctx["views"]
	for index in RELIC_PROPERTIES.size():
		var relic = event.get(RELIC_PROPERTIES[index])
		if is_instance_valid(relic) and views.is_shown(relic) and views.is_connected_to(relic, "relic_clicked", event, RELIC_CLICK_METHOD):
			offered.append(index)
	return offered


func _relic_name(relic_id: String) -> String:
	var entry: Dictionary = RelicList.relic_dictionary.get(relic_id, {})
	return tr(str(entry.get(DataAccess.NAME, relic_id)))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
