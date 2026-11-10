extends RefCounted

const EVENT_NAME := "EventCounterfeiterFlip"
const CLICK_METHOD := "_on_FlipTarotCard_clicked"
const FLIP_ACTION := "flip"
const LEAVE_ACTION := "leave"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The flip card is ready once the start dialogue clears (EventCounterfeiterFlip.gd:111-115).
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	var card = event.get("choice_card")
	if is_instance_valid(card) and views.is_shown(card):
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
	return {"prompt": "Flip a card. The counterfeit is made with a chip cost.", "actions": _legal_actions(ctx), "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == FLIP_ACTION:
		if not _flip_legal(ctx):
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
	return "chips=%d,cost=%d,tarot=%d,non_tarot=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("current_flip_cost")),
		(event.get("tarot_cards_in_deck") as Array).size(),
		(event.get("non_tarot_cards_in_deck") as Array).size(),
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
	if _flip_legal(ctx):
		var cost := int(event.get("current_flip_cost"))
		var target := "non-tarot" if cost == int(event.get("non_tarot_flip_cost")) else "tarot"
		actions.append({"id": FLIP_ACTION, "label": "Flip a %s card for %d chips" % [target, cost]})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


# The game refuses the flip when there is no card of the chosen kind, and it needs chips at least the cost
# (EventCounterfeiterFlip.gd:118-131; strictly above the cost before v2.0.8.1).
func _flip_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var views = ctx["views"]
	var card = event.get("choice_card")
	if not is_instance_valid(card) or not views.is_shown(card):
		return false
	if not views.is_connected_to(card, "card_clicked", event, CLICK_METHOD):
		return false
	var cost := int(event.get("current_flip_cost"))
	var is_non_tarot := cost == int(event.get("non_tarot_flip_cost"))
	var candidates: Array = event.get("non_tarot_cards_in_deck") if is_non_tarot else event.get("tarot_cards_in_deck")
	if candidates.is_empty():
		return false
	return int(macro.get_player_chips()) >= cost


func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipEventButton"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
