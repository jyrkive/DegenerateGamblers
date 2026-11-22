extends RefCounted

const CARD_ARRAY := "card_array"
const EVENT_PREFIX := "event:"
const LEAVE_ACTION := "leave"
const LOYALTY_CARD_ID := "149"
const CHANGE_DIRECTION_EVENT := "EventChangeDirection"
const CHANGE_DIRECTION_SPLIT := "EVENT_CHANGE_DIRECTION_CHOICE_ONE_NAME"
const CHANGE_DIRECTION_STAY := "EVENT_CHANGE_DIRECTION_CHOICE_TWO_NAME"
# The two floors the Secret Passage joins: the floor id (RoomList.FLOOR_NAME_*) and the translation key of its name.
const PASSAGE_FLOORS := {
	"vip_area": "FLOOR_NAME_VIP_AREA",
	"underground_casino": "FLOOR_NAME_UNDERGROUND_CASINO",
}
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

# Layoffs shows, beside each option, the cards its text names: Keep Left keeps the left set, Keep Right keeps the right set
# and Mass Layoffs removes both (EventLayoffs.gd:137-161). The option text is unchanged.
const LAYOFFS_EVENT := "EventLayoffs"
const LAYOFFS_DEAL_SIZE := 6
const LAYOFFS_OPTION_SETS := {
	"EVENT_LAYOFFS_CHOICE_ONE_NAME": ["left_set"],
	"EVENT_LAYOFFS_CHOICE_TWO_NAME": ["right_set"],
	"EVENT_LAYOFFS_CHOICE_THREE_NAME": ["left_set", "right_set"],
}

# Hosts that show one block of cards above the options. The array lives on the hosted event.
const SHOWN_CARD_HOSTS := {
	"EventTrolleyProblem": {"array": "cards_to_lose", "label": "Cards at risk"},
	"EventTaxes": {"array": "cursed_cards", "label": "Cards on offer (one is taken at random)"},
	"EventCounterfeiterCursed": {"array": "cursed_cards", "label": "Cards on offer (one is taken at random)"},
}

# The event and the option cards of the last choice. While the same cards are still in play the node has not moved on,
# even if the game reads PLAYING again: a Layoffs burn changes the deck size, so the fingerprint alone would re-offer it.
var _chosen_event_id := 0
var _chosen_key := ""


