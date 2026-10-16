extends RefCounted

# The ChoiceController picker. The active picker is found through its displayed cards: any visible
# card in the "choices" group whose parent is a ChoiceController. This covers the encounter picker, the
# macro-level event pickers and pickers owned by an event node. Room and reward cards are excluded
# because their parents are not ChoiceControllers.
# Two selection methods are handled: the card picker (real cards to choose from) and the action picker
# (event cards such as the Rules Card options, which are described by their name and text).
const CONTROLLER_SCRIPT := "ChoiceController.gd"
const CARDS_GROUP := "choices"
const CARD_PICKER_METHOD := "_on_Player_card_choice_selected"
const ACTION_PICKER_METHOD := "_on_Player_action_choice_selected"
const SELECT_METHODS := [CARD_PICKER_METHOD, ACTION_PICKER_METHOD]
const SELECT_ARGUMENT := 0
const CHOOSE_PREFIX := "choose:"
const BACK_ACTION := "back"
const PHASE_ENCOUNTER_CHOICE := "encounter_choice"
const PHASE_EVENT_CHOICE := "event_choice"
const SOURCE_DECK := "deck"
# Encounter piles that can hold a picked card, in the order they are searched (Notes 2b.10). Each pair is
# the DeckController property and the SideState zone name. sleeve_pile is the hand.
const SOURCE_ZONES := [
	["play_pile", "playPile"],
	["discard_pile", "discardPile"],
	["sleeve_pile", "hand"],
	["draw_pile", "drawPile"],
	["burn_pile", "burnPile"],
]
const ZONE_PHRASES := {
	"playPile": "play pile",
	"discardPile": "discard pile",
	"hand": "hand",
	"drawPile": "draw pile",
	"burnPile": "burn pile",
	"deck": "deck",
}


func matches(ctx: Dictionary) -> bool:
	return _controller(ctx) != null


func phase(ctx: Dictionary) -> String:
	if _is_encounter_controller(ctx, _controller(ctx)):
		return PHASE_ENCOUNTER_CHOICE
	return PHASE_EVENT_CHOICE


