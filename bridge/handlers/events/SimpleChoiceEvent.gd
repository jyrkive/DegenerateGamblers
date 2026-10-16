extends RefCounted

const CARD_ARRAY := "card_array"
const EVENT_PREFIX := "event:"
const LEAVE_ACTION := "leave"
const LEAVE_METHODS := {
	"SkipEventButton": "_on_SkipEventButton_button_pressed",
	"LeaveButton": "_on_LeaveButton_button_pressed",
}

# Chip gates from the game's click checks (decompiled events/*.gd). The game runs `chips >= cost` against the
# live cost var on the hosted event before it lets the choice through.
const CHIP_GATES := {
	"EventCounterfeiterCursed": {"EVENT_COUNTERFEITER_CURSED_CHOICE_ONE_NAME": "copy_cost"},
	"EventCounterfeiterIncreaseDecrease": {
		"EVENT_COUNTERFEITER_INCREASE_DECREASE_CHOICE_ONE_NAME": "increase_cost",
		"EVENT_COUNTERFEITER_INCREASE_DECREASE_CHOICE_TWO_NAME": "decrease_cost",
	},
	"EventHaveADrink": {
		"EVENT_HAVE_A_DRINK_CHOICE_TWO_NAME": "choice_two_chip_cost",
		"EVENT_HAVE_A_DRINK_CHOICE_THREE_NAME": "choice_three_chip_cost",
	},
	"EventStayANight": {
		"EVENT_STAY_A_NIGHT_CHOICE_ONE_NAME": "choice_one_cost",
		"EVENT_STAY_A_NIGHT_CHOICE_TWO_NAME": "choice_two_cost",
	},
	"EventTaxes": {"EVENT_TAXES_CHOICE_ONE_NAME": "choice_one_cost"},
}

# Increase/Decrease only lists deck cards from these id arrays (EventCounterfeiterIncreaseDecrease.gd:116-142).
const TARGET_ARRAYS := {
	"EVENT_COUNTERFEITER_INCREASE_DECREASE_CHOICE_ONE_NAME": "standard_card_ids_that_can_be_increased",
	"EVENT_COUNTERFEITER_INCREASE_DECREASE_CHOICE_TWO_NAME": "standard_card_ids_that_can_be_decreased",
}


