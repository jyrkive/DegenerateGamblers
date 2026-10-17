extends RefCounted

const EVENT_NAME := "EventLuckyCharmReward"
const CHOICE_PROPERTIES := ["choice_1", "choice_2", "choice_3"]
const CHARM_CLICK_METHOD := "_on_LuckyCharm_clicked"
const CHARM_PREFIX := "charm:"
const SWAP_ACTION := "swap_chip"
const SKIP_ACTION := "skip"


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
	var charms := _charms(ctx)
	for index in charms.size():
		var view: Dictionary = views.charm_view(charms[index])
		options.append({"name": view["name"], "text": view["text"]})
		actions.append({"id": CHARM_PREFIX + str(index), "label": "Take " + str(view["name"])})
	if _can_swap(ctx):
		actions.append({
			"id": SWAP_ACTION,
			"label": "Swap your unique chip for %d chips" % int(event.get("unique_chip_swap_cost")),
		})
	if views.is_usable_button(event.get("leave_button")):
		actions.append({"id": SKIP_ACTION, "label": "Skip this reward"})
	return {"prompt": "Choose a lucky charm.", "actions": actions, "options": options}


# The offered charms, and the chip the swap would give (the unique chip the event shows beside the swap button). The
# swap is offered until it has been used; its affordability is not checked.
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var views = ctx["views"]
	var found: Array[Dictionary] = []
	if event == null:
		return found
	for charm in _charms(ctx):
		var view: Dictionary = views.charm_view(charm)
		found.append(views.offer("charm", str(view["id"]), str(view["name"])))
	if macro != null and not bool(macro.unique_chip_swapped) and views.is_shown(event.get("swap_button")):
		var chip = views.valid_object(event, "unique_chip")
		var chip_id := "" if chip == null else str(chip.get("this_relic_id"))
		if not chip_id.is_empty():
			found.append(views.offer("chip", chip_id, views.relic_name(chip_id)))
	return found


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id.begins_with(CHARM_PREFIX):
		var charms := _charms(ctx)
		var index := action_id.trim_prefix(CHARM_PREFIX).to_int()
		if index < 0 or index >= charms.size():
			return false
		charms[index].lucky_charm_clicked.emit()
		return true
	match action_id:
		SWAP_ACTION:
			event._on_SwapButton_pressed()
			return true
		SKIP_ACTION:
			event._on_SkipEventButton_button_pressed()
			return true
		_:
			return false


func fingerprint(ctx: Dictionary) -> String:
	var macro = ctx["macro"]
	if macro == null:
		return ""
	return "chips=%d,swapped=%s" % [int(macro.get_player_chips()), str(macro.unique_chip_swapped)]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _can_swap(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null or bool(macro.unique_chip_swapped):
		return false
	if int(macro.get_player_chips()) < int(event.get("unique_chip_swap_cost")):
		return false
	return ctx["views"].is_usable_button(event.get("swap_button"))


func _charms(ctx: Dictionary) -> Array:
	var charms: Array = []
	var event = _event(ctx)
	if event == null:
		return charms
	var views = ctx["views"]
	for property in CHOICE_PROPERTIES:
		var charm = event.get(property)
		if is_instance_valid(charm) and views.is_shown(charm) and views.is_connected_to(charm, "lucky_charm_clicked", event, CHARM_CLICK_METHOD):
			charms.append(charm)
	return charms


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
