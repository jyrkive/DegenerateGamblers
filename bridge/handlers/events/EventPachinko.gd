extends RefCounted

const EVENT_NAME := "EventPachinko"
const PACKAGE_METHOD := "_on_ChoiceCard_clicked"
const PACKAGE_PREFIX := "package:"
# Index 3 is the debug-only test package (EventPachinko.gd, TESTING_BALL_COUNT), so only the first three are offered.
const PACKAGE_COUNT := 3
const BALL_COUNT_ARG := 0
const CHIP_COST_ARG := 1
const LAUNCH_PREFIX := "launch:"
# Requested hold lengths in physics frames (1/60 s of game time). The lever cycle is about 1.1 s, so longer holds repeat.
const LAUNCH_FRAMES := [6, 12, 18, 24, 30, 36, 42, 48, 54, 60, 66]
const LAUNCH_FUZZ_FRAMES := 3
const JIGGLE := "jiggle"
const SKIP_ACTION := "skip"
const TULIPS_NODE := "PachinkoInterior/Tulips"
const JIGGLER_NODE := "Jiggler"

# A package is chosen once per event instance. The game does not guard its package cards, so a second click would
# charge again (EventPachinko.gd:479-484). The flag covers the time after the last ball has left the machine.
var _chosen_event_id := 0
# The bridge's own RNG (never the game's): it fuzzes the hold length of each launch.
var _rng := RandomNumberGenerator.new()
# A launch waiting for its release frame: {eventId, targetFrame, requestedFrames}. Empty when none is pending.
var _pending_release := {}
# The last release of this bridge: {eventId, requestedFrames, releasePullFrame}. Shown only for its own event instance.
var _last_launch := {}
# Counts every launch so the fingerprint changes on each press, even when the release lands within the same frame.
var _launch_serial := 0


func _init() -> void:
	_rng.randomize()


func matches(ctx: Dictionary) -> bool:
	return _event(ctx) != null


func phase(_ctx: Dictionary) -> String:
	return "event"


# Ready when any action is legal. While a ball is in play with nothing to do the decision is empty, so the bridge is busy.
func is_ready(ctx: Dictionary) -> bool:
	return not _legal_actions(ctx).is_empty()


func decision(ctx: Dictionary) -> Dictionary:
	var event = _event(ctx)
	if event == null:
		return {"prompt": "", "actions": [], "options": []}
	var views = ctx["views"]
	var options: Array[Dictionary] = []
	# A null package is no option, so the package index is not the option's position. optionActions gives each option's pick.
	var option_actions: Array = []
	for index in PACKAGE_COUNT:
		var card = _package_card(event, index)
		if card == null:
			continue
		options.append({
			"name": "Package %d: %s" % [index + 1, views.plain_text(str(card.get_card_name()))],
			"text": "Costs %d chips for %d balls." % [_package_cost(ctx, event, card), _package_ball_count(ctx, event, card)],
		})
		var option_action: Variant = null
		if _package_legal(ctx, event, index):
			option_action = PACKAGE_PREFIX + str(index)
		option_actions.append(option_action)
	return {
		"prompt": _prompt(event),
		"actions": _legal_actions(ctx),
		"options": options,
		"optionActions": option_actions,
	}


# The prize card is the offer once it is on screen (tulip two's prize, set when that tulip is chosen).
func offers(ctx: Dictionary) -> Array:
	var event = _event(ctx)
	if event == null:
		return []
	var prize = event.get("prize_card")
	var cards: Array = []
	if is_instance_valid(prize):
		cards.append(prize)
	return ctx["views"].card_offers(cards)


func perform(ctx: Dictionary, action_id: String) -> bool:
	var event = _event(ctx)
	if event == null:
		return false
	if action_id.begins_with(PACKAGE_PREFIX):
		var index := int(action_id.trim_prefix(PACKAGE_PREFIX))
		if not _package_legal(ctx, event, index):
			return false
		_chosen_event_id = event.get_instance_id()
		_package_card(event, index).card_clicked.emit()
		return true
	if action_id.begins_with(LAUNCH_PREFIX):
		var requested := int(action_id.trim_prefix(LAUNCH_PREFIX))
		if not LAUNCH_FRAMES.has(requested) or not _launch_legal(event):
			return false
		var held := maxi(1, requested + _rng.randi_range(-LAUNCH_FUZZ_FRAMES, LAUNCH_FUZZ_FRAMES))
		_pending_release = {
			"eventId": event.get_instance_id(),
			"targetFrame": Engine.get_physics_frames() + held,
			"requestedFrames": requested,
		}
		_launch_serial += 1
		event.get("lever").interact_with_lever()
		return true
	if action_id == JIGGLE:
		if not _jiggle_legal(event):
			return false
		_jiggler(event).jiggle()
		return true
	if action_id == SKIP_ACTION:
		if not _skip_legal(ctx, event):
			return false
		event._on_SkipEventButton_button_pressed()
		return true
	return false


