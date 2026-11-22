extends RefCounted

const AWAIT_STATE_NODE := "PlayerAwaitInput"
const AWAIT_STATE_NAME := "PlayerAwaitInput"
const HIT_ACTION := "hit"
const STAND_ACTION := "stand"
const PLAY_HAND_PREFIX := "play_hand:"
const ACTIVATE_PLAY_PREFIX := "activate_play:"
const ACTIVATE_OPPONENT_PLAY_PREFIX := "activate_opponent_play:"
const ACTIVATE_CHARM_PREFIX := "activate_charm:"
const ACTIVATE_RELIC_PREFIX := "activate_relic:"
const BARGAINING_CHIP_RELIC := "001"
const CHIPOTLE_PEPPER_RELIC := "002"
const CLICKED_EFFECT := "clicked_effect"
const CLICKED_CONDITIONAL_EFFECT := "clicked_conditional_effect"
const SLEEVE_CONDITIONAL_EFFECT := "sleeve_conditional_effect"
const ID_CARD_NODE := "IDCard"
const LUCKY_CHARM_CONTROLLER_NODE := "LuckyCharmController"
const ERROR_LABEL_GROUP := "error_label"
const ADVANTAGE_COST_LABEL := "costs 1 Advantage"


func matches(ctx: Dictionary) -> bool:
	if ctx["game_controller"] == null:
		return false
	return not _is_blocking_state()


func phase(_ctx: Dictionary) -> String:
	return "encounter"