func matches(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return event != null and event.get(CARD_ARRAY) is Array and not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var hosted = _hosted(event)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards: Array = event.get(CARD_ARRAY)
	for index in cards.size():
		var card = cards[index]
		if not is_instance_valid(card) or bool(card.card_locked):
			continue
		var option_name: String = card.get_card_name()
		options.append({"name": option_name, "text": views.plain_text(views.card_description(card))})
		if _is_legal(ctx, hosted, card):
			actions.append({"id": EVENT_PREFIX + str(index + 1), "label": option_name})
	if _leave_method(views, hosted) != "":
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return {"prompt": "Choose one.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	var hosted = _hosted(event)
	if action_id == LEAVE_ACTION:
		var method := _leave_method(ctx["views"], hosted)
		if method == "":
			return false
		hosted.call(method)
		return true
	if not action_id.begins_with(EVENT_PREFIX):
		return false
	var cards: Array = event.get(CARD_ARRAY)
	var position := action_id.trim_prefix(EVENT_PREFIX).to_int() - 1
	if position < 0 or position >= cards.size():
		return false
	var card = cards[position]
	if not is_instance_valid(card) or not _is_legal(ctx, hosted, card):
		return false
	card.card_clicked.emit()
	return true


# Chips, deck size and the state are in the key so that each pick changes the fingerprint, even for repeatable events.
func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	return "%s:chips=%d,cards=%d,deck=%d,ist=%d" % [
		_event_name(_hosted(event)),
		int(macro.get_player_chips()),
		(event.get(CARD_ARRAY) as Array).size(),
		(macro.player_deck as Array).size(),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# Mirrors the game's own refusal checks for the hosted event, so the policy does not offer a choice the game rejects.
# Choices with no rule here (and events whose host cannot be found) are offered as before.
func _is_legal(ctx: Dictionary, hosted, card) -> bool:
	if not is_instance_valid(hosted):
		return true
	var macro = ctx["macro"]
	var card_name := str(card.card_name)
	match _event_name(hosted):
		"EventCounterfeiterFlip":
			return _flip_is_legal(hosted, macro)
		"EventCounterfeiterSticker":
			return _sticker_is_legal(hosted, macro)
		"EventSurrounded":
			return _surrounded_is_legal(card_name, macro)
	var gates: Dictionary = CHIP_GATES.get(_event_name(hosted), {})
	if gates.has(card_name) and int(macro.get_player_chips()) < int(hosted.get(gates[card_name])):
		return false
	if TARGET_ARRAYS.has(card_name) and not _has_target(macro, hosted.get(TARGET_ARRAYS[card_name])):
		return false
	return true


# EventCounterfeiterFlip.gd:121-131: a deck card of the offered kind must exist, and chips must be strictly above the cost.
func _flip_is_legal(hosted, macro) -> bool:
	var cost := int(hosted.get("current_flip_cost"))
	var pool := "tarot_cards_in_deck" if cost != int(hosted.get("non_tarot_flip_cost")) else "non_tarot_cards_in_deck"
	return (hosted.get(pool) as Array).size() > 0 and int(macro.get_player_chips()) > cost


# EventCounterfeiterSticker.gd:140-157: a deck card without a sticker must exist, and chips must be strictly above chip_cost.
func _sticker_is_legal(hosted, macro) -> bool:
	if int(macro.get_player_chips()) <= int(hosted.get("chip_cost")):
		return false
	for sticker in macro.player_counterfeited_sticker as Array:
		if not (sticker as Dictionary).has("art_index"):
			return true
	return false


# EventSurrounded.gd:100-110 (Distract needs a deck card) and :123-130 (Reject needs a lucky charm).
func _surrounded_is_legal(card_name: String, macro) -> bool:
	if card_name == "EVENT_SURROUNDED_CHOICE_TWO_NAME":
		return (macro.player_deck as Array).size() > 0
	if card_name == "EVENT_SURROUNDED_CHOICE_THREE_NAME":
		var charms = macro.lucky_charm_controller
		return charms != null and (charms.lucky_charm_list as Array).size() > 0
	return true


func _has_target(macro, target_ids) -> bool:
	if not target_ids is Array:
		return false
	for card_id in macro.player_deck as Array:
		if (target_ids as Array).has(card_id):
			return true
	return false


func _leave_method(views, hosted) -> String:
	if not is_instance_valid(hosted):
		return ""
	for button_name in LEAVE_METHODS:
		if views.is_usable_button(hosted.get_node_or_null(button_name)) and hosted.has_method(LEAVE_METHODS[button_name]):
			return LEAVE_METHODS[button_name]
	return ""


func _event_name(hosted) -> String:
	if not is_instance_valid(hosted):
		return ""
	var attached: Script = hosted.get_script()
	if attached == null:
		return ""
	return attached.resource_path.get_file().get_basename()


func _is_blocking_state() -> bool:
	var state := InteractionState.current_state
	return state == InteractionState.States.CHOOSING or state == InteractionState.States.PREVIEWING or state == InteractionState.States.PEEKING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	for child in macro.get_children():
		if child.is_in_group("events") and child.get(CARD_ARRAY) is Array:
			return child
	return null


# SimpleChoiceEvent adds the game's own event script as a child: its choice_dictionary, cost vars, skip button and
# _on_Card_clicked live there. Card nodes are children too, but they carry no choice_dictionary.
func _hosted(event) -> Variant:
	if not is_instance_valid(event):
		return null
	for child in event.get_children():
		if child.get("choice_dictionary") != null:
			return child
	return null
