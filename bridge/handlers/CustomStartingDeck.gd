extends RefCounted

# The High Stakes starting-deck draft (interfaces/CustomStartingDeck.gd). It is the starting-deck selection, so it
# reports phase deck_selection. Ten picks of three options, then a confirm button over the splayed deck.
const NODE_NAME := "CustomStartingDeck"
const CLICK_METHOD := "_on_Card_clicked"
const CONFIRM_METHOD := "_on_DeckConfirmButton_button_pressed"
const DRAFT_PREFIX := "draft:"
const CONFIRM_ACTION := "confirm_draft"


func matches(ctx: Dictionary) -> bool:
	return _draft(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "deck_selection"


# Draft options are clickable once the deal has finished (PLAYING on the first card, CustomStartingDeck.gd:179), and the
# confirm button is enabled after the splay. The bridge waits while the cards are moving.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	for card in _offers(ctx):
		options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
	return {
		"prompt": "Draft your starting deck: pick one card from each set of three, then confirm.",
		"actions": _legal_actions(ctx),
		"options": options,
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var draft = _draft(ctx)
	if draft == null:
		return false
	if action_id == CONFIRM_ACTION:
		if not _confirm_legal(ctx):
			return false
		draft._on_DeckConfirmButton_button_pressed()
		return true
	if action_id.begins_with(DRAFT_PREFIX):
		var index := int(action_id.trim_prefix(DRAFT_PREFIX))
		var offers := _offers(ctx)
		if index < 0 or index >= offers.size():
			return false
		var card = offers[index]
		if not _pick_legal(ctx, card):
			return false
		card.card_clicked.emit()
		return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var draft = _draft(ctx)
	var macro = ctx["macro"]
	if draft == null or macro == null:
		return ""
	var ids := PackedStringArray()
	for action in _legal_actions(ctx):
		ids.append(str(action["id"]))
	var names := PackedStringArray()
	for card in _offers(ctx):
		names.append(str(card.card_id))
	return "deck=%d,cards_chosen=%d,offers=%s,legal=%s,ist=%d" % [
		(macro.player_deck as Array).size(),
		int(draft.get("card_count")),
		",".join(names),
		",".join(ids),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var offers := _offers(ctx)
	for index in offers.size():
		if _pick_legal(ctx, offers[index]):
			actions.append({"id": DRAFT_PREFIX + str(index), "label": "Draft %s" % offers[index].get_card_name()})
	if _confirm_legal(ctx):
		actions.append({"id": CONFIRM_ACTION, "label": "Confirm the starting deck"})
	return actions


# The draft options are the interface's own Card children that are still wired to the pick handler. Once a pick is made
# the others are freed, and the splayed deck cards are never wired to it (CustomStartingDeck.gd:266-288).
func _offers(ctx: Dictionary) -> Array:
	var draft = _draft(ctx)
	var views = ctx["views"]
	var offers: Array = []
	if draft == null:
		return offers
	for child in draft.find_children("*", "Card", false, false):
		if is_instance_valid(child) and views.is_shown(child) and views.is_connected_to(child, "card_clicked", draft, CLICK_METHOD):
			offers.append(child)
	return offers


func _pick_legal(ctx: Dictionary, card) -> bool:
	if card == null or not is_instance_valid(card) or not ctx["views"].is_shown(card):
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", _draft(ctx), CLICK_METHOD)


func _confirm_legal(ctx: Dictionary) -> bool:
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	var draft = _draft(ctx)
	var button = draft.get_node_or_null("DeckConfirmButton")
	if not ctx["views"].is_usable_button(button):
		return false
	return ctx["views"].is_connected_to(button, "button_pressed", draft, CONFIRM_METHOD)


func _draft(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, NODE_NAME)