func is_ready(ctx: Dictionary) -> bool:
	if not _gate_open(ctx):
		return false
	# A relic whose effect is still resolving changes advantage and chips a moment later.
	return _relics_in_progress(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var actions: Array[Dictionary] = []
	if not _gate_open(ctx):
		return {"prompt": "Hit or stand?", "actions": actions}
	if _can_hit(ctx):
		actions.append({"id": HIT_ACTION, "label": "Hit: draw a card"})
	if _can_stand(ctx):
		actions.append({"id": STAND_ACTION, "label": "Stand: end your turn"})
	_append_sleeve_actions(ctx, actions)
	_append_play_pile_actions(ctx, actions)
	_append_charm_actions(ctx, actions)
	_append_relic_actions(ctx, actions)
	return {"prompt": "Hit or stand?", "actions": actions}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var state = _await_state(ctx)
	if state == null or not _gate_open(ctx):
		return false
	match action_id:
		HIT_ACTION:
			state._on_HitButton_pressed()
			return true
		STAND_ACTION:
			state._on_StayButton_pressed()
			return true
	if action_id.begins_with(PLAY_HAND_PREFIX):
		var sleeve_card = _sleeve_card(ctx, _index_of(action_id, PLAY_HAND_PREFIX))
		return _emit_click(sleeve_card, _can_play_from_sleeve(ctx, sleeve_card))
	if action_id.begins_with(ACTIVATE_PLAY_PREFIX):
		return _emit_play_pile(ctx, _player(ctx), _index_of(action_id, ACTIVATE_PLAY_PREFIX))
	if action_id.begins_with(ACTIVATE_OPPONENT_PLAY_PREFIX):
		return _emit_play_pile(ctx, _opponent(ctx), _index_of(action_id, ACTIVATE_OPPONENT_PLAY_PREFIX))
	if action_id.begins_with(ACTIVATE_CHARM_PREFIX):
		return _emit_charm(ctx, _index_of(action_id, ACTIVATE_CHARM_PREFIX))
	if action_id.begins_with(ACTIVATE_RELIC_PREFIX):
		return _emit_relic(ctx, _index_of(action_id, ACTIVATE_RELIC_PREFIX))
	return false


func fingerprint(ctx: Dictionary) -> String:
	var controller = ctx["game_controller"]
	if controller == null:
		return ""
	return "%s|%s|%s|ctl=%s|rel=%s|relics=%s" % [
		_side_key(_side(controller, "player")),
		_side_key(_side(controller, "opponent")),
		str(controller.get("player_last_turn_result")),
		str(controller.get("current_state")),
		_relic_progress_key(ctx),
		_relic_ids_key(ctx),
	]


func realtime(_ctx: Dictionary) -> Variant:
	return null


# The first shown error text wins: a card's error label, then the advantage and chip counters, then the
# no-cards label, then any other shown label in the "error_label" group. Only used when an action had no
# effect; offered actions are already legal.
func error_text(ctx: Dictionary) -> String:
	var controller = ctx["game_controller"]
	if controller == null:
		return ""
	var views = ctx["views"]
	var player = _player(ctx)
	if player != null:
		for card in _all_encounter_cards(player, _opponent(ctx)):
			if not is_instance_valid(card):
				continue
			var card_label = card.get("error_label")
			if is_instance_valid(card_label) and views.is_shown(card_label):
				return views.localised_label(card_label)
		var id_card = player.get_node_or_null(ID_CARD_NODE)
		for counter_name in ["advantage_counter", "chip_counter"]:
			var counter = views.valid_object(id_card, counter_name)
			if counter != null and _is_visible_flag(views.valid_object(counter, "error_display_nodes")):
				var counter_label = views.valid_object(counter, "error_label")
				if counter_label != null:
					return views.localised_label(counter_label)
	var label = controller.get("no_cards_error_label")
	if views.is_shown(label):
		return views.localised_label(label)
	var macro = ctx["macro"]
	if is_instance_valid(macro) and macro.is_inside_tree():
		for node in macro.get_tree().get_nodes_in_group(ERROR_LABEL_GROUP):
			if views.is_shown(node):
				var text: String = views.localised_label(node)
				if not text.is_empty():
					return text
	return ""


func _is_blocking_state() -> bool:
	var choosing := InteractionState.States.CHOOSING
	var previewing := InteractionState.States.PREVIEWING
	var peeking := InteractionState.States.PEEKING
	return InteractionState.current_state in [choosing, previewing, peeking]


# The gate for every encounter action: the encounter waits for input and no picker or preview is open.
func _gate_open(ctx: Dictionary) -> bool:
	var controller = ctx["game_controller"]
	if controller == null or not is_instance_valid(controller):
		return false
	return InteractionState.current_state == InteractionState.States.PLAYING and str(controller.get("current_state")) == AWAIT_STATE_NAME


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
	return has_cards and not _jimbo_blocked(ctx)


func _can_stand(ctx: Dictionary) -> bool:
	var state = _await_state(ctx)
	if state == null or not state.has_method("_get_can_stand"):
		return false
	if not is_instance_valid(state.get("player")):
		return false
	return bool(state._get_can_stand(_last_result(ctx)))


func _jimbo_blocked(ctx: Dictionary) -> bool:
	var controller = ctx["game_controller"]
	var player = _player(ctx)
	if player == null or not controller.has_method("get_is_jimbo_stopping_cards_from_being_played"):
		return true
	return bool(controller.get_is_jimbo_stopping_cards_from_being_played(player))


func _player(ctx: Dictionary) -> Variant:
	return _side(ctx["game_controller"], "player")


func _opponent(ctx: Dictionary) -> Variant:
	return _side(ctx["game_controller"], "opponent")


# Hand cards. A foil card is free; a non-foil card costs 1 Advantage. Conditional sleeve cards also need
# their condition to hold (checked against the game's current player, as the game does).
func _append_sleeve_actions(ctx: Dictionary, actions: Array[Dictionary]) -> void:
	var player = _player(ctx)
	if player == null or _jimbo_blocked(ctx):
		return
	var hand: Array = ctx["views"].valid_cards(player.sleeve_pile)
	for index in hand.size():
		var card = hand[index]
		if not _can_play_from_sleeve(ctx, card):
			continue
		var cost := "free" if bool(card.is_foil) else ADVANTAGE_COST_LABEL
		actions.append({
			"id": PLAY_HAND_PREFIX + str(index),
			"label": "Play %s from your hand (%s)" % [card.get_card_name(), cost],
		})


func _sleeve_card(ctx: Dictionary, index: int) -> Variant:
	var player = _player(ctx)
	if player == null:
		return null
	var hand: Array = ctx["views"].valid_cards(player.sleeve_pile)
	if index < 0 or index >= hand.size():
		return null
	return hand[index]


func _can_play_from_sleeve(ctx: Dictionary, card: Variant) -> bool:
	var player = _player(ctx)
	var controller = ctx["game_controller"]
	if player == null or not is_instance_valid(card) or _jimbo_blocked(ctx):
		return false
	var resource = card.get("card_effect_resource")
	if not is_instance_valid(resource):
		return false
	if not bool(card.is_foil) and int(player.advantage) <= 0:
		return false
	if not ctx["views"].has_effect(resource, SLEEVE_CONDITIONAL_EFFECT):
		return true
	return bool(resource.check_if_sleeve_effect_condition_met(controller.current_player))


# Play piles of both sides. A clicked effect costs 1 Advantage, paid by the human player.
func _append_play_pile_actions(ctx: Dictionary, actions: Array[Dictionary]) -> void:
	var player = _player(ctx)
	var opponent = _opponent(ctx)
	var views = ctx["views"]
	if player != null:
		var own_pile: Array = views.valid_cards(player.play_pile)
		for index in own_pile.size():
			var card = own_pile[index]
			if _can_activate(ctx, card):
				actions.append({
					"id": ACTIVATE_PLAY_PREFIX + str(index),
					"label": "Use %s (%s)" % [card.get_card_name(), ADVANTAGE_COST_LABEL],
				})
	if opponent != null:
		var their_pile: Array = views.valid_cards(opponent.play_pile)
		for index in their_pile.size():
			var card = their_pile[index]
			if _can_activate(ctx, card):
				actions.append({
					"id": ACTIVATE_OPPONENT_PLAY_PREFIX + str(index),
					"label": "Use the opponent's %s (%s)" % [card.get_card_name(), ADVANTAGE_COST_LABEL],
				})


func _emit_play_pile(ctx: Dictionary, side: Variant, index: int) -> bool:
	if side == null:
		return false
	var pile: Array = ctx["views"].valid_cards(side.play_pile)
	if index < 0 or index >= pile.size():
		return false
	var card = pile[index]
	var legal := _can_activate(ctx, card)
	if legal:
		# The bridge's own Exploit. The game does not say which effect ran, and the bridge cannot watch the click
		# completion signal, so the cause of a value change from it is recorded here.
		_note_own_click(ctx, card, side == _player(ctx))
	return _emit_click(card, legal)


# Mirrors PlayerAwaitInput._on_PlayPile_Card_clicked. The effective resource (card 166 copies another card)
# decides, and can_be_clicked is only read: the game maintains it.
func _can_activate(ctx: Dictionary, card: Variant) -> bool:
	var player = _player(ctx)
	var views = ctx["views"]
	if player == null or not is_instance_valid(card) or int(player.advantage) <= 0:
		return false
	# A shrouded or face-down card is never offered: the game accepts a click on it, but the player cannot see
	# what the card is and the action label would name it.
	if card.get("card_shrouded") == true or card.get("card_facedown") == true:
		return false
	var resource = card.get("card_effect_resource")
	if not is_instance_valid(resource) or not views.has_effect(resource, CLICKED_EFFECT):
		return false
	if not views.has_effect(resource, CLICKED_CONDITIONAL_EFFECT):
		return bool(resource.get("can_be_clicked"))
	var effective = Utilities.get_effective_card_effect_resource(card)
	if not is_instance_valid(effective):
		return false
	if views.has_effect(effective, CLICKED_CONDITIONAL_EFFECT) or views.has_effect(effective, CLICKED_EFFECT):
		return bool(effective.get("can_be_clicked"))
	return false


func _emit_click(card: Variant, legal: bool) -> bool:
	if not legal or not is_instance_valid(card):
		return false
	card.card_clicked.emit()
	return true


# Lucky charms. Only charms with a conditional clicked effect are clickable (Genie Lamp), and only while
# the game says so and the owner's draw pile has cards. The opponent's charms are not offered: the recipe
# does not verify that a human can click them.
func _append_charm_actions(ctx: Dictionary, actions: Array[Dictionary]) -> void:
	var player = _player(ctx)
	if player == null or player.draw_pile.is_empty():
		return
	var views = ctx["views"]
	var charms := _player_charms(ctx)
	for index in charms.size():
		if not views.charm_is_clickable(charms[index]):
			continue
		actions.append({
			"id": ACTIVATE_CHARM_PREFIX + str(index),
			"label": "Use %s (no cost)" % views.charm_view(charms[index], player).get("name", "a charm"),
		})


func _emit_charm(ctx: Dictionary, index: int) -> bool:
	var player = _player(ctx)
	if player == null or player.draw_pile.is_empty():
		return false
	var charms := _player_charms(ctx)
	if index < 0 or index >= charms.size() or not ctx["views"].charm_is_clickable(charms[index]):
		return false
	# The bridge's own charm click. The game does not say which effect ran, so the cause of a value change from
	# it is recorded here.
	_note_own_click(ctx, charms[index], true)
	charms[index].lucky_charm_clicked.emit()
	return true


# Records with the game log that the bridge enacted this card's or charm's effect, so that a value change it
# causes can be attributed to it.
func _note_own_click(ctx: Dictionary, card_or_charm: Object, is_player: bool) -> void:
	var game_log = ctx.get("game_log", null)
	if game_log == null or not is_instance_valid(game_log):
		return
	if not game_log.has_method("note_own_click"):
		return
	game_log.note_own_click(card_or_charm, is_player)


# Player charms in the order of the controller's lucky_charm_list, valid ones only. This is the list the observation
# shows as encounter.player.luckyCharms (Observer._side_charms), so an activate_charm index is the charm's position in it.
func _player_charms(ctx: Dictionary) -> Array:
	var charms: Array = []
	var player = _player(ctx)
	if player == null:
		return charms
	var controller = player.get_node_or_null(LUCKY_CHARM_CONTROLLER_NODE)
	if controller == null:
		return charms
	var charm_list: Variant = controller.get("lucky_charm_list")
	if typeof(charm_list) != TYPE_ARRAY:
		return charms
	for charm in charm_list:
		if is_instance_valid(charm):
			charms.append(charm)
	return charms


# Relics. Only 001 Bargaining Chip (chips) and 002 Chipotle Pepper (damage) are clickable. Chipotle is
# offered whenever the game would accept it, including at lethal HP; its label states the HP cost.
func _append_relic_actions(ctx: Dictionary, actions: Array[Dictionary]) -> void:
	var relics := _player_relics(ctx)
	for index in relics.size():
		var relic = relics[index]
		if not _relic_is_clickable(ctx, relic):
			continue
		var relic_id := str(relic.get("this_relic_id"))
		var label := ""
		if relic_id == BARGAINING_CHIP_RELIC:
			label = "Bargaining Chip: gain 1 Advantage (costs %d chips)" % _bargaining_cost()
		elif relic_id == CHIPOTLE_PEPPER_RELIC:
			label = "Chipotle Pepper: gain 1 Advantage (costs %d HP)" % _chipotle_damage(ctx)
		else:
			continue
		actions.append({"id": ACTIVATE_RELIC_PREFIX + str(index), "label": label})


func _emit_relic(ctx: Dictionary, index: int) -> bool:
	var relics := _player_relics(ctx)
	if index < 0 or index >= relics.size() or not _relic_is_clickable(ctx, relics[index]):
		return false
	relics[index].relic_clicked.emit()
	return true


func _player_relics(ctx: Dictionary) -> Array:
	var player = _player(ctx)
	var relic_controller = ctx["views"].valid_object(player, "relic_controller")
	if relic_controller == null:
		return []
	var relic_list: Variant = relic_controller.get("relic_array")
	var relics: Array = []
	if typeof(relic_list) != TYPE_ARRAY:
		return relics
	for relic in relic_list:
		if is_instance_valid(relic):
			relics.append(relic)
	return relics


# The player's relic ids in controller order. Old Block rebuilds the list at encounter start, and a rebuilt list can
# change without the action list changing, so the ids are part of the fingerprint.
func _relic_ids_key(ctx: Dictionary) -> String:
	var ids := PackedStringArray()
	for relic in _player_relics(ctx):
		ids.append(str(relic.get("this_relic_id")))
	return "|".join(ids)


func _relic_is_clickable(ctx: Dictionary, relic: Variant) -> bool:
	var player = _player(ctx)
	if not is_instance_valid(relic) or player == null or not bool(relic.get("effect_active")):
		return false
	var resource = relic.get("relic_effect_resource")
	if not is_instance_valid(resource) or not ctx["views"].has_effect(resource, CLICKED_EFFECT):
		return false
	if bool(resource.get("effect_in_progress")):
		return false
	match str(relic.get("this_relic_id")):
		BARGAINING_CHIP_RELIC:
			return int(player.chips) >= _bargaining_cost()
		CHIPOTLE_PEPPER_RELIC:
			return true
	return false


func _bargaining_cost() -> int:
	if RelicList.harder_advantage_active:
		return RelicParameters.BARGAINING_CHIP_CHIP_NUMBER_HARD
	return RelicParameters.BARGAINING_CHIP_CHIP_NUMBER


func _chipotle_damage(ctx: Dictionary) -> int:
	var raw := RelicParameters.CHIPOTLE_PEPPER_DAMAGE_NUMBER_HARD if RelicList.harder_advantage_active else RelicParameters.CHIPOTLE_PEPPER_DAMAGE_NUMBER
	return Utilities.get_taken_damage_with_multipliers(raw, _player(ctx))


func _relics_in_progress(ctx: Dictionary) -> Array:
	var result: Array = []
	for relic in _player_relics(ctx):
		if not is_instance_valid(relic):
			continue
		var resource = relic.get("relic_effect_resource")
		if is_instance_valid(resource) and bool(resource.get("effect_in_progress")):
			result.append(relic)
	return result


func _relic_progress_key(ctx: Dictionary) -> String:
	var parts: Array[String] = []
	for relic in _player_relics(ctx):
		if not is_instance_valid(relic):
			continue
		var resource = relic.get("relic_effect_resource")
		var in_progress := is_instance_valid(resource) and bool(resource.get("effect_in_progress"))
		parts.append("%s:%s" % [str(relic.get("this_relic_id")), str(in_progress)])
	return ",".join(parts)


func _all_encounter_cards(player: Variant, opponent: Variant) -> Array:
	var cards: Array = []
	cards.append_array(player.sleeve_pile)
	cards.append_array(player.play_pile)
	if opponent != null:
		cards.append_array(opponent.play_pile)
	return cards


func _is_visible_flag(node: Variant) -> bool:
	return is_instance_valid(node) and bool(node.get("visible"))


func _index_of(action_id: String, prefix: String) -> int:
	return action_id.trim_prefix(prefix).to_int() if action_id.begins_with(prefix) else -1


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
