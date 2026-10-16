extends RefCounted

const EVENT_NAME := "EventInterrogation"
const LEFT_BUTTON := "LeftButton"
const RIGHT_BUTTON := "RightButton"
const LEFT_ACTION := "left"
const RIGHT_ACTION := "right"

# Mandatory event: there is no skip node (EventInterrogation.gd, batch 2 notes). The answers are judged from
# MetaProgression (hidden), so the adapter never reads correct_button, both_correct or any stats.


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Answers are offered only while a question is up: both option titles set, PLAYING and the buttons clickable.
# The start dialogue is PLAYING with no titles, so it is never answerable (EventInterrogation.gd:102).
func is_ready(ctx: Dictionary) -> bool:
	return not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	var options: Array[Dictionary] = []
	for side in _sides(ctx):
		var title := _title(ctx, side)
		if title.is_empty():
			continue
		options.append({"name": "%s: %s" % [side["letter"], title], "text": _description(ctx, side)})
	return {
		"prompt": "Question %d of 3. Choose the answer you think is correct: a correct answer heals you, a wrong one costs HP." % int(event.get("question_number")),
		"actions": _legal_actions(ctx),
		"options": options,
	}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id == LEFT_ACTION or action_id == RIGHT_ACTION:
		var button = event.get_node_or_null(LEFT_BUTTON if action_id == LEFT_ACTION else RIGHT_BUTTON)
		if not _answer_legal(ctx, button, action_id):
			return false
		button.interact_with_button()
		return true
	return false


func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var legal := PackedStringArray()
	for action in _legal_actions(ctx):
		legal.append(str(action["id"]))
	return "chips=%d,question=%d,titles=%s|%s,dialogue=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(event.get("question_number")),
		_title(ctx, _sides(ctx)[0]),
		_title(ctx, _sides(ctx)[1]),
		int(_dialogue_showing(ctx)),
		",".join(legal),
		int(InteractionState.current_state),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# The question text is the observation's dialogue field (not repeated here). Chips and HP are in the run state.
# The options are the A and B machines as shown on their hover areas; a title is empty while no question is up.
func event_state(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var options: Array[Dictionary] = []
	for side in _sides(ctx):
		options.append({"letter": side["letter"], "title": _title(ctx, side), "description": _description(ctx, side)})
	return {
		"questionNumber": int(event.get("question_number")),
		"totalQuestions": int(event.get("total_questions")),
		"options": options,
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	var sides := _sides(ctx)
	for side in sides:
		var action_id: String = LEFT_ACTION if side["letter"] == "A" else RIGHT_ACTION
		var title := _title(ctx, side)
		if _answer_legal(ctx, side["button"], action_id):
			actions.append({"id": action_id, "label": "Choose %s" % title})
	return actions


# Both titles must be set (the question is up) and the button must be clickable. InteractionState.is_object_clickable
# is the same gate the game's own interact_with_button uses (EventInterrogationButton.gd:15-19). The button's titles
# are cleared on answer, so a non-empty title is also the "question is up" test.
func _answer_legal(ctx: Dictionary, button, action_id: String) -> bool:
	var event = _event(ctx)
	if button == null or not is_instance_valid(button):
		return false
	if InteractionState.current_state != InteractionState.States.PLAYING:
		return false
	for side in _sides(ctx):
		if _title(ctx, side).is_empty():
			return false
	if action_id != LEFT_ACTION and action_id != RIGHT_ACTION:
		return false
	return InteractionState.is_object_clickable(button) and event != null


# A/B sides: the machine hover areas carry the option title and description (EventInterrogation.gd:20-21).
func _sides(ctx: Dictionary) -> Array[Dictionary]:
	var sides: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return sides
	sides.append({"letter": "A", "machine": event.get_node_or_null("MachineAHoverArea"), "button": event.get_node_or_null(LEFT_BUTTON)})
	sides.append({"letter": "B", "machine": event.get_node_or_null("MachineBHoverArea"), "button": event.get_node_or_null(RIGHT_BUTTON)})
	return sides


func _title(ctx: Dictionary, side: Dictionary) -> String:
	var machine = side["machine"]
	if machine == null or not is_instance_valid(machine):
		return ""
	return ctx["views"].localised(str(machine.get("machine_option_title")))


func _description(ctx: Dictionary, side: Dictionary) -> String:
	var machine = side["machine"]
	if machine == null or not is_instance_valid(machine):
		return ""
	return ctx["views"].localised(str(machine.get("machine_option_desc")))


func _dialogue_showing(ctx: Dictionary) -> bool:
	var manager: Variant = ctx["views"].valid_object(ctx["macro"], "dialogue_manager")
	return manager != null and bool(manager.get("showing_dialogue"))


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
