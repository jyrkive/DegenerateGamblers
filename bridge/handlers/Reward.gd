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
	var chips := _chips(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	# An absent slot is no option, so the slot is not the option's position. optionActions gives each option's pick.
	var option_actions: Array = []
	for index in CARD_PROPERTIES.size():
		var card = ui.get(CARD_PROPERTIES[index])
		if not is_instance_valid(card) or not views.is_shown(card):
			continue
		options.append(views.card_view(card, false))
		var action_id := REWARD_PREFIX + str(index)
		# A shrouded card is taken only after it is revealed. Its real name must not be read before that.
		if bool(card.card_shrouded):
			var cost := _reveal_cost(ui, index)
			if cost >= 0 and chips >= cost:
				actions.append({"id": action_id, "label": "Reveal the mystery card (costs %d chips)" % cost})
				option_actions.append(action_id)
			else:
				option_actions.append(null)
			continue
		var label := "Take the face-down card" if bool(card.card_facedown) else "Take " + str(card.get_card_name())
		actions.append({"id": action_id, "label": label})
		option_actions.append(action_id)
	if views.is_usable_button(ui.get(SKIP_BUTTON)):
		actions.append({"id": SKIP_ACTION, "label": "Skip the rewards"})
	return {"prompt": "Choose a reward.", "actions": actions, "options": options, "optionActions": option_actions}


# The reward cards on screen. Shrouded and face-down cards are not offered, because their identity is hidden.
func offers(ctx: Dictionary) -> Array:
	var ui = _choice_ui(ctx)
	if ui == null:
		return []
	var views = ctx["views"]
	var cards: Array = []
	for property in CARD_PROPERTIES:
		cards.append(ui.get(property))
	return views.card_offers(cards)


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


# Chips, the game's interaction state, the skip button's disabled state, and each reward card's shroud state: a reveal
# changes the shroud without changing the card's place, and the skip button can change without any card changing.
func fingerprint(ctx: Dictionary) -> String:
	var ui = _choice_ui(ctx)
	if ui == null:
		return ""
	var parts: Array[String] = ["chips=%d" % _chips(ctx), "state=%d" % int(InteractionState.current_state)]
	var skip_button: Variant = ui.get(SKIP_BUTTON)
	var skip_disabled: bool = is_instance_valid(skip_button) and (skip_button as Object).get("is_disabled") == true
	parts.append("skip_disabled=%s" % str(skip_disabled))
	for property in CARD_PROPERTIES:
		var card = ui.get(property)
		parts.append("-" if not is_instance_valid(card) else "%s/%s" % [str(bool(card.card_shrouded)), str(bool(card.card_facedown))])
	return ",".join(parts)


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _choice_ui(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["views"].valid_object(macro, CHOICE_UI)


func _chips(ctx: Dictionary) -> int:
	var macro = ctx["macro"]
	return int(macro.get_player_chips()) if macro != null else 0


# The chip cost to reveal the reward at index, or -1 when the screen does not list it.
func _reveal_cost(ui: Variant, index: int) -> int:
	var costs: Variant = ui.get("card_reveal_costs")
	if typeof(costs) != TYPE_ARRAY or index >= costs.size():
		return -1
	return int(costs[index])
