extends RefCounted

const LAND_PROPERTY := "land_card_choice"
const CLICK_METHOD := "_on_Card_clicked"
const LAND_PREFIX := "land:"
const FLOOR_PREFIX := "FLOOR_NAME_"


func matches(ctx: Dictionary) -> bool:
	return _land(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "land_card_choice"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards := _cards(ctx)
	for index in cards.size():
		var card = cards[index]
		options.append(views.card_view(card, false))
		actions.append({"id": LAND_PREFIX + str(index), "label": "Go to " + str(card.get_card_name())})
	return {"prompt": "Choose where to go next.", "actions": actions, "options": options}


# Each choosable land card is a floor: its card_name is FLOOR_NAME_<KEY>, and the floor id is the key in lower case
# (Upward and Downward included). The name is the card's display name.
func offers(ctx: Dictionary) -> Array:
	var views = ctx["views"]
	var found: Array[Dictionary] = []
	for card in _cards(ctx):
		var floor_id := str(card.get("card_name")).trim_prefix(FLOOR_PREFIX).to_lower()
		if floor_id.is_empty():
			continue
		found.append(views.offer("floor", floor_id, str(card.get_card_name())))
	return found


func perform(ctx: Dictionary, action_id: String) -> bool:
	if not action_id.begins_with(LAND_PREFIX):
		return false
	var cards := _cards(ctx)
	var index := action_id.trim_prefix(LAND_PREFIX).to_int()
	if index < 0 or index >= cards.size():
		return false
	cards[index].card_clicked.emit()
	return true


func fingerprint(ctx: Dictionary) -> String:
	var land = _land(ctx)
	if land == null:
		return ""
	return "n=%d,ist=%d" % [_cards(ctx).size(), int(InteractionState.current_state)]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# Only cards still wired to the land handler are choosable; split-mode history cards are disconnected.
func _cards(ctx: Dictionary) -> Array:
	var cards: Array = []
	var land = _land(ctx)
	if land == null:
		return cards
	var views = ctx["views"]
	for child in land.get_children():
		if not is_instance_valid(child) or not child.has_signal("card_clicked"):
			continue
		if views.is_shown(child) and views.is_connected_to(child, "card_clicked", land, CLICK_METHOD):
			cards.append(child)
	return cards


func _land(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["views"].valid_object(macro, LAND_PROPERTY)