# Runs once per process frame. Releases a pending launch when its target physics frame is reached. The fuzzed hold is
# never reported; the note states only the requested frames and the lever frame at release.
func tick(ctx: Dictionary) -> String:
	if _pending_release.is_empty():
		return ""
	var event = _event(ctx)
	if event == null or event.get_instance_id() != _pending_release["eventId"]:
		_pending_release = {}
		return ""
	var lever = event.get("lever")
	if lever == null or not is_instance_valid(lever) or not bool(lever.get("being_pulled")):
		_pending_release = {}
		return ""
	if Engine.get_physics_frames() < int(_pending_release["targetFrame"]):
		return ""
	var requested := int(_pending_release["requestedFrames"])
	var pull_frame: Variant = _lever_view(lever)["pullFrame"]
	lever.interact_with_lever()
	_last_launch = {
		"eventId": event.get_instance_id(),
		"requestedFrames": requested,
		"releasePullFrame": pull_frame,
	}
	_pending_release = {}
	return "Pachinko: released the lever at lever frame %s (requested %d frames)" % [str(pull_frame), requested]


# Only discrete state goes in the fingerprint. Lever frames, ball motion and the jiggle timer are realtime only.
func fingerprint(ctx: Dictionary) -> String:
	var event = _event(ctx)
	var macro = ctx["macro"]
	if event == null or macro == null:
		return ""
	var lever = event.get("lever")
	var legal := PackedStringArray()
	for action in _legal_actions(ctx):
		legal.append(str(action["id"]))
	return "chips=%d,chosen=%d,ball=%d,queue=%d,canPull=%d,pulling=%d,launches=%d,dialogue=%d,legal=%s,ist=%d" % [
		int(macro.get_player_chips()),
		int(_package_chosen(event)),
		int(_ball(event) != null),
		(event.get("ball_queue") as Array).size(),
		int(bool(lever.get("can_be_pulled"))),
		int(bool(lever.get("being_pulled"))),
		_launch_serial,
		int(_dialogue_showing(ctx)),
		",".join(legal),
		int(InteractionState.current_state),
	]