func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.CHOOSING and not _cards(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var views = ctx["views"]
	var controller = _controller(ctx)
	var actions: Array[Dictionary] = []
	var options: Array[Dictionary] = []
	var cards := _cards(ctx)
	var phase_name := phase(ctx)
	for index in cards.size():
		var view: Dictionary = _option_view(ctx, cards[index], controller, phase_name)
		options.append(view)
		var label := "Choose " + str(view.get("name", "a card")) + _source_suffix(view)
		actions.append({"id": CHOOSE_PREFIX + str(index), "label": label})
	if views.is_usable_button(controller.get("back_button")):
		actions.append({"id": BACK_ACTION, "label": "Go back"})
	var prompt: String = views.localised_label(controller.get("action_explanation_label"))
	return {"prompt": prompt if not prompt.is_empty() else "Choose a card.", "actions": actions, "options": options}


func perform(ctx: Dictionary, action_id: String) -> bool:
	if action_id == BACK_ACTION:
		var controller = _controller(ctx)
		if controller == null or not ctx["views"].is_usable_button(controller.get("back_button")):
			return false
		controller._on_BackButton_pressed()
		return true
	if not action_id.begins_with(CHOOSE_PREFIX):
		return false
	var cards := _cards(ctx)
	var index := action_id.trim_prefix(CHOOSE_PREFIX).to_int()
	if index < 0 or index >= cards.size():
		return false
	cards[index].card_clicked.emit()
	return true


func fingerprint(ctx: Dictionary) -> String:
	return "n=%d,ist=%d" % [_cards(ctx).size(), int(InteractionState.current_state)]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""


# The first usable controller wins. If several are open, one whose cards are connected to a selection
# method is preferred.
func _controller(ctx: Dictionary) -> Variant:
	var fallback: Variant = null
	for card in _display_cards(ctx):
		var controller = card.get_parent()
		if not ctx["observer"].is_script(controller, CONTROLLER_SCRIPT) or not _is_usable(ctx, controller):
			continue
		if _is_selection_controller(ctx, controller):
			return controller
		if fallback == null:
			fallback = controller
	return fallback


# A controller hidden by a peek is not a decision: the picker is shown again when the peek ends.
func _is_usable(ctx: Dictionary, node: Variant) -> bool:
	return (
		is_instance_valid(node)
		and not node.is_queued_for_deletion()
		and ctx["views"].is_shown(node)
		and InteractionState.current_state != InteractionState.States.PEEKING
	)


func _is_selection_controller(ctx: Dictionary, controller: Node) -> bool:
	var views = ctx["views"]
	for child in controller.get_children():
		if child.is_in_group(CARDS_GROUP) and _selection_method(views, child, controller) != "":
			return true
	return false


# The selection method a picker card is connected to, or "" when it is not selectable.
func _selection_method(views, card: Node, controller: Node) -> String:
	for method in SELECT_METHODS:
		if views.is_connected_to(card, "card_clicked", controller, method):
			return method
	return ""


# Visible, live cards in the "choices" group. Off-tree instances (controller.choices) are not returned
# by the group query, so their descriptions are never read here.
func _display_cards(ctx: Dictionary) -> Array:
	var cards: Array = []
	var macro = ctx["macro"]
	if not is_instance_valid(macro) or not macro.is_inside_tree():
		return cards
	var views = ctx["views"]
	for card in macro.get_tree().get_nodes_in_group(CARDS_GROUP):
		if not is_instance_valid(card) or card.is_queued_for_deletion() or not views.is_shown(card):
			continue
		if card.get_parent() != null:
			cards.append(card)
	return cards


func _is_encounter_controller(ctx: Dictionary, controller: Variant) -> bool:
	if controller == null:
		return false
	var game_controller = ctx["game_controller"]
	if is_instance_valid(game_controller) and game_controller.is_ancestor_of(controller):
		return true
	return controller == _encounter_controller(ctx)


func _encounter_controller(ctx: Dictionary) -> Variant:
	var views = ctx["views"]
	var player = views.valid_object(ctx["game_controller"], "player")
	return views.valid_object(player, "card_choice_controller")


# Option view for one picker card. Card pickers use the normal card view. Action pickers hold event cards
# whose card_id is shared (all four Rules Card options are "175"), so they are described by name and text.
func _option_view(ctx: Dictionary, card: Node, controller: Node, phase_name: String) -> Dictionary:
	var views = ctx["views"]
	if _selection_method(views, card, controller) == ACTION_PICKER_METHOD:
		return {"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))}
	var view: Dictionary = views.card_view(card, false)
	view["source"] = _source(ctx, card, controller, phase_name)
	return view


# The displayed cards are on-tree children of the controller. controller.choices holds off-tree
# instances whose descriptions must never be read. The bound argument gives the position in choices.
func _cards(ctx: Dictionary) -> Array:
	var cards: Array = []
	var controller = _controller(ctx)
	if controller == null:
		return cards
	var views = ctx["views"]
	var entries: Array = []
	for child in controller.get_children():
		if not child.is_in_group(CARDS_GROUP) or child.is_queued_for_deletion():
			continue
		var position := _position(ctx, child, controller)
		if position < 0:
			continue
		entries.append({"position": position, "card": child})
	entries.sort_custom(_compare_entries)
	for entry in entries:
		cards.append(entry["card"])
	return cards


# The bound index of a picker card, which is its position in controller.choices. -1 when the card is not
# selectable or has no integer bound argument.
func _position(ctx: Dictionary, card: Node, controller: Node) -> int:
	var views = ctx["views"]
	var method := _selection_method(views, card, controller)
	if method == "":
		return -1
	var position: Variant = views.bound_argument(card, "card_clicked", controller, method, SELECT_ARGUMENT)
	return position if typeof(position) == TYPE_INT else -1


# Where the card picked by this option is, or null when it is not an existing card in a known place.
# Resolved by identity (Array.has) against the controller's source objects, and never by calling
# methods on them: draw- and burn-pile cards are off-tree (Notes 2b.10).
func _source(ctx: Dictionary, card: Node, controller: Node, phase_name: String) -> Variant:
	var choices: Variant = controller.get("choices")
	if typeof(choices) != TYPE_ARRAY:
		return null
	var position := _position(ctx, card, controller)
	if position < 0 or position >= choices.size():
		return null
	var src: Variant = choices[position]
	if typeof(src) != TYPE_OBJECT or not is_instance_valid(src):
		return null
	var origin: Variant = controller.get("origin")
	var is_origin: bool = is_instance_valid(origin) and origin == src
	if phase_name == PHASE_EVENT_CHOICE:
		return {"owner": "player", "zone": SOURCE_DECK, "isOrigin": is_origin}
	var views = ctx["views"]
	var game_controller = ctx["game_controller"]
	for owner in ["player", "opponent"]:
		var side = views.valid_object(game_controller, owner)
		if side == null:
			continue
		for pair in SOURCE_ZONES:
			var pile: Variant = side.get(pair[0])
			if typeof(pile) == TYPE_ARRAY and _holds(pile, src):
				return {"owner": owner, "zone": pair[1], "isOrigin": is_origin}
	return null


# Identity search over an untyped pile. Array.has on a typed array validates the argument's type, so the loop
# compares each element instead.
func _holds(pile: Array, card: Object) -> bool:
	for item in pile:
		if item == card:
			return true
	return false


# The label suffix that says where the picked card is, such as " (foe's play pile)". Empty when the
# option has no source.
func _source_suffix(view: Dictionary) -> String:
	var source: Variant = view.get("source")
	if typeof(source) != TYPE_DICTIONARY:
		return ""
	var phrase := _zone_phrase(str(source["owner"]), str(source["zone"]))
	if source["isOrigin"]:
		return " (this card, %s)" % phrase
	return " (%s)" % phrase


func _zone_phrase(owner: String, zone: String) -> String:
	if zone == SOURCE_DECK:
		return "your deck"
	var prefix := "your" if owner == "player" else "foe's"
	return "%s %s" % [prefix, ZONE_PHRASES[zone]]


func _compare_entries(a: Dictionary, b: Dictionary) -> bool:
	return int(a["position"]) < int(b["position"])