func matches(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	return event != null and event.get(CARD_ARRAY) is Array and not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "event"


func is_ready(ctx: Dictionary) -> bool:
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	var event = _event(ctx)
	var hosted = _hosted(event)
	if event == null or not is_instance_valid(hosted):
		return true
	if _is_chosen(ctx, event, hosted):
		return false
	var views = ctx["views"]
	if _event_name(hosted) == LAYOFFS_EVENT:
		return _layoffs_ready(ctx, hosted, views)
	if SHOWN_CARD_HOSTS.has(_event_name(hosted)):
		return _shown_ready(hosted, views)
	return true


func event_node(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	return event if is_instance_valid(event) else null


func ends_event(action_id: String) -> bool:
	return action_id == LEAVE_ACTION


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var event = _event(ctx)
	var hosted = _hosted(event)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards: Array = event.get(CARD_ARRAY)
	# A locked or invalid card is no option, so the card's place is not the option's position. optionActions gives each option's pick.
	var option_actions: Array = []
	for index in cards.size():
		var card = cards[index]
		if not is_instance_valid(card) or bool(card.card_locked):
			continue
		var option_name: String = card.get_card_name()
		var option: Dictionary = {"name": option_name, "text": views.plain_text(views.card_description(card))}
		# The option sets are keyed by the card's translation key (card_name), not by the displayed name.
		var option_key := str(card.card_name)
		if _event_name(hosted) == LAYOFFS_EVENT and LAYOFFS_OPTION_SETS.has(option_key):
			option["cards"] = _option_cards(hosted, option_key, views)
		options.append(option)
		var option_action: Variant = null
		if _is_legal(ctx, hosted, card):
			option_action = EVENT_PREFIX + str(index + 1)
			actions.append({"id": option_action, "label": option_name})
		option_actions.append(option_action)
	if _leave_method(views, hosted) != "":
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	var result: Dictionary = {"prompt": "Choose one.", "actions": actions, "options": options, "optionActions": option_actions}
	var shown := _shown_cards(hosted, views)
	if not shown.is_empty():
		result["shownCards"] = shown
	return result


# Two hosted events name a card the player can take, though it is not one of the options: Have A Drink gives the
# Loyalty Card (149), and Surrounded gives the random card it picked (random_card_id on the hosted event).
func offers(ctx: Dictionary) -> Array:
	var views = ctx["views"]
	var event = _event(ctx)
	var hosted = _hosted(event)
	var found: Array[Dictionary] = []
	if not is_instance_valid(hosted):
		return found
	if _event_name(hosted) == CHANGE_DIRECTION_EVENT:
		return _passage_offers(ctx, event)
	var card_id := ""
	match _event_name(hosted):
		"EventHaveADrink":
			card_id = LOYALTY_CARD_ID
		"EventSurrounded":
			var random_id: Variant = hosted.get("random_card_id")
			card_id = str(random_id) if typeof(random_id) == TYPE_STRING else ""
	if not card_id.is_empty():
		var view: Dictionary = views.card_view_from_id(card_id, false, null)
		found.append(views.offer("card", card_id, str(view["name"])))
	return found


# The Secret Passage (EventChangeDirection) takes a floor with each option: Split takes the other floor and Stay keeps the
# current one. One offer per option that decision() lists, in the same order, so the resolver can pair them up. Nothing is
# offered when the current floor cannot be read.
func _passage_offers(ctx: Dictionary, event) -> Array:
	var found: Array[Dictionary] = []
	var macro = ctx["macro"]
	if not is_instance_valid(event) or not is_instance_valid(macro):
		return found
	var here_value: Variant = macro.get("floor_name")
	if typeof(here_value) != TYPE_STRING or not PASSAGE_FLOORS.has(here_value):
		return found
	var here := str(here_value)
	var other := "underground_casino" if here == "vip_area" else "vip_area"
	var views = ctx["views"]
	var cards: Array = event.get(CARD_ARRAY)
	for card in cards:
		if not is_instance_valid(card) or bool(card.card_locked):
			continue
		var floor_id := ""
		var card_key := str(card.card_name)
		if card_key == CHANGE_DIRECTION_SPLIT:
			floor_id = other
		elif card_key == CHANGE_DIRECTION_STAY:
			floor_id = here
		if floor_id.is_empty():
			continue
		var floor_name: String = tr(PASSAGE_FLOORS[floor_id])
		found.append(views.offer("floor", floor_id, floor_name))
	return found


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
	_chosen_event_id = event.get_instance_id()
	_chosen_key = _choice_key(ctx, event, hosted)
	_watch_picker_dismissal(hosted)
	card.card_clicked.emit()
	return true


# A click can open a dismissable picker (Increase/Decrease, Sticker, Flip, ...). Backing out of it spends nothing, so chips and
# cards are as they were and the choice would read as still made. The picker's preview_dismissed signal ends the choice.
func _watch_picker_dismissal(hosted) -> void:
	if not is_instance_valid(hosted):
		return
	var picker: Variant = hosted.get("choice_controller")
	if not is_instance_valid(picker) or not picker.has_signal("preview_dismissed"):
		return
	if not picker.is_connected("preview_dismissed", _on_picker_dismissed):
		picker.connect("preview_dismissed", _on_picker_dismissed, CONNECT_ONE_SHOT)


func _on_picker_dismissed() -> void:
	_chosen_event_id = 0
	_chosen_key = ""


# Chips, deck size and the state are in the key so that each pick changes the fingerprint, even for repeatable events.
func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var base := "%s:chips=%d,cards=%d,deck=%d,ist=%d" % [
		_event_name(_hosted(event)),
		int(macro.get_player_chips()),
		(event.get(CARD_ARRAY) as Array).size(),
		(macro.player_deck as Array).size(),
		int(InteractionState.current_state),
	]
	var hosted = _hosted(event)
	var sizes := _set_sizes(hosted)
	if sizes != "":
		base += "," + sizes
	# A choice that was just made changes the fingerprint at once, so the act result does not reuse the settled decision.
	if _is_chosen(ctx, event, hosted):
		base += ",chosen"
	return base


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


# Layoffs: the deal is min(6, non-tarot non-foil deck cards) and every dealt card must be still.
func _layoffs_ready(ctx: Dictionary, hosted, views) -> bool:
	var left: Array = hosted.get("left_set")
	var right: Array = hosted.get("right_set")
	if left.size() + right.size() != _layoffs_deal_size(ctx["macro"]):
		return false
	return _all_still(left, views) and _all_still(right, views)


func _layoffs_deal_size(macro) -> int:
	var deck: Array = macro.player_deck
	var foil: Array = macro.player_foil_cards
	var eligible := 0
	for index in deck.size():
		if CardGroups.TAROT.has(deck[index]):
			continue
		if index < foil.size() and bool(foil[index]):
			continue
		eligible += 1
	return mini(LAYOFFS_DEAL_SIZE, eligible)


func _shown_ready(hosted, views) -> bool:
	var cards: Array = hosted.get(SHOWN_CARD_HOSTS[_event_name(hosted)]["array"])
	return not cards.is_empty() and _all_still(cards, views)


func _all_still(cards: Array, views) -> bool:
	for card in cards:
		if not is_instance_valid(card) or views.is_card_moving(card):
			return false
	return true


func _option_cards(hosted, option_name: String, views) -> Array:
	var cards: Array = []
	for set_name in LAYOFFS_OPTION_SETS[option_name]:
		cards.append_array(_visible_views(hosted.get(set_name), views))
	return cards


func _shown_cards(hosted, views) -> Array:
	if not is_instance_valid(hosted) or not SHOWN_CARD_HOSTS.has(_event_name(hosted)):
		return []
	var spec: Dictionary = SHOWN_CARD_HOSTS[_event_name(hosted)]
	var cards := _visible_views(hosted.get(spec["array"]), views)
	if cards.is_empty():
		return []
	return [{"label": spec["label"], "cards": cards}]


# The set cards of an event, as views. The set arrays are read with plain get() reads, and a card is skipped when it is
# invalid, off the tree, hidden or queued for deletion: a card that has left the scene must not be touched.
func _visible_views(cards, views) -> Array:
	var result: Array = []
	if not cards is Array:
		return result
	for card in cards:
		if not is_instance_valid(card) or not card is Node:
			continue
		var node := card as Node
		if not node.is_inside_tree() or node.is_queued_for_deletion():
			continue
		if not (card is CanvasItem and (card as CanvasItem).is_visible_in_tree()):
			continue
		result.append(views.card_view(card, true))
	return result


func _set_sizes(hosted) -> String:
	if not is_instance_valid(hosted):
		return ""
	if _event_name(hosted) == LAYOFFS_EVENT:
		return "left=%d,right=%d" % [(hosted.get("left_set") as Array).size(), (hosted.get("right_set") as Array).size()]
	if SHOWN_CARD_HOSTS.has(_event_name(hosted)):
		return "shown=%d" % (hosted.get(SHOWN_CARD_HOSTS[_event_name(hosted)]["array"]) as Array).size()
	return ""


func _is_chosen(ctx: Dictionary, event, hosted) -> bool:
	return event.get_instance_id() == _chosen_event_id and _choice_key(ctx, event, hosted) == _chosen_key


func _choice_key(ctx: Dictionary, event, hosted) -> String:
	var ids := ""
	for card in event.get(CARD_ARRAY) as Array:
		if is_instance_valid(card):
			ids += str(card.get_instance_id()) + ","
	return "%s:chips=%d,cards=%s" % [_event_name(hosted), int(ctx["macro"].get_player_chips()), ids]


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
