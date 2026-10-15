extends RefCounted

const AWAIT_STATE_NODE := "PlayerAwaitInput"
const AWAIT_STATE_NAME := "PlayerAwaitInput"
const HIT_ACTION := "hit"
const STAND_ACTION := "stand"


func matches(ctx: Dictionary) -> bool:
	if ctx["game_controller"] == null:
		return false
	return not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "encounter"


func is_ready(ctx: Dictionary) -> bool:
	var controller = ctx["game_controller"]
	return InteractionState.current_state == InteractionState.States.PLAYING and controller != null and controller.current_state == AWAIT_STATE_NAME


func decision(ctx: Dictionary) -> Dictionary:
	var actions: Array[Dictionary] = []
	if _can_hit(ctx):
		actions.append({"id": HIT_ACTION, "label": "Hit: draw a card"})
	if _can_stand(ctx):
		actions.append({"id": STAND_ACTION, "label": "Stand: end your turn"})
	return {"prompt": "Hit or stand?", "actions": actions}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var state = _await_state(ctx)
	if state == null:
		return false
	match action_id:
		HIT_ACTION:
			state._on_HitButton_pressed()
			return true
		STAND_ACTION:
			state._on_StayButton_pressed()
			return true
		_:
			return false


func fingerprint(ctx: Dictionary) -> String:
	var controller = ctx["game_controller"]
	if controller == null:
		return ""
	return "%s|%s|%s" % [
		_side_key(_side(controller, "player")),
		_side_key(_side(controller, "opponent")),
		str(controller.get("player_last_turn_result")),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(ctx: Dictionary) -> String:
	var controller = ctx["game_controller"]
	if controller == null:
		return ""
	var label = controller.get("no_cards_error_label")
	if not ctx["views"].is_shown(label):
		return ""
	return ctx["views"].localised_label(label)


func _is_blocking_state() -> bool:
	var choosing := InteractionState.States.CHOOSING
	var previewing := InteractionState.States.PREVIEWING
	var peeking := InteractionState.States.PEEKING
	return InteractionState.current_state in [choosing, previewing, peeking]


func _await_state(ctx: Dictionary) -> Variant:
	var controller = ctx["game_controller"]
	if controller == null:
		return null
	return controller.get_node_or_null(AWAIT_STATE_NODE)


func _last_result(ctx: Dictionary) -> String:
	var value = ctx["game_controller"].get("player_last_turn_result")
	return "" if value == null else str(value)


func _can_hit(ctx: Dictionary) -> bool:
	var state = _await_state(ctx)
	if state == null or not state.has_method("_get_can_hit"):
		return false
	# _get_can_hit reads the state's own `player`, which is only set once the state is ready.
	if not is_instance_valid(state.get("player")):
		return false
	if not bool(state._get_can_hit(_last_result(ctx))):
		return false
	var controller = ctx["game_controller"]
	var player = _side(controller, "player")
	if player == null:
		return false
	var has_cards: bool = not player.draw_pile.is_empty() or not player.discard_pile.is_empty()
	# get_is_jimbo_stopping_cards_from_being_played is a pure query over play_pile (checked in GameController.gd).
	return has_cards and not controller.get_is_jimbo_stopping_cards_from_being_played(player)


func _can_stand(ctx: Dictionary) -> bool:
	var state = _await_state(ctx)
	if state == null or not state.has_method("_get_can_stand"):
		return false
	if not is_instance_valid(state.get("player")):
		return false
	return bool(state._get_can_stand(_last_result(ctx)))


func _side(controller: Variant, prop: String) -> Variant:
	var side: Variant = controller.get(prop)
	return side if is_instance_valid(side) else null


func _side_key(side: Variant) -> String:
	if not is_instance_valid(side):
		return ""
	var score_text := "?" if side.moon_shroud_effect_active else str(side.score)
	return "%d,%d,%d,%d,%s,%d,%d,%d,%d" % [
		side.hitpoints,
		side.shieldpoints,
		side.chips,
		side.advantage,
		score_text,
		side.sleeve_pile.size(),
		side.play_pile.size(),
		side.draw_pile.size(),
		side.discard_pile.size(),
	]
