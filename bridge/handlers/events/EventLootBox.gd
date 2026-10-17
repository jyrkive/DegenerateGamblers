extends RefCounted

const EVENT_NAME := "EventLootBox"
const OPEN_METHOD := "_on_OpenLootBoxCard_card_clicked"
const REWARD_METHOD := "_on_RewardCard_card_clicked"
const POTION_METHOD := "_on_HealPotion_potion_clicked"
const POTION2_METHOD := "_on_HealPotion2_potion_clicked"
const OPEN_ACTION := "open"
const LEAVE_ACTION := "leave"
const TAKE_ACTION := "take"
const FORFEIT_ACTION := "forfeit"


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# The box, the prize and the potions are gated on the game's own state: the box needs chips and no rewards left,
# a potion needs is_clickable (the game's handler does not check it), and the skip buttons are hidden during a spin.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	var box = event.get("open_loot_box_card")
	if is_instance_valid(box) and views.is_shown(box):
		options.append({"name": "Loot box", "text": views.plain_text(views.card_description(box))})
	var reward = event.get("reward_card")
	if is_instance_valid(reward) and views.is_shown(reward) and bool(event.get("reward_card_available")):
		var reward_option := {"name": reward.get_card_name(), "text": views.plain_text(views.card_description(reward))}
		# The take option carries the reward card, when its identity is shown.
		var reward_view: Dictionary = views.card_view(reward, false)
		if not reward_view.has("hidden"):
			reward_option["cards"] = [reward_view]
		options.append(reward_option)
	var actions: Array[Dictionary] = []
	for action in _legal_actions(ctx):
		actions.append(action)
	return {"prompt": "Open a loot box, or take the rewards it has given you.", "actions": actions, "options": options}


# The reward card is offered once the box is open (reward_card_available), like its option above.
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null or not bool(event.get("reward_card_available")):
		return []
	var reward = event.get("reward_card")
	if not is_instance_valid(reward):
		return []
	return ctx["views"].card_offers([reward])


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	for action in _legal_actions(ctx):
		if action["id"] != action_id:
			continue
		match action_id:
			OPEN_ACTION:
				event.get("open_loot_box_card").card_clicked.emit()
			LEAVE_ACTION:
				event._on_SkipRewardButton_button_pressed()
			TAKE_ACTION:
				event.get("reward_card").card_clicked.emit()
			FORFEIT_ACTION:
				event._on_SkipRewardCardButton_button_pressed()
			"drink_1":
				event.get_node("HealPotion").potion_clicked.emit()
			"drink_2":
				event.get_node("HealPotion2").potion_clicked.emit()
			_:
				return false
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
	return "chips=%d,cost=%d,left=%d,reward=%s,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("current_loot_box_cost")),
		int(event.get("number_rewards_left")),
		str(bool(event.get("reward_card_available"))),
		",".join(ids),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# The actions the game would accept now, in display order.
func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var event = _event(ctx)
	var actions: Array[Dictionary] = []
	if event == null:
		return actions
	if _open_legal(ctx):
		actions.append({
			"id": OPEN_ACTION,
			"label": "Open a loot box for %d chips" % int(event.get("current_loot_box_cost")),
		})
	if _take_legal(ctx):
		actions.append({"id": TAKE_ACTION, "label": "Take " + event.get("reward_card").get_card_name()})
	if _drink_legal(ctx, "HealPotion", POTION_METHOD):
		actions.append({"id": "drink_1", "label": "Drink the first healing potion (heal 1-4 HP)"})
	if _drink_legal(ctx, "HealPotion2", POTION2_METHOD):
		actions.append({"id": "drink_2", "label": "Drink the second healing potion (heal 1-4 HP)"})
	if _forfeit_legal(ctx):
		actions.append({"id": FORFEIT_ACTION, "label": "Forfeit the remaining rewards"})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


func _open_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var macro = ctx["macro"]
	var views = ctx["views"]
	var box = event.get("open_loot_box_card")
	if int(event.get("number_rewards_left")) != 0 or int(macro.get_player_chips()) < int(event.get("current_loot_box_cost")):
		return false
	return is_instance_valid(box) and views.is_shown(box) and views.is_connected_to(box, "card_clicked", event, OPEN_METHOD)


func _take_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	var reward = event.get("reward_card")
	if not bool(event.get("reward_card_available")) or not is_instance_valid(reward):
		return false
	return ctx["views"].is_shown(reward) and ctx["views"].is_connected_to(reward, "card_clicked", event, REWARD_METHOD)


func _drink_legal(ctx: Dictionary, potion_name: String, method: String) -> bool:
	var event = _event(ctx)
	var potion = event.get_node_or_null(potion_name)
	if potion == null or not is_instance_valid(potion) or not bool(potion.get("is_clickable")):
		return false
	return ctx["views"].is_shown(potion) and ctx["views"].is_connected_to(potion, "potion_clicked", event, method)


func _forfeit_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipRewardCardButton"))


func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipRewardButton"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
