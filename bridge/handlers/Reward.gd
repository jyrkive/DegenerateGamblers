extends RefCounted

const CHOICE_UI := "choice_ui"
const REWARD_CHOICE_NODE := "reward_card_choice"
const SKIP_BUTTON := "skip_rewards_button"
const CARD_PROPERTIES := ["reward_card_1", "reward_card_2", "reward_card_3", "reward_card_4"]
const REWARD_PREFIX := "reward:"
const SKIP_ACTION := "skip_reward"


func matches(ctx: Dictionary) -> bool:
	var ui: Variant = _choice_ui(ctx)
	return ui != null and ctx["views"].is_shown(ui.get(REWARD_CHOICE_NODE))


func phase(_ctx: Dictionary) -> String:
	return "reward"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var ui = _choice_ui(ctx)
	var views = ctx["views"]
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var costs: Array = ui.get("card_reveal_costs")
	for index in CARD_PROPERTIES.size():
		var card = ui.get(CARD_PROPERTIES[index])
		if not is_instance_valid(card) or not views.is_shown(card):
			continue
		options.append(views.card_view(card, false))
		var label: String = "Take " + str(card.get_card_name())
		if bool(card.card_shrouded):
			var cost := int(costs[index]) if index < costs.size() else 0
			label = "Reveal this mystery card for %d chips" % cost
		actions.append({"id": REWARD_PREFIX + str(index), "label": label})
	if views.is_usable_button(ui.get(SKIP_BUTTON)):
		actions.append({"id": SKIP_ACTION, "label": "Skip the rewards"})
	return {"prompt": "Choose a reward.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var ui = _choice_ui(ctx)
	if ui == null:
		return false
	if action_id == SKIP_ACTION:
		ui._on_SkipRewardButton_button_pressed()
		return true
	if not action_id.begins_with(REWARD_PREFIX):
		return false
	var index := action_id.trim_prefix(REWARD_PREFIX).to_int()
	if index < 0 or index >= CARD_PROPERTIES.size():
		return false
	var card = ui.get(CARD_PROPERTIES[index])
	if not is_instance_valid(card):
		return false
	card.card_clicked.emit()
	return true


func fingerprint(ctx: Dictionary) -> String:
	var macro = ctx["macro"]
	return "chips=%d" % int(macro.get_player_chips()) if macro != null else ""


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _choice_ui(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["views"].valid_object(macro, CHOICE_UI)
