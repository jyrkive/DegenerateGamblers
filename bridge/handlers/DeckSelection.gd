extends RefCounted

const SCENE_CHOICE := "StartingDeckChoice"
const SUIT_CHOICE_NODE := "StartingSuitChoice"
const DECK_CLICK_METHOD := "_on_Card_clicked"
const DIFFICULTY_CLICK_METHOD := "_on_DifficultyChip_card_clicked"
const DECK_PREFIX := "deck:"
const DIFFICULTY_PREFIX := "difficulty:"


func matches(ctx: Dictionary) -> bool:
	return _choice(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "deck_selection"


# The game sets PLAYING once the suit cards have dealt in, and again once a chosen deck has splayed out.
# It sets NO_INTERACTION while a deck is splaying, so a click on a deck is not offered until the screen is ready.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and _choice(ctx) != null


func decision(ctx: Dictionary) -> Dictionary:
	var choice = _choice(ctx)
	var views = ctx["views"]
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	for card in _deck_cards(choice):
		options.append(views.card_view(card, true))
		if _deck_is_offered(views, choice, card):
			var deck_id := str(views.bound_argument(card, "card_clicked", choice, DECK_CLICK_METHOD, 1))
			var deck_name: String = card.get_card_name()
			var deck_label: String = "Play the " + deck_name + ("" if deck_name.to_lower().ends_with("deck") else " deck")
			actions.append({"id": DECK_PREFIX + deck_id, "label": deck_label})
	var chips := _difficulty_chips(ctx)
	for index in chips.size():
		var chip = chips[index]
		if not bool(chip.card_locked):
			actions.append({"id": DIFFICULTY_PREFIX + str(index), "label": "Difficulty: " + chip.get_card_name()})
	if _deck_is_built(choice) and views.is_usable_button(choice.get("deck_confirm_button")):
		actions.append({"id": "confirm_deck", "label": "Confirm the deck"})
	var random_decks: Array = choice.get("starting_cards_for_available_starting_decks")
	if views.is_usable_button(choice.get("choose_random_deck_button")) and not random_decks.is_empty():
		actions.append({"id": "random_deck", "label": "Choose a random deck"})
	if views.is_shown(choice.get("back_button")):
		actions.append({"id": "back", "label": "Go back"})
	return {"prompt": "Choose your deck.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var choice = _choice(ctx)
	if choice == null:
		return false
	if action_id.begins_with(DECK_PREFIX):
		var deck_id := action_id.trim_prefix(DECK_PREFIX)
		for card in _deck_cards(choice):
			if str(ctx["views"].bound_argument(card, "card_clicked", choice, DECK_CLICK_METHOD, 1)) == deck_id:
				card.card_clicked.emit()
				return true
		return false
	if action_id.begins_with(DIFFICULTY_PREFIX):
		var chips := _difficulty_chips(ctx)
		var index := action_id.trim_prefix(DIFFICULTY_PREFIX).to_int()
		if index < 0 or index >= chips.size():
			return false
		chips[index].card_clicked.emit()
		return true
	match action_id:
		"confirm_deck":
			choice._on_DeckConfirmButton_button_pressed()
			return true
		"random_deck":
			choice._on_ChooseRandomDeckButton_button_pressed()
			return true
		"back":
			choice._on_BackButton_pressed()
			return true
		_:
			return false


# A deck click changes the interaction state and the selected deck at once, so the signature changes with it.
# Without these fields, a click whose only effect is the splay looked like "no effect" to the bridge.
func fingerprint(ctx: Dictionary) -> String:
	var choice = _choice(ctx)
	if choice == null:
		return ""
	var views = ctx["views"]
	var built: Array = choice.get("starting_cards")
	return ",".join([
		"ist=%d" % InteractionState.current_state,
		"deck=%s" % str(choice.get("starting_deck_string")),
		"difficulty=%d" % _difficulty_chips(ctx).size(),
		"cards=%d" % built.size(),
		"confirm=%s" % str(views.is_usable_button(choice.get("deck_confirm_button"))),
	])


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


func _choice(ctx: Dictionary) -> Variant:
	var macro: Variant = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, SCENE_CHOICE)


func _deck_cards(choice: Variant) -> Array:
	var cards: Array = []
	var suit_choice = choice.get_node_or_null(SUIT_CHOICE_NODE)
	if suit_choice == null:
		return cards
	for child in suit_choice.get_children():
		if child.get("card_id") != null:
			cards.append(child)
	return cards


# Once a deck is chosen the game hides that card and disconnects the others from the click handler,
# so a deck is offered only while it is still shown, still connected and clickable.
func _deck_is_offered(views: Variant, choice: Variant, card: Variant) -> bool:
	if bool(card.card_locked) or not views.is_shown(card):
		return false
	if not views.is_connected_to(card, "card_clicked", choice, DECK_CLICK_METHOD):
		return false
	return InteractionState.is_object_clickable(card)


# The splay appends one card per id to starting_cards, and the game shows the confirm button only after that.
# Max-cards trimming uses a slice the game sizes differently, so only the non-empty check applies there.
func _deck_is_built(choice: Variant) -> bool:
	var built: Array = choice.get("starting_cards")
	if built.is_empty():
		return false
	if HighStakesUtils.is_modifier_active(HighStakesParams.Modifier.MAX_CARDS_IN_DECK):
		return true
	var expected: Array = choice.get("starting_deck_card_ids")
	return built.size() == expected.size()


func _difficulty_chips(ctx: Dictionary) -> Array:
	var chips: Array = []
	var choice = _choice(ctx)
	if choice == null:
		return chips
	var views = ctx["views"]
	for child in choice.get_children():
		if views.is_connected_to(child, "card_clicked", choice, DIFFICULTY_CLICK_METHOD):
			chips.append(child)
	return chips
