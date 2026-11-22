extends RefCounted

const EVENT_NAME := "EventRatMaze"
const SETUP_METHOD := "_on_ChoiceCard_clicked"
const EXPERIMENT_METHOD := "_on_Card_clicked"
const SETUP_ACTION := "setup"
const EXPERIMENT_PREFIX := "experiment:"
const LEAVE_ACTION := "leave"
# The three experiment cards in order (EventRatMaze.gd:114-119).
const EXPERIMENT_PATHS := [
	"ExperimentSetup/Sprite2D/Card",
	"ExperimentSetup/Sprite2D/Card2",
	"ExperimentSetup/Sprite2D/Card3",
]


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Setup opens once the start dialogue clears (EventRatMaze.gd:163-164). Experiments are offered while the setup panel
# is up and the three cards are still unused. The race has no input and yields no actions, so the bridge waits on it.
func is_ready(ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING and not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	# The setup option comes first, and an experiment id is a place in EXPERIMENT_PATHS, so no id is its option's position.
	# optionActions gives each option's pick: the setup id, or the experiment id, or null.
	var option_actions: Array = []
	var setup_card = _setup_card(ctx)
	if setup_card != null and views.is_shown(setup_card):
		options.append({"name": setup_card.get_card_name(), "text": views.plain_text(views.card_description(setup_card))})
		var setup_action: Variant = null
		if _setup_legal(ctx, setup_card):
			setup_action = SETUP_ACTION
		option_actions.append(setup_action)
	for index in EXPERIMENT_PATHS.size():
		var card = event.get_node_or_null(EXPERIMENT_PATHS[index])
		if is_instance_valid(card) and views.is_shown(card):
			options.append({"name": card.get_card_name(), "text": views.plain_text(views.card_description(card))})
			var option_action: Variant = null
			if _experiment_legal(ctx, card):
				option_action = EXPERIMENT_PREFIX + str(index + 1)
			option_actions.append(option_action)
	return {
		"prompt": "Set up the experiment. Each of the three experiment cards can be used once, to pick a card from your deck.",
		"actions": _legal_actions(ctx),
		"options": options,
		"optionActions": option_actions,
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == SETUP_ACTION:
		var setup_card = _setup_card(ctx)
		if not _setup_legal(ctx, setup_card):
			return false
		setup_card.card_clicked.emit()
		return true
	if action_id.begins_with(EXPERIMENT_PREFIX):
		var index := int(action_id.trim_prefix(EXPERIMENT_PREFIX)) - 1
		if index < 0 or index >= EXPERIMENT_PATHS.size():
			return false
		var card = event.get_node_or_null(EXPERIMENT_PATHS[index])
		if not _experiment_legal(ctx, card):
			return false
		card.card_clicked.emit()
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
	return "chips=%d,picks=%d,prepping=%d,setup=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		(event.get("choices_locked") as Array).size(),
		int(bool(event.get("prepping_for_race"))),
		int(_setup_card(ctx) != null),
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
	var setup_card = _setup_card(ctx)
	if _setup_legal(ctx, setup_card):
		actions.append({"id": SETUP_ACTION, "label": "Open the experiment setup"})
	for index in EXPERIMENT_PATHS.size():
		var card = event.get_node_or_null(EXPERIMENT_PATHS[index])
		if _experiment_legal(ctx, card):
			actions.append({"id": EXPERIMENT_PREFIX + str(index + 1), "label": "Run experiment %d: %s" % [index + 1, card.get_card_name()]})
	if _leave_legal(ctx):
		actions.append({"id": LEAVE_ACTION, "label": "Leave"})
	return actions


func _setup_legal(ctx: Dictionary, card) -> bool:
	if card == null or not is_instance_valid(card) or not ctx["views"].is_shown(card):
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", _event(ctx), SETUP_METHOD)


# The experiment card disconnects itself on use, so a connected, shown card is unused (EventRatMaze.gd:363-367).
func _experiment_legal(ctx: Dictionary, card) -> bool:
	if card == null or not is_instance_valid(card) or not ctx["views"].is_shown(card):
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", _event(ctx), EXPERIMENT_METHOD)


# Leaving is refused once the race is being prepared. The skip handler has no guard of its own (EventRatMaze.gd:734).
func _leave_legal(ctx: Dictionary) -> bool:
	var event = _event(ctx)
	if bool(event.get("prepping_for_race")):
		return false
	return ctx["views"].is_usable_button(event.get_node_or_null("SkipEventButton"))


# The start card is the only direct Card child of the event (added in _ready; EventRatMaze.gd:143-151).
func _setup_card(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	for child in event.find_children("*", "Card", false, false):
		if ctx["views"].is_connected_to(child, "card_clicked", event, SETUP_METHOD):
			return child
	return null


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