# Live values only: the lever, the ball and the jiggle timer move without agent action. elapsedMs is the time since the
# press while the lever is held, else 0. Nothing here is a timed release and no launch strength is predicted (coordinator ruling).
func realtime(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var lever = event.get("lever")
	var ball = _ball(event)
	var timer = event.get("jiggle_timer")
	var lever_view := _lever_view(lever)
	var jiggle_cooldown := 0
	if timer != null and is_instance_valid(timer) and not timer.is_stopped():
		jiggle_cooldown = int(round(float(timer.time_left) * 1000.0))
	var elapsed_ms := 0
	if lever_view["msSincePress"] != null:
		elapsed_ms = int(lever_view["msSincePress"])
	return {
		"elapsedMs": elapsed_ms,
		"values": {
			"pullFrame": lever_view["pullFrame"],
			"leverAnimation": lever_view["leverAnimation"],
			"leverBeingPulled": lever_view["leverBeingPulled"],
			"leverCanBePulled": lever_view["leverCanBePulled"],
			"ball": _ball_view(ball),
			"jiggleReady": bool(event.get("can_jiggle")) and timer != null and timer.is_stopped(),
			"jiggleCooldownMs": jiggle_cooldown,
		},
	}


# Slow-changing state for the agent: the packages, the tulips, the prize card, the balls left, whether skip is open and
# the last launch of this event instance.
func event_state(ctx: Dictionary) -> Variant:
	var event = _event(ctx)
	if event == null:
		return null
	var queue: Array = event.get("ball_queue")
	var ball = _ball(event)
	return {
		"packages": _package_views(ctx, event),
		"tulips": _tulip_views(ctx, event),
		"prizeCardId": _prize_card_id(event),
		"ballsRemaining": queue.size() + (1 if ball != null else 0),
		"skipAvailable": _skip_legal(ctx, event),
		"lastLaunch": _last_launch_view(event),
	}


func error_text(_ctx: Dictionary) -> String:
	return ""


func _legal_actions(ctx: Dictionary) -> Array[Dictionary]:
	var actions: Array[Dictionary] = []
	var event = _event(ctx)
	if event == null:
		return actions
	var views = ctx["views"]
	for index in PACKAGE_COUNT:
		if _package_legal(ctx, event, index):
			var card = _package_card(event, index)
			actions.append({
				"id": PACKAGE_PREFIX + str(index),
				"label": "Choose %s (%d chips)" % [views.plain_text(str(card.get_card_name())), _package_cost(ctx, event, card)],
			})
	if _launch_legal(event):
		for requested in LAUNCH_FRAMES:
			actions.append({
				"id": LAUNCH_PREFIX + str(requested),
				"label": "Pull the lever and release after ~%.2f s (%d frames)" % [requested / 60.0, requested],
			})
	if _jiggle_legal(event):
		actions.append({"id": JIGGLE, "label": "Jiggle the machine"})
	if _skip_legal(ctx, event):
		actions.append({"id": SKIP_ACTION, "label": "Skip"})
	return actions


# A package is offered once, while PLAYING, when affordable and still wired to the game's handler (EventPachinko.gd:189).
func _package_legal(ctx: Dictionary, event, index: int) -> bool:
	if index < 0 or index >= PACKAGE_COUNT or not _is_playing() or _package_chosen(event):
		return false
	var card = _package_card(event, index)
	if card == null:
		return false
	var cost := _package_cost(ctx, event, card)
	if cost < 0 or int(ctx["macro"].get_player_chips()) < cost:
		return false
	return ctx["views"].is_connected_to(card, "card_clicked", event, PACKAGE_METHOD)


func _package_chosen(event) -> bool:
	if _chosen_event_id == event.get_instance_id():
		return true
	var queue: Array = event.get("ball_queue")
	return _ball(event) != null or not queue.is_empty()


# A launch is offered when the lever is ready, no pull is in progress, and a ball is waiting to be launched
# (EventPachinko.gd:422, 350-353). Nothing is offered while a timed release is pending, so the bridge is busy.
func _launch_legal(event) -> bool:
	return _pending_release.is_empty() and _lever_ready(event)


func _lever_ready(event) -> bool:
	var lever = event.get("lever")
	if not _is_playing() or lever == null or not is_instance_valid(lever):
		return false
	return bool(lever.get("can_be_pulled")) and not bool(lever.get("being_pulled")) and _ball(event) != null


# Jiggle is offered while a ball is in play, the lever is idle and the game's own jiggle gate is open (EventPachinko.gd:453-458).
func _jiggle_legal(event) -> bool:
	var lever = event.get("lever")
	var timer = event.get("jiggle_timer")
	if _ball(event) == null or lever == null or timer == null or not is_instance_valid(timer):
		return false
	if bool(lever.get("can_be_pulled")) or bool(lever.get("being_pulled")):
		return false
	return timer.is_stopped() and bool(event.get("can_jiggle")) and _jiggler(event) != null


func _skip_legal(ctx: Dictionary, event) -> bool:
	return _is_playing() and ctx["views"].is_usable_button(event.get("skip_event_button"))


func _package_card(event, index: int) -> Variant:
	var cards: Array = event.get("choice_card_array")
	if index < 0 or index >= cards.size():
		return null
	var card = cards[index]
	if card == null or not is_instance_valid(card):
		return null
	return card


# Cost and ball count are the arguments bound to the package's click handler (EventPachinko.gd:189-192). -1 when unknown,
# which is never affordable.
func _package_cost(ctx: Dictionary, event, card) -> int:
	var value = ctx["views"].bound_argument(card, "card_clicked", event, PACKAGE_METHOD, CHIP_COST_ARG)
	return int(value) if value != null else -1


func _package_ball_count(ctx: Dictionary, event, card) -> int:
	var value = ctx["views"].bound_argument(card, "card_clicked", event, PACKAGE_METHOD, BALL_COUNT_ARG)
	return int(value) if value != null else -1


func _package_views(ctx: Dictionary, event) -> Array[Dictionary]:
	var packages: Array[Dictionary] = []
	var views = ctx["views"]
	var chips := int(ctx["macro"].get_player_chips())
	for index in PACKAGE_COUNT:
		var card = _package_card(event, index)
		if card == null:
			continue
		var cost := _package_cost(ctx, event, card)
		packages.append({
			"index": index,
			"name": views.plain_text(str(card.get_card_name())),
			"cost": cost,
			"ballCount": _package_ball_count(ctx, event, card),
			"affordable": cost >= 0 and chips >= cost,
			"chosen": _package_chosen(event),
		})
	return packages


# Tulip names and descriptions are the game's own translation keys. The description is formatted with the tulip's rewards,
# then stripped of markup (EventPachinkoTulip.gd:71-73).
func _tulip_views(ctx: Dictionary, event) -> Array[Dictionary]:
	var tulips: Array[Dictionary] = []
	var node = event.get_node_or_null(TULIPS_NODE)
	if node == null:
		return tulips
	var views = ctx["views"]
	for child in node.get_children():
		if not child.is_in_group(&"tulip"):
			continue
		var kind := int(child.get("tulip_type"))
		var rewards = child.get("rewards")
		if not (rewards is Dictionary):
			rewards = event.get("rewards")
		tulips.append({
			"x": child.position.x,
			"y": child.position.y,
			"type": kind,
			"name": views.localised("EVENT_PACHINKO_TULIP_%d_NAME" % kind),
			"description": views.plain_text(tr("EVENT_PACHINKO_TULIP_%d_DESCRIPTION" % kind).format(rewards)),
		})
	return tulips


func _prize_card_id(event) -> Variant:
	var rewards: Dictionary = event.get("rewards")
	return rewards.get("random_card_id")


func _last_launch_view(event) -> Variant:
	if _last_launch.is_empty() or _last_launch["eventId"] != event.get_instance_id():
		return null
	return {
		"requestedFrames": _last_launch["requestedFrames"],
		"releasePullFrame": _last_launch["releasePullFrame"],
	}


func _lever_view(lever) -> Dictionary:
	var view := {
		"pullFrame": null,
		"leverAnimation": "",
		"leverBeingPulled": false,
		"leverCanBePulled": false,
		"msSincePress": null,
	}
	if lever == null or not is_instance_valid(lever):
		return view
	var animation := ""
	var frame := 0
	var sprite = lever.get("animated_sprite")
	if sprite != null and is_instance_valid(sprite):
		animation = str(sprite.animation)
		frame = int(sprite.frame)
	var max_frames := int(lever.get("max_frames"))
	# A down pull counts up from the top of the lever, an up stroke counts back down (EventPachinkoLever.gd:20-60).
	if animation == "down":
		view["pullFrame"] = frame
	elif animation == "up":
		view["pullFrame"] = max_frames - 1 - frame
	view["leverAnimation"] = animation
	view["leverBeingPulled"] = bool(lever.get("being_pulled"))
	view["leverCanBePulled"] = bool(lever.get("can_be_pulled"))
	if view["leverBeingPulled"]:
		view["msSincePress"] = int(float(lever.get("delta_time_since_last_frame")) * 1000.0)
	return view


func _ball_view(ball) -> Variant:
	if ball == null:
		return null
	var velocity = ball.get("linear_velocity")
	var vx: Variant = null
	var vy: Variant = null
	if velocity is Vector2:
		vx = velocity.x
		vy = velocity.y
	return {"x": ball.position.x, "y": ball.position.y, "vx": vx, "vy": vy}


func _ball(event) -> Variant:
	var ball = event.get("active_ball")
	if ball == null or not is_instance_valid(ball):
		return null
	return ball


func _jiggler(event) -> Variant:
	return event.get_node_or_null(JIGGLER_NODE)


func _prompt(event) -> String:
	if _package_chosen(event):
		return "Pachinko: launch:<k> pulls the lever and releases it after about k/60 s; your timing is not exact. The lever goes down over about 0.5 s, holds, comes back up, and repeats every ~1.1 s; a deeper lever launches harder. Jiggle the machine if a ball gets stuck."
	return "Pachinko: choose a package of balls. The chips are spent when you choose."


func _dialogue_showing(ctx: Dictionary) -> bool:
	var manager: Variant = ctx["views"].valid_object(ctx["macro"], "dialogue_manager")
	return manager != null and bool(manager.get("showing_dialogue"))


func _is_playing() -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


func _event(ctx: Dictionary) -> Variant:
	var macro = ctx["macro"]
	if macro == null:
		return null
	return ctx["observer"].find_child_scene(macro, EVENT_NAME)
