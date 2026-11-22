extends Node

const PROTOCOL_VERSION := 1
const BRIDGE_VERSION := "0.3.0"
const HOST := "127.0.0.1"
const PORT_ARG_PREFIX := "--harness-port="
const DEV_ARG := "--harness-dev"
const OBSERVER_FILE := "Observer.gd"
const VIEWS_FILE := "Views.gd"
const GAME_LOG_FILE := "GameLog.gd"
const PERF_FILE := "Perf.gd"
const HANDLERS_DIR := "handlers"
const HANDLER_FILES := [
	"Title.gd",
	"DeckSelection.gd",
	"CustomStartingDeck.gd",
	"RunEnd.gd",
	"events/MacroChoice.gd",
	"events/EventStartOfFloor.gd",
	"events/EventLuckyCharmReward.gd",
	"events/EventRelicReward.gd",
	"events/EventFortuneTellerOne.gd",
	"events/EventFortuneTellerTwo.gd",
	"events/EventFortuneTellerThree.gd",
	"events/EventShopStandard.gd",
	"events/EventShopSpecialOnly.gd",
	"events/EventShopUnchosen.gd",
	"events/EventShopRerollable.gd",
	"Reward.gd",
	"LandCardChoice.gd",
	"Encounter.gd",
	"RoomChoice.gd",
	"events/EventShopCardRemoval.gd",
	"events/EventMemory.gd",
	"events/SimpleChoiceEvent.gd",
	"events/EventSofaSleeper.gd",
	"events/EventCollectorHeal.gd",
	"events/EventCardPrinter.gd",
	"events/EventLootBox.gd",
	"events/EventRoulette.gd",
	"events/EventCrownAnchor.gd",
	"events/EventTradeOffer.gd",
	"events/EventCounterfeiterFlip.gd",
	"events/EventCounterfeiterSticker.gd",
	"events/EventRatMaze.gd",
	"events/EventGoFish.gd",
	"events/EventMontyHall.gd",
	"events/EventThreeCardMonte.gd",
	"events/EventCryptoBro.gd",
	"events/EventPachinko.gd",
	"events/EventInterrogation.gd",
]
const NEWLINE_BYTE := 10
const SETTLE_FRAMES := 3
# The deck display counts as still after its position is unchanged for this many frames.
const DECK_STILL_FRAMES := 3
# A dialogue is cleared only after it has been continuously shown this many frames, so the bridge is never faster than a
# human. This avoids races with events that defer state changes after showing a dialogue (ChangeDirection).
const DIALOGUE_MIN_FRAMES := 10
const GRACE_FRAMES := 30
const ROOM_CARDS_STILL_FRAMES := 20
const ROOM_CARDS_WAIT_MS := 8000
const DEFAULT_TIMEOUT_MS := 60000
const LOG_CAP := 200
const HIT_ACTION := "hit"
const STAND_ACTION := "stand"
const PHASE_BUSY := "busy"
const PHASE_UNKNOWN := "unknown"
const PHASE_ENCOUNTER := "encounter"
const PHASE_ENCOUNTER_CHOICE := "encounter_choice"
const FRAME_EVENT := "frame"
const FRAMES_MAX_FPS := 60.0
# The frame_idle line says the screen is unchanged; at most one per this many milliseconds while frames are skipped.
const FRAME_IDLE_EVENT := "frame_idle"
const FRAME_IDLE_INTERVAL_MS := 1000
# Captures in flight: readbacks not yet completed, PNG encodes running, and captures held in the line. A readback
# that has not completed within the timeout is dropped, so it cannot stall the stream. The result key is where the
# encode worker leaves its frame event on the holder.
const FRAME_READBACKS_MAX := 3
const FRAME_ENCODES_MAX := 2
const FRAME_FIFO_MAX := 6
const FRAME_READBACK_TIMEOUT_MS := 500
const FRAME_RESULT_META := "result"
# The encode time and PNG size a worker leaves on its holder, for the perf line (Perf.gd).
const ENCODE_META := "encode"

var _server: TCPServer
var _client: StreamPeerTCP
var _inbox := PackedByteArray()
var _observer: Variant
var _views: Variant
var _game_log: Variant
var _perf: Variant = null
var _handlers: Array = []
var _queue: Array[Dictionary] = []
var _log: Array[Dictionary] = []
var _last_phase := ""
var _last_signature := ""
var _candidate_signature := ""
var _candidate_count := 0
var _dialogue_key := ""
var _dialogue_frames := 0
var _settled := false
var _dev_enabled := false
var _settled_signature := ""
var _settled_decision: Variant = null
var _seq := 0
var _frames_fps := 0.0
var _frames_due_ms := 0
var _frame_seq := 0
var _frame_fifo: Array = []
var _warned_sync_capture := false
# The raw bytes of the last capture compared, in capture order, and the time of the last frame_idle line.
var _frame_baseline := PackedByteArray()
var _frame_idle_at_ms := 0
var _ended_events := {}
var _deck_position: Variant = null
var _deck_still_frames := 0
# The handler and phase of the last frame, for the context of the perf line.
var _last_handler: Variant = null


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	TranslationServer.set_locale("en")
	_dev_enabled = _has_user_arg(DEV_ARG)
	var port := _read_port()
	if port <= 0:
		push_error("HarnessBridge: no valid %s argument after '--', bridge inactive" % PORT_ARG_PREFIX)
		set_process(false)
		return
	push_warning("HarnessBridge loaded, port %d" % port)
	_server = TCPServer.new()
	var listen_error := _server.listen(port, HOST)
	if listen_error != OK:
		push_error("HarnessBridge: cannot listen on %s:%d (error %d), bridge inactive" % [HOST, port, listen_error])
		set_process(false)
		return
	_load_support_scripts()
	_consume_requests()


func _exit_tree() -> void:
	_frame_reset()
	if _client != null:
		_client.disconnect_from_host()
	if _server != null:
		_server.stop()


func _process(delta: float) -> void:
	if _server == null:
		return
	var started := Time.get_ticks_usec()
	_process_step()
	if _perf == null:
		return
	_perf.end_frame(Time.get_ticks_usec() - started, delta)
	if _perf.window_due(Time.get_ticks_msec()):
		_perf.emit_window(_perf_context())


func _process_step() -> void:
	_track_frame()
	if _server.is_connection_available():
		_accept_client()
	if _client == null:
		return
	_client.poll()
	if _client.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		_drop_client()
		return
	var available := _client.get_available_bytes()
	if available > 0:
		var read := _client.get_partial_data(available)
		if read[0] == OK:
			_inbox.append_array(read[1])
	var started := Time.get_ticks_usec()
	_drain_lines()
	_perf_add("drain_lines", started)
	started = Time.get_ticks_usec()
	_push_frame_if_due()
	_perf_add("push_frame", started)


func _read_port() -> int:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with(PORT_ARG_PREFIX):
			return arg.trim_prefix(PORT_ARG_PREFIX).to_int()
	return -1


func _has_user_arg(name: String) -> bool:
	return name in OS.get_cmdline_user_args()


func _load_support_scripts() -> void:
	var base_dir := _base_dir()
	var observer_script := load(base_dir.path_join(OBSERVER_FILE)) as GDScript
	var views_script := load(base_dir.path_join(VIEWS_FILE)) as GDScript
	var game_log_script := load(base_dir.path_join(GAME_LOG_FILE)) as GDScript
	# The perf timer is optional: without it the bridge runs as before, and only the HARNESS_PERF lines are missing.
	var perf_script := load(base_dir.path_join(PERF_FILE)) as GDScript
	if perf_script != null:
		_perf = perf_script.new()
	else:
		push_error("HarnessBridge: cannot load the perf timer from " + base_dir)
	if observer_script == null or views_script == null or game_log_script == null:
		push_error("HarnessBridge: cannot load observer, views or game log scripts from " + base_dir)
		return
	_views = views_script.new()
	_observer = observer_script.new()
	_observer.setup(_views)
	_game_log = game_log_script.new()
	_game_log.setup(_views, _observer, _perf)
	for file in HANDLER_FILES:
		var handler_script := load(base_dir.path_join(HANDLERS_DIR).path_join(file)) as GDScript
		if handler_script == null:
			push_error("HarnessBridge: cannot load handler " + file)
			continue
		_handlers.append(handler_script.new())


func _base_dir() -> String:
	var self_script: Script = get_script()
	return self_script.resource_path.get_base_dir()


func _accept_client() -> void:
	if _client != null:
		_client.disconnect_from_host()
	_client = _server.take_connection()
	_inbox.clear()
	_queue.clear()
	_frame_reset()
	_frames_fps = 0.0


func _drop_client() -> void:
	_client = null
	_inbox.clear()
	_frame_reset()
	_frames_fps = 0.0


func _drain_lines() -> void:
	var newline := _inbox.find(NEWLINE_BYTE)
	while newline != -1:
		var line := _inbox.slice(0, newline).get_string_from_utf8()
		_inbox = _inbox.slice(newline + 1)
		_enqueue_line(line)
		newline = _inbox.find(NEWLINE_BYTE)


func _enqueue_line(line: String) -> void:
	var text := line.strip_edges()
	if text.is_empty():
		return
	var parsed: Variant = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		_send(_error(-1, "bad_params", "request must be a JSON object"))
		return
	var request: Dictionary = parsed
	_queue.append({
		"id": _read_id(request),
		"method": str(request.get("method", "")),
		"params": _read_params(request),
	})


func _read_id(request: Dictionary) -> int:
	var raw: Variant = request.get("id", -1)
	if typeof(raw) == TYPE_FLOAT or typeof(raw) == TYPE_INT:
		return int(raw)
	return -1


func _read_params(request: Dictionary) -> Dictionary:
	var raw: Variant = request.get("params", {})
	if typeof(raw) == TYPE_DICTIONARY:
		return raw
	return {}


func _consume_requests() -> void:
	while true:
		if _queue.is_empty():
			await get_tree().process_frame
			continue
		var request: Dictionary = _queue.pop_front()
		var started := Time.get_ticks_usec()
		var response: Dictionary = await _handle_request(request)
		if _perf != null:
			_perf.add_request(str(request["method"]), Time.get_ticks_usec() - started)
		_send(response)


func _handle_request(request: Dictionary) -> Dictionary:
	var id: int = request["id"]
	var params: Dictionary = request["params"]
	match str(request["method"]):
		"hello":
			return _ok(id, _hello())
		"observe":
			return _observe(id, params)
		"configure":
			return _configure(id, params)
		"frames":
			return _frames(id, params)
		"wait":
			return await _wait(id, params)
		"act":
			return await _act(id, params)
		"dev_goto_room", "dev_set_chips", "dev_list_rooms", "dev_charm_texts", "dev_add_card", "dev_add_charm", "dev_script_error":
			return await _dev(id, str(request["method"]), params)
		_:
			return _error(id, "unknown_method", "unknown method: " + str(request["method"]))


func _hello() -> Dictionary:
	return {
		"protocolVersion": PROTOCOL_VERSION,
		"bridgeVersion": BRIDGE_VERSION,
		"gameVersion": str(ProjectSettings.get_setting("application/config/version", "")),
		"godotVersion": Engine.get_version_info().string,
	}


func _observe(id: int, params: Dictionary) -> Dictionary:
	if _observer == null:
		return _error(id, "internal", "observer script is not loaded")
	var frame := _compute_frame()
	var observation := _observation(frame)
	if bool(params.get("debug", false)):
		observation["debug"] = _debug_frame(frame)
	return _ok(id, observation)


func _wait(id: int, params: Dictionary) -> Dictionary:
	var timeout_ms := _read_timeout(params)
	if timeout_ms < 0:
		return _error(id, "bad_params", "timeoutMs must be a positive number")
	var deadline := Time.get_ticks_msec() + timeout_ms
	while Time.get_ticks_msec() < deadline:
		var frame := _compute_frame()
		if _is_settled(frame):
			return _ok(id, _observation(frame))
		await get_tree().process_frame
	return _timeout_error(id, timeout_ms)


func _act(id: int, params: Dictionary) -> Dictionary:
	var action_id: Variant = params.get("actionId", null)
	if typeof(action_id) != TYPE_STRING or str(action_id).is_empty():
		return _error(id, "bad_params", "actionId must be a non-empty string")
	var timeout_ms := _read_timeout(params)
	if timeout_ms < 0:
		return _error(id, "bad_params", "timeoutMs must be a positive number")
	var before := _compute_frame()
	if not _is_settled(before):
		return _error(id, "illegal_action", "decision is not settled", _observation(before))
	if not _offers_action(str(action_id)):
		return _error(id, "illegal_action", "action is not offered: " + str(action_id), _observation(before))
	var handler: Variant = before["handler"]
	var log_mark := _log.size()
	var is_stand := str(action_id) == STAND_ACTION
	# The odds are read before the action changes anything, so they are the odds the agent chose on.
	var odds: Variant = _action_odds(before, str(action_id))
	if is_stand:
		_append_log(_game_log.begin_player_stand(before["ctx"]["game_controller"]))
	var performed: bool = handler != null and handler.perform(before["ctx"], str(action_id))
	if is_stand:
		_game_log.end_player_stand()
	if not performed:
		_log.resize(log_mark)
		return _error(id, "internal", "handler did not perform action: " + str(action_id))
	var ended_node: Variant = before["event_node"]
	if is_instance_valid(ended_node) and handler.has_method("ends_event") and handler.ends_event(str(action_id)):
		_ended_events[ended_node.get_instance_id()] = true
	var start_signature := str(before["signature"])
	_discard_settled()
	var start_seq := _seq
	if not await _await_change(start_signature):
		var after := _compute_frame()
		var error_text: String = after["handler"].error_text(after["ctx"]) if after["handler"] != null else ""
		return _error(id, "action_rejected", "action had no effect: " + str(action_id), {"errorText": error_text})
	return await _settle_after_action(id, start_seq, timeout_ms, odds)


# The odds of a hit or a stand, read from the player's side before the action is performed. Only those two actions
# have odds; any other action gets null.
func _action_odds(frame: Dictionary, action_id: String) -> Variant:
	if action_id != HIT_ACTION and action_id != STAND_ACTION:
		return null
	return _observer.hit_odds(frame["ctx"]["game_controller"])


# Waits up to GRACE_FRAMES for the observation signature to differ from start_signature.
func _await_change(start_signature: String) -> bool:
	for _frame_index in GRACE_FRAMES:
		await get_tree().process_frame
		if _last_signature != start_signature:
			return true
	return false


# Waits for a new settled decision after start_seq, as `act` does.
# The odds are added to the result only when given (a hit or a stand).
func _settle_after_action(id: int, start_seq: int, timeout_ms: int, odds: Variant = null) -> Dictionary:
	var deadline := Time.get_ticks_msec() + timeout_ms
	while Time.get_ticks_msec() < deadline:
		var current := _compute_frame()
		if _seq > start_seq and _is_settled(current):
			var result: Dictionary = {"observation": _observation(current)}
			var taken: Dictionary = _take_log()
			result["log"] = taken["log"]
			var card_stats: Array = taken["card_stats"]
			if not card_stats.is_empty():
				result["cardStats"] = card_stats
			var hidden_busts: Array = taken["hidden_busts"]
			if not hidden_busts.is_empty():
				result["hiddenBusts"] = hidden_busts
			if odds != null:
				result["odds"] = odds
			return _ok(id, result)
		await get_tree().process_frame
	return _timeout_error(id, timeout_ms)


# Dev methods exist only with the --harness-dev user arg (docs/architecture.md section 3). Testing only.
func _dev(id: int, method: String, params: Dictionary) -> Dictionary:
	if not _dev_enabled:
		return _error(id, "unknown_method", "unknown method: " + method)
	match method:
		"dev_list_rooms":
			return _dev_list_rooms(id)
		"dev_charm_texts":
			return _dev_charm_texts(id)
		"dev_goto_room":
			return await _dev_goto_room(id, params)
		"dev_add_card":
			return await _dev_add_card(id, params)
		"dev_add_charm":
			return await _dev_add_charm(id, params)
		"dev_script_error":
			return await _dev_script_error(id, params)
		_:
			return await _dev_set_chips(id, params)


func _dev_list_rooms(id: int) -> Dictionary:
	var room_ids: Array = RoomList.ROOM_DICTIONARY.keys()
	room_ids.sort()
	var rooms: Array[Dictionary] = []
	for room_id in room_ids:
		var room: Dictionary = RoomList.ROOM_DICTIONARY[room_id]
		rooms.append({
			"id": str(room_id),
			"type": str(room.get("type", "")),
			"floor": room.get("floor", null),
		})
	return _ok(id, {"rooms": rooms})


# Every lucky charm's text at x_value 1, 10 missing HP and no deck, so a placeholder left in a text shows up here.
func _dev_charm_texts(id: int) -> Dictionary:
	var charm_ids: Array = LuckyCharmList.LUCKY_CHARM_DICTIONARY.keys()
	charm_ids.sort()
	var charms: Array[Dictionary] = []
	for charm_id in charm_ids:
		var entry: Dictionary = LuckyCharmList.LUCKY_CHARM_DICTIONARY[charm_id]
		charms.append({
			"id": int(charm_id),
			"name": tr(str(entry.get(DataAccess.NAME, ""))),
			"text": _views.charm_description(int(charm_id), 1, 10, ""),
		})
	return _ok(id, {"charms": charms})


# Replays the game's own room pick: clear the choice nodes, then emit next_room_chosen as a click would.
func _dev_goto_room(id: int, params: Dictionary) -> Dictionary:
	var room_id: Variant = params.get("roomId", null)
	if typeof(room_id) != TYPE_STRING or str(room_id).is_empty():
		return _error(id, "bad_params", "roomId must be a non-empty string")
	if not RoomList.ROOM_DICTIONARY.has(room_id):
		return _error(id, "bad_params", "unknown room: " + str(room_id))
	var timeout_ms := _read_timeout(params)
	if timeout_ms < 0:
		return _error(id, "bad_params", "timeoutMs must be a positive number")
	var before := _compute_frame()
	if not _is_settled(before):
		return _error(id, "illegal_action", "decision is not settled", _observation(before))
	if before["phase"] != "room_choice" or before["ctx"]["macro"] == null:
		return _error(id, "illegal_action", "dev_goto_room needs phase room_choice, got " + str(before["phase"]), _observation(before))
	# The room screen is the MacroController child RoomChoiceUI; the "choice_ui" property is the reward screen.
	var choice_ui: Variant = before["ctx"]["macro"].get_node_or_null("RoomChoiceUI")
	if not is_instance_valid(choice_ui):
		return _error(id, "illegal_action", "room choice screen is not available", _observation(before))
	# The room cards fly in over a few tweens that RoomChoiceUI.move_cards_quickly drives from a coroutine holding the
	# card nodes. Freeing the cards before it finishes kills the game silently (0xC0000005), and the screen is already
	# settled while they move, so wait until they have come to rest and take the frame again.
	if not await _await_room_cards_still(choice_ui):
		return _error(id, "timeout", "the room cards did not come to rest")
	before = _compute_frame()
	if not _is_settled(before) or before["phase"] != "room_choice" or before["ctx"]["macro"] == null:
		return _error(id, "illegal_action", "the room choice changed while the cards moved", _observation(before))
	choice_ui = before["ctx"]["macro"].get_node_or_null("RoomChoiceUI")
	if not is_instance_valid(choice_ui):
		return _error(id, "illegal_action", "room choice screen is not available", _observation(before))
	var start_signature := str(before["signature"])
	var start_seq := _seq
	_dev_match_floor(before["ctx"]["macro"], str(room_id))
	choice_ui.clear_room_choice_nodes()
	choice_ui.next_room_chosen.emit(str(room_id), true)
	_discard_settled()
	if not await _await_change(start_signature):
		return _error(id, "action_rejected", "room pick had no effect: " + str(room_id))
	return await _settle_after_action(id, start_seq, timeout_ms)


# A dev jump keeps the current floor, but events of the VIP area and the underground casino check the floor they are on
# (EventChangeDirection._ready shows its intro, and so becomes playable, only on those two floors). A room of either
# floor, jumped to from any other floor, moves the run to that room's floor first. Dev methods only.
func _dev_match_floor(macro: Variant, room_id: String) -> void:
	if not is_instance_valid(macro):
		return
	var current := str(macro.get("floor_name"))
	if current == RoomList.FLOOR_NAME_VIP_AREA or current == RoomList.FLOOR_NAME_UNDERGROUND_CASINO:
		return
	if room_id.begins_with(RoomList.FLOOR_NAME_VIP_AREA + "_"):
		macro.set("floor_name", RoomList.FLOOR_NAME_VIP_AREA)
	elif room_id.begins_with(RoomList.FLOOR_NAME_UNDERGROUND_CASINO + "_"):
		macro.set("floor_name", RoomList.FLOOR_NAME_UNDERGROUND_CASINO)


# True once the room screen's cards (the offered rooms and the history and future cards) have kept their positions for
# ROOM_CARDS_STILL_FRAMES frames in a row and the screen's own moving flag is down. False after ROOM_CARDS_WAIT_MS.
func _await_room_cards_still(choice_ui: Variant) -> bool:
	var deadline := Time.get_ticks_msec() + ROOM_CARDS_WAIT_MS
	var last_positions: Array = []
	var still_frames := 0
	while Time.get_ticks_msec() < deadline:
		if not is_instance_valid(choice_ui):
			return false
		var positions: Array = []
		for child in choice_ui.get_children():
			if child is Node2D and child.is_in_group("choices"):
				positions.append(child.position)
		var moving: bool = bool(choice_ui.get("cards_are_being_moved_quickly"))
		if not moving and positions == last_positions:
			still_frames += 1
		else:
			still_frames = 0
		if still_frames >= ROOM_CARDS_STILL_FRAMES:
			return true
		last_positions = positions
		await get_tree().process_frame
	return false


# Sets the run's chips through MacroController's own setter, which also updates the chip display.
func _dev_set_chips(id: int, params: Dictionary) -> Dictionary:
	var raw: Variant = params.get("chips", null)
	if not _is_non_negative_int(raw):
		return _error(id, "bad_params", "chips must be a non-negative integer")
	var before := _compute_frame()
	if not _is_settled(before):
		return _error(id, "illegal_action", "decision is not settled", _observation(before))
	if before["phase"] == PHASE_ENCOUNTER or before["phase"] == PHASE_ENCOUNTER_CHOICE:
		return _error(id, "illegal_action", "dev_set_chips is not allowed inside an encounter", _observation(before))
	var macro: Variant = before["ctx"]["macro"]
	if macro == null:
		return _error(id, "illegal_action", "no run in progress", _observation(before))
	macro._set_player_chips_with_feedback(int(raw))
	_discard_settled()
	return await _wait(id, params)


# Testing only: raises one runtime script error inside a helper (an index past the end of an empty array). Godot logs
# it as SCRIPT ERROR, the helper returns null, and the bridge answers as usual.
func _dev_script_error(id: int, params: Dictionary) -> Dictionary:
	push_error("Harness: dev_script_error push_error probe")
	var fired: Variant = _index_past_end([])
	print("Harness: dev_script_error helper returned %s" % str(fired))
	return await _wait(id, params)


func _index_past_end(empty: Array) -> Variant:
	return empty[3]


# Adds a card to the run deck through the game's own logical add, as the event card printer does. The card is built
# from the CARD scene and only needs its id; it is freed at once because the deck keeps ids, not nodes. With foil, the
# copy is a foil one: is_foil is set before the add, and the game's add copies it into the deck's foil cards. With x, the
# copy's x value is set after the id is set and before the add, which copies it into the deck's x values.
func _dev_add_card(id: int, params: Dictionary) -> Dictionary:
	var card_id: Variant = params.get("id", null)
	if typeof(card_id) != TYPE_STRING or str(card_id).is_empty():
		return _error(id, "bad_params", "id must be a non-empty string")
	if not CardList.CARD_DICTIONARY.has(card_id):
		return _error(id, "bad_params", "unknown card: " + str(card_id))
	var foil: Variant = params.get("foil", false)
	if typeof(foil) != TYPE_BOOL:
		return _error(id, "bad_params", "foil must be a boolean")
	var x_value: Variant = null
	if params.has("x"):
		var raw_x: Variant = params["x"]
		if typeof(raw_x) == TYPE_INT:
			x_value = int(raw_x)
		elif typeof(raw_x) == TYPE_FLOAT and is_finite(raw_x) and raw_x == floorf(raw_x):
			x_value = int(raw_x)
		else:
			return _error(id, "bad_params", "x must be a whole number")
	var before := _compute_frame()
	if not _is_settled(before):
		return _error(id, "illegal_action", "decision is not settled", _observation(before))
	if before["phase"] == PHASE_ENCOUNTER or before["phase"] == PHASE_ENCOUNTER_CHOICE:
		return _error(id, "illegal_action", "dev_add_card is not allowed inside an encounter", _observation(before))
	var macro: Variant = before["ctx"]["macro"]
	if macro == null:
		return _error(id, "illegal_action", "no run in progress", _observation(before))
	var card = Scenes.get_packed_scene(Scenes.SceneTypes.CARD).instantiate()
	macro.add_child(card)
	card.set_card_id(card_id)
	if x_value != null:
		card.x_value = x_value
	if bool(foil):
		card.is_foil = true
	macro.logically_add_card_to_deck(card)
	card.queue_free()
	_discard_settled()
	return await _wait(id, params)


# Gives the player a lucky charm the way the game's debug charm picker does: the logical list gets {ID, X_VAL}, then
# initialise_lucky_charms rebuilds every charm node, so old node references are stale and are never kept. Broken
# Mirror's pickup effect then runs on the new node without an await. The other pickup effects (Black Spot, Cereal,
# White Elephant) are skipped and the result says so in skippedEffect. Collection stats are not touched.
func _dev_add_charm(id: int, params: Dictionary) -> Dictionary:
	var raw: Variant = params.get("id", null)
	var charm_id := -1
	if typeof(raw) == TYPE_INT:
		charm_id = int(raw)
	elif typeof(raw) == TYPE_FLOAT and is_finite(raw) and raw == floorf(raw):
		charm_id = int(raw)
	else:
		return _error(id, "bad_params", "id must be a whole number")
	if not LuckyCharmList.LUCKY_CHARM_DICTIONARY.has(charm_id):
		return _error(id, "bad_params", "unknown charm: " + str(charm_id))
	var timeout_ms := _read_timeout(params)
	if timeout_ms < 0:
		return _error(id, "bad_params", "timeoutMs must be a positive number")
	var before := _compute_frame()
	if not _is_settled(before):
		return _error(id, "illegal_action", "decision is not settled", _observation(before))
	if before["phase"] == PHASE_ENCOUNTER or before["phase"] == PHASE_ENCOUNTER_CHOICE:
		return _error(id, "illegal_action", "dev_add_charm is not allowed inside an encounter", _observation(before))
	var macro: Variant = before["ctx"]["macro"]
	if macro == null:
		return _error(id, "illegal_action", "no run in progress", _observation(before))
	var held_charms: Variant = macro.get("player_lucky_charms")
	if typeof(held_charms) != TYPE_ARRAY:
		return _error(id, "illegal_action", "the run has no lucky charm list", _observation(before))
	for held in held_charms:
		if typeof(held) == TYPE_DICTIONARY and int(held.get(DataAccess.ID, -1)) == charm_id:
			return _error(id, "bad_params", "charm already held: " + str(charm_id))
	var controller: Variant = macro.get("lucky_charm_controller")
	if not is_instance_valid(controller):
		return _error(id, "illegal_action", "lucky charm controller is not available", _observation(before))
	var entry: Dictionary = LuckyCharmList.LUCKY_CHARM_DICTIONARY[charm_id]
	held_charms.append({DataAccess.ID: charm_id, DataAccess.X_VAL: entry[DataAccess.X_VAL]})
	# The game's debug picker clears the focused node before it rebuilds the charms. NavigationController still
	# reads the old focused charm afterwards, so the same clear is done here.
	if is_instance_valid(NavigationController) and NavigationController.has_method("clear_currently_focused_node"):
		NavigationController.clear_currently_focused_node()
	controller.initialise_lucky_charms(held_charms)
	var charm_list: Variant = controller.get("lucky_charm_list")
	var new_charm: Variant = null
	if typeof(charm_list) == TYPE_ARRAY and not (charm_list as Array).is_empty():
		new_charm = (charm_list as Array).back()
	var skipped := false
	var pickup_started := false
	var pickup_done: Dictionary = {"done": false}
	if is_instance_valid(new_charm) and Utilities.object_has_effect_type(new_charm, LuckyCharmParameters.EFFECT_LUCKY_CHARM_REWARD_CHOSEN):
		if charm_id == LuckyCharmList.Charm.BROKEN_MIRROR:
			# The effect finishes with lucky_charm_taken_effect_completed on the charm node, as the game's reward event waits for it.
			new_charm.lucky_charm_taken_effect_completed.connect(_mark_pickup_done.bind(pickup_done), CONNECT_ONE_SHOT)
			new_charm.effect_resource.enact_lucky_charm_taken_effect(macro, new_charm)
			pickup_started = true
		else:
			skipped = true
	# The room choice must not settle while the pickup effect is still adding its cards, so wait for its completion.
	if pickup_started:
		var deadline := Time.get_ticks_msec() + timeout_ms
		while not bool(pickup_done["done"]) and is_instance_valid(new_charm) and Time.get_ticks_msec() < deadline:
			await get_tree().process_frame
		if not bool(pickup_done["done"]):
			return _error(id, "timeout", "the pickup effect of charm %d did not finish" % charm_id, _observation(_compute_frame()))
	_discard_settled()
	var waited: Dictionary = await _wait(id, params)
	if waited.get("ok", false):
		(waited["result"] as Dictionary)["skippedEffect"] = skipped
	return waited


func _mark_pickup_done(pickup_done: Dictionary) -> void:
	pickup_done["done"] = true


func _is_non_negative_int(value: Variant) -> bool:
	if typeof(value) == TYPE_INT:
		return value >= 0
	if typeof(value) == TYPE_FLOAT:
		return is_finite(value) and value >= 0.0 and value == floorf(value)
	return false


func _configure(id: int, params: Dictionary) -> Dictionary:
	if params.has("timeScale") and not _is_positive_number(params["timeScale"]):
		return _error(id, "bad_params", "timeScale must be a positive number")
	if params.has("animationSpeed") and not _is_positive_number(params["animationSpeed"]):
		return _error(id, "bad_params", "animationSpeed must be a positive number")
	if params.has("timeScale"):
		Engine.time_scale = float(params["timeScale"])
	if params.has("animationSpeed"):
		PlayerSettings.set_setting("animation_speed", float(params["animationSpeed"]))
	return _ok(id, {
		"timeScale": Engine.time_scale,
		"animationSpeed": PlayerSettings.animation_speed,
	})


# Starts or stops (fps 0) the frame stream. The captures themselves run in _process, outside the request queue.
func _frames(id: int, params: Dictionary) -> Dictionary:
	var raw_fps: Variant = params.get("fps", null)
	if not _is_number_in_range(raw_fps, 0.0, FRAMES_MAX_FPS):
		return _error(id, "bad_params", "fps must be a number from 0 to %d" % int(FRAMES_MAX_FPS))
	_frame_reset()
	_frames_fps = float(raw_fps)
	_frames_due_ms = 0
	return _ok(id, {})



# Sends the frames that are due, in capture order, then starts the next capture when its interval is due. A capture is a
# GPU readback of the root viewport that completes on the main thread. Up to FRAME_READBACKS_MAX readbacks and
# FRAME_ENCODES_MAX PNG encodes run at once, and captures always leave in the order they were taken.
func _push_frame_if_due() -> void:
	if _client == null or _frames_fps <= 0.0:
		return
	_frame_advance()
	if _frame_count("reading") >= FRAME_READBACKS_MAX or _frame_fifo.size() >= FRAME_FIFO_MAX:
		return
	var now := Time.get_ticks_msec()
	if now < _frames_due_ms:
		return
	_frames_due_ms = now + int(1000.0 / _frames_fps)
	var unix_ms := int(Time.get_unix_time_from_system() * 1000.0)
	if not _start_async_capture(unix_ms):
		_start_sync_capture(unix_ms)


# Moves the captures forward in capture order: timed-out readbacks are dropped, each arrived capture is compared with
# the one before it, encodes start for changed captures while slots are free, and the captures at the front of the line
# are sent once done (an unchanged one reports idle, subject to the idle interval).
func _frame_advance() -> void:
	_frame_time_out_readbacks()
	_frame_collect_encodes()
	for rec in _frame_fifo:
		if rec["state"] == "reading":
			break
		if rec["state"] == "ready":
			_frame_compare(rec)
	var encoding := _frame_count("encoding")
	for rec in _frame_fifo:
		if encoding >= FRAME_ENCODES_MAX:
			break
		if rec["state"] == "queued":
			_frame_start_encode(rec)
			encoding += 1
	while not _frame_fifo.is_empty():
		var head: Dictionary = _frame_fifo[0]
		if head["state"] == "dropped":
			_frame_fifo.pop_front()
			_perf_count("dropped")
		elif head["state"] == "unchanged":
			_frame_fifo.pop_front()
			_send_idle_if_due(int(head["unix_ms"]))
		elif head["state"] == "done":
			_frame_fifo.pop_front()
			_send_frame(head["result"])
		else:
			break



# Starts an asynchronous readback of the root viewport. Returns false when the renderer has no RenderingDevice or the
# viewport's format is not one the bridge reads, so the caller falls back to the synchronous capture.
func _start_async_capture(unix_ms: int) -> bool:
	var rd: RenderingDevice = RenderingServer.get_rendering_device()
	if rd == null:
		return _fall_back_to_sync_capture("the renderer has no RenderingDevice")
	var viewport: Viewport = get_viewport()
	if not is_instance_valid(viewport):
		return false
	var texture: Texture2D = viewport.get_texture()
	if not is_instance_valid(texture):
		return false
	var tex_rid: RID = RenderingServer.texture_get_rd_texture(texture.get_rid())
	if not tex_rid.is_valid():
		return _fall_back_to_sync_capture("the viewport texture has no RenderingDevice texture")
	var format: RDTextureFormat = rd.texture_get_format(tex_rid)
	if format == null:
		return _fall_back_to_sync_capture("the viewport texture format is unknown")
	var data_format: int = format.format
	var image_format: int = _image_format_for(data_format)
	if image_format < 0:
		return _fall_back_to_sync_capture("viewport data format %d is not read by the bridge" % data_format)
	var width: int = format.width
	var height: int = format.height
	var rec := _new_capture(unix_ms)
	rec["width"] = width
	rec["height"] = height
	rec["image_format"] = image_format
	rd.texture_get_data_async(tex_rid, 0, Callable(self, &"_on_frame_bytes").bind(rec))
	return true



# Runs on the main thread when a readback completes. A readback that already timed out, or that returned no bytes, leaves
# its capture dropped.
func _on_frame_bytes(bytes: PackedByteArray, rec: Dictionary) -> void:
	if rec["state"] != "reading":
		return
	if bytes.is_empty():
		rec["state"] = "dropped"
		return
	rec["bytes"] = bytes
	rec["state"] = "ready"


# Numbers a new capture and puts it at the back of the line. Its readback or sync capture fills it in.
func _new_capture(unix_ms: int) -> Dictionary:
	_frame_seq += 1
	_perf_count("readbacks")
	var rec := {
		"seq": _frame_seq,
		"unix_ms": unix_ms,
		"state": "reading",
		"submit_ms": Time.get_ticks_msec(),
		"bytes": PackedByteArray(),
		"image": null,
		"width": 0,
		"height": 0,
		"image_format": 0,
		"task": -1,
		"holder": null,
		"result": {},
	}
	_frame_fifo.append(rec)
	return rec


func _frame_count(state: String) -> int:
	var count := 0
	for rec in _frame_fifo:
		if rec["state"] == state:
			count += 1
	return count


# A readback that has not completed within FRAME_READBACK_TIMEOUT_MS is dropped, which frees its slot and lets the
# captures behind it go on.
func _frame_time_out_readbacks() -> void:
	var now := Time.get_ticks_msec()
	for rec in _frame_fifo:
		if rec["state"] == "reading" and now - int(rec["submit_ms"]) > FRAME_READBACK_TIMEOUT_MS:
			rec["state"] = "dropped"


# Takes the result of each encode that has finished. An encode that left no frame drops its capture.
func _frame_collect_encodes() -> void:
	for rec in _frame_fifo:
		if rec["state"] != "encoding" or not WorkerThreadPool.is_task_completed(int(rec["task"])):
			continue
		WorkerThreadPool.wait_for_task_completion(int(rec["task"]))
		_perf_take_encode(rec["holder"])
		var result: Variant = rec["holder"].get_meta(FRAME_RESULT_META, null)
		if typeof(result) == TYPE_DICTIONARY:
			rec["state"] = "done"
			rec["result"] = result
		else:
			rec["state"] = "dropped"
		rec["holder"] = null


# Compares a capture with the capture before it. An unchanged capture is never encoded. A changed one becomes the new
# baseline and an image queued for encoding.
func _frame_compare(rec: Dictionary) -> void:
	var bytes: PackedByteArray = rec["bytes"]
	rec["bytes"] = PackedByteArray()
	if bytes == _frame_baseline:
		rec["state"] = "unchanged"
		_perf_count("unchanged")
		return
	var image: Image = rec["image"]
	if image == null:
		image = Image.create_from_data(int(rec["width"]), int(rec["height"]), false, int(rec["image_format"]), bytes)
	if image == null or image.is_empty():
		rec["state"] = "dropped"
		return
	_frame_baseline = bytes
	rec["image"] = image
	rec["state"] = "queued"


# Starts the PNG encode of a queued capture on a worker. The worker writes into the holder; the main thread reads it only
# after the task completes.
func _frame_start_encode(rec: Dictionary) -> void:
	var holder := RefCounted.new()
	rec["holder"] = holder
	rec["task"] = WorkerThreadPool.add_task(Callable(self, &"_encode_frame").bind(rec["image"], int(rec["unix_ms"]), holder))
	rec["image"] = null
	rec["state"] = "encoding"


# Ends the pipeline: encodes in flight are waited for, readbacks still pending are dropped when they arrive, and the
# baseline is cleared so the next capture is sent.
func _frame_reset() -> void:
	for rec in _frame_fifo:
		if rec["state"] == "encoding":
			WorkerThreadPool.wait_for_task_completion(int(rec["task"]))
			_perf_take_encode(rec["holder"])
		# A capture still in the line is never sent. An unchanged one was counted when it was compared.
		if rec["state"] != "unchanged":
			_perf_count("dropped")
		if rec["state"] == "reading":
			rec["state"] = "dropped"
	_frame_fifo.clear()
	_frame_baseline = PackedByteArray()



# An unchanged capture is not encoded or sent. While the screen stays the same, a frame_idle line says so.
func _send_idle_if_due(unix_ms: int) -> void:
	if unix_ms - _frame_idle_at_ms < FRAME_IDLE_INTERVAL_MS:
		return
	_frame_idle_at_ms = unix_ms
	_send({"event": FRAME_IDLE_EVENT, "t": unix_ms})


# Sends one frame event and times the send for the perf line.
func _send_frame(result: Dictionary) -> void:
	var started := Time.get_ticks_usec()
	_send(result)
	if _perf != null:
		_perf.add_send(Time.get_ticks_usec() - started)
		_perf.count_capture("sent")


# Takes the encode time and PNG size a worker left on its holder. Only an encode that produced bytes is counted.
func _perf_take_encode(holder: Variant) -> void:
	if _perf == null or not is_instance_valid(holder):
		return
	var stats: Variant = holder.get_meta(ENCODE_META, null)
	if typeof(stats) != TYPE_DICTIONARY or int(stats["bytes"]) <= 0:
		return
	_perf.add_encode(int(stats["us"]), int(stats["bytes"]))


func _perf_count(name: String) -> void:
	if _perf != null:
		_perf.count_capture(name)


func _perf_add(section: String, started: int) -> void:
	if _perf != null:
		_perf.add_section(section, Time.get_ticks_usec() - started)



# Captures the root viewport synchronously. Used only when the async readback is unavailable; the image is kept for encoding.
func _start_sync_capture(unix_ms: int) -> void:
	var image := _capture_image()
	if image == null:
		return
	var rec := _new_capture(unix_ms)
	rec["bytes"] = image.get_data()
	rec["image"] = image
	rec["width"] = image.get_width()
	rec["height"] = image.get_height()
	rec["image_format"] = image.get_format()
	rec["state"] = "ready"



# The Image format for a RenderingDevice data format, or -1 when the bridge does not read that format.
func _image_format_for(data_format: int) -> int:
	match data_format:
		RenderingDevice.DATA_FORMAT_R8G8B8A8_UNORM, RenderingDevice.DATA_FORMAT_R8G8B8A8_SRGB:
			return Image.FORMAT_RGBA8
	return -1


# Logs once why the synchronous capture is used. Always returns false, so the async start reports the fallback.
func _fall_back_to_sync_capture(reason: String) -> bool:
	if not _warned_sync_capture:
		_warned_sync_capture = true
		push_warning("HarnessBridge: frames use the synchronous viewport capture: %s" % reason)
	return false


# The root viewport as an Image, read synchronously. Used only when the async readback is unavailable.
func _capture_image() -> Image:
	var viewport: Viewport = get_viewport()
	if not is_instance_valid(viewport):
		return null
	var texture: Texture2D = viewport.get_texture()
	if not is_instance_valid(texture):
		return null
	var image: Image = texture.get_image()
	if not is_instance_valid(image) or image.is_empty():
		return null
	return image



# Runs on a worker thread. Leaves the frame event on the holder under FRAME_RESULT_META, or nothing when encoding fails.
func _encode_frame(image: Image, unix_ms: int, holder: RefCounted) -> void:
	var started := Time.get_ticks_usec()
	var png: PackedByteArray = image.save_png_to_buffer()
	holder.set_meta(ENCODE_META, {"us": Time.get_ticks_usec() - started, "bytes": png.size()})
	if png.is_empty():
		return
	holder.set_meta(FRAME_RESULT_META, {
		"event": FRAME_EVENT,
		"t": unix_ms,
		"width": image.get_width(),
		"height": image.get_height(),
		"png": Marshalls.raw_to_base64(png),
	})



func _is_number_in_range(value: Variant, low: float, high: float) -> bool:
	if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
		return false
	var number := float(value)
	return is_finite(number) and number >= low and number <= high


func _read_timeout(params: Dictionary) -> int:
	if not params.has("timeoutMs"):
		return DEFAULT_TIMEOUT_MS
	var raw: Variant = params["timeoutMs"]
	if not _is_positive_number(raw):
		return -1
	return int(raw)


func _is_positive_number(value: Variant) -> bool:
	if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
		return false
	var number := float(value)
	return is_finite(number) and number > 0.0


func _build_ctx() -> Dictionary:
	var scene: Node = get_tree().current_scene if get_tree() != null else null
	var macro: Node = null
	var game_controller: Node = null
	if _observer != null and _observer.is_macro(scene):
		macro = scene
		game_controller = _views.valid_object(macro, "game_controller") as Node
	var deck_idle: bool = macro != null and bool(_observer.deck_idle(macro)) and _deck_still_frames >= DECK_STILL_FRAMES
	return {
		"scene": scene,
		"macro": macro,
		"game_controller": game_controller,
		"views": _views,
		"observer": _observer,
		"game_log": _game_log,
		"deck_idle": deck_idle,
		# Quiet means idle with the game PLAYING and no dialogue showing (clearable or not). Fallback timers count only
		# quiet frames, so a dialogue wait before an animation never counts toward a fallback.
		"deck_quiet": deck_idle and InteractionState.current_state == InteractionState.States.PLAYING and not _dialogue_showing(macro),
	}


func _dialogue_showing(macro: Node) -> bool:
	var manager: Variant = _views.valid_object(macro, "dialogue_manager")
	return manager != null and bool(manager.get("showing_dialogue"))


func _compute_frame() -> Dictionary:
	var ctx := _build_ctx()
	var frame := {
		"ctx": ctx,
		"scene": ctx["scene"],
		"handler": null,
		"phase": PHASE_BUSY,
		"ready": false,
		"decision": null,
		"signature": "",
		"event_node": null,
	}
	if _observer == null:
		return frame
	var handler: Variant = _match_handler(ctx)
	if handler == null:
		frame["phase"] = _observer.fallback_phase(ctx["scene"], ctx["macro"], ctx["game_controller"])
		frame["signature"] = str(frame["phase"])
		return frame
	var phase: String = handler.phase(ctx)
	var decision: Dictionary = handler.decision(ctx)
	decision["phase"] = phase
	# Offers are optional per handler and omitted when empty (architecture.md section 3.1).
	var offers: Array = []
	if handler.has_method("offers"):
		offers = handler.offers(ctx)
	if not offers.is_empty():
		decision["offers"] = offers
	var event_node: Variant = _event_node(handler, ctx)
	var ended := _is_ended(event_node)
	var fingerprint: String = handler.fingerprint(ctx)
	if ended:
		fingerprint += ",ended"
	frame["handler"] = handler
	frame["phase"] = phase
	frame["decision"] = decision
	frame["event_node"] = event_node
	frame["signature"] = _signature(phase, decision, fingerprint, _deck_size(phase, ctx))
	# An empty action list is a mid-transition state (e.g. a lucky charm pickup effect), so it is never settled.
	frame["ready"] = (
		handler.is_ready(ctx)
		and _globals_ready()
		and _event_node_live(event_node)
		and not ended
		and _deck_idle(phase, ctx)
		and not (decision.get("actions", []) as Array).is_empty()
	)
	return frame


func _match_handler(ctx: Dictionary) -> Variant:
	for handler in _handlers:
		if handler.matches(ctx):
			return handler
	return null


func _globals_ready() -> bool:
	return not InteractionState.debouncing and not NavigationController.debouncing


func _signature(phase: String, decision: Dictionary, fingerprint: String, deck_size: int) -> String:
	var parts: Array[String] = [phase]
	for action in decision.get("actions", []):
		parts.append(str(action["id"]))
	for index in (decision.get("options", []) as Array).size():
		parts.append(_option_key(decision["options"][index], index))
	for offer in decision.get("offers", []):
		parts.append("offer=%s:%s" % [str(offer["kind"]), str(offer["id"])])
	parts.append(fingerprint)
	if deck_size >= 0:
		parts.append("deck=%d" % deck_size)
	return "|".join(parts)


func _outside_encounter(phase: String, ctx: Dictionary) -> bool:
	return phase != PHASE_ENCOUNTER and phase != PHASE_ENCOUNTER_CHOICE and ctx["macro"] != null


# The deck size joins the signature outside encounters, where the deck changes between decisions. -1 means not counted.
func _deck_size(phase: String, ctx: Dictionary) -> int:
	if not _outside_encounter(phase, ctx):
		return -1
	return _observer.deck_size(ctx["macro"])


func _deck_idle(phase: String, ctx: Dictionary) -> bool:
	if not _outside_encounter(phase, ctx):
		return true
	return bool(ctx["deck_idle"])


# A handler that hosts an event node reports it, so the bridge can tell when that event is leaving.
func _event_node(handler: Variant, ctx: Dictionary) -> Variant:
	if handler == null or not handler.has_method("event_node"):
		return null
	return handler.event_node(ctx)


func _event_node_live(event_node: Variant) -> bool:
	if event_node == null:
		return true
	return is_instance_valid(event_node) and event_node.is_inside_tree() and not event_node.is_queued_for_deletion()


func _is_ended(event_node: Variant) -> bool:
	return is_instance_valid(event_node) and _ended_events.has(event_node.get_instance_id())


func _prune_ended_events() -> void:
	for instance_id in _ended_events.keys():
		if not is_instance_id_valid(instance_id):
			_ended_events.erase(instance_id)


# Counts the process frames in which the deck display stayed at the same position. Called once per process frame,
# before any handler tick reads ctx["deck_idle"].
func _update_deck_still() -> void:
	var macro: Node = _build_ctx()["macro"]
	var position: Variant = _observer.deck_display_position(macro) if macro != null else null
	if position == _deck_position:
		_deck_still_frames += 1
		return
	_deck_position = position
	_deck_still_frames = 0


func _option_key(option: Variant, index: int) -> String:
	if typeof(option) == TYPE_DICTIONARY:
		var dict: Dictionary = option
		if dict.has("id"):
			return str(dict["id"])
		if dict.has("name"):
			return str(dict["name"])
	return "hidden:%d" % index


func _track_frame() -> void:
	if _observer == null:
		return
	var started := Time.get_ticks_usec()
	_update_deck_still()
	_perf_add("deck_still", started)
	started = Time.get_ticks_usec()
	_run_handler_tick()
	_perf_add("handler_tick", started)
	_prune_ended_events()
	started = Time.get_ticks_usec()
	var frame := _compute_frame()
	_perf_add("compute_frame", started)
	_last_signature = str(frame["signature"])
	_last_handler = frame["handler"]
	_update_phase_log(str(frame["phase"]))
	started = Time.get_ticks_usec()
	var entries: Variant = _game_log.track(frame["ctx"])
	_perf_add("game_log", started)
	for entry in entries:
		_append_log(entry)
	started = Time.get_ticks_usec()
	if _clear_pending_dialogue(frame["ctx"]):
		frame["ready"] = false
	_update_settle(frame)
	_perf_add("dialogue_settle", started)


# Optional handler hook: timed actions run once per process frame, never from observe, wait or act. A non-empty
# return is logged as a note.
func _run_handler_tick() -> void:
	var ctx := _build_ctx()
	var handler: Variant = _match_handler(ctx)
	if handler == null or not handler.has_method("tick"):
		return
	var note := str(handler.tick(ctx))
	if not note.is_empty():
		_append_log({"kind": "note", "text": note})


func _update_phase_log(phase: String) -> void:
	if phase == _last_phase:
		return
	if not _last_phase.is_empty():
		_append_log({"kind": "phase", "from": _last_phase, "to": phase})
	_last_phase = phase


func _clear_pending_dialogue(ctx: Dictionary) -> bool:
	var manager: Variant = _views.valid_object(ctx["macro"], "dialogue_manager")
	if manager == null or not bool(manager.get("showing_dialogue")) or not bool(manager.get("can_clear_dialogue")):
		_dialogue_key = ""
		_dialogue_frames = 0
		return false
	var label := manager.get("dialogue_label") as Label
	var text := ""
	if is_instance_valid(label):
		text = str(_views.plain_text(label.text))
	var key := "%s|%s" % [text, str(bool(manager.get("showing_dialogue")))]
	if key != _dialogue_key:
		_dialogue_key = key
		_dialogue_frames = 0
	_dialogue_frames += 1
	if _dialogue_frames < DIALOGUE_MIN_FRAMES or not _globals_ready():
		return false
	_append_log({"kind": "dialogue", "text": text, "frames": _dialogue_frames})
	manager.clear_dialogue_text()
	_dialogue_key = ""
	_dialogue_frames = 0
	return true


func _update_settle(frame: Dictionary) -> void:
	var signature := str(frame["signature"])
	if bool(frame["ready"]) and signature == _candidate_signature:
		_candidate_count += 1
	else:
		_candidate_signature = signature
		_candidate_count = 1 if bool(frame["ready"]) else 0
	if not bool(frame["ready"]) or _candidate_count < SETTLE_FRAMES:
		_settled = false
		return
	if signature != _settled_signature:
		_seq += 1
		_settled_signature = signature
	_settled_decision = frame["decision"]
	_settled = true


# A frame counts as settled only when it is the frame the settle logic last accepted. The live frame can
# change between process frames, so its phase must never be paired with the decision of an earlier frame.
func _is_settled(frame: Dictionary) -> bool:
	return _settled and str(frame["signature"]) == _settled_signature


# Every performed action discards the settled decision and its signature, so the result only carries a settle reached
# after the action. The empty signature never matches a real frame, so the pre-action decision cannot count as settled.
# A decision the action did not change settles again on its old signature after SETTLE_FRAMES frames.
func _discard_settled() -> void:
	_settled = false
	_settled_signature = ""
	_settled_decision = null
	_candidate_signature = ""
	_candidate_count = 0


func _observation(frame: Dictionary) -> Dictionary:
	var ctx: Dictionary = frame["ctx"]
	var phase := str(frame["phase"])
	var handler: Variant = frame["handler"]
	var macro: Node = ctx["macro"]
	var encounter: Variant = null
	if phase == PHASE_ENCOUNTER or phase == PHASE_ENCOUNTER_CHOICE:
		encounter = _observer.build_encounter_state(macro, ctx["game_controller"])
	var settled := _is_settled(frame)
	return {
		"seq": _seq,
		"settled": settled,
		"phase": phase,
		"decision": _settled_decision if settled else null,
		"run": _observer.build_run_state(ctx["scene"], ctx["game_controller"]),
		"encounter": encounter,
		"dialogue": _observer.dialogue_text(macro) if macro != null else null,
		"realtime": handler.realtime(ctx) if handler != null else null,
		"eventState": _event_state(handler, ctx),
	}


# Slow-changing event state, read only from handlers that implement event_state. Other handlers have no such method.
func _event_state(handler: Variant, ctx: Dictionary) -> Variant:
	if handler == null or not handler.has_method("event_state"):
		return null
	return handler.event_state(ctx)


func _offers_action(action_id: String) -> bool:
	if not _settled or typeof(_settled_decision) != TYPE_DICTIONARY:
		return false
	for action in _settled_decision["actions"]:
		if str(action["id"]) == action_id:
			return true
	return false


func _append_log(entry: Dictionary) -> void:
	_log.append(entry)
	if _log.size() > LOG_CAP:
		_log.pop_front()


func _take_log() -> Dictionary:
	var taken: Dictionary = _game_log.finish_act(_log)
	_log.clear()
	return taken


func _timeout_error(id: int, timeout_ms: int) -> Dictionary:
	var frame := _compute_frame()
	var observation := _observation(frame)
	observation["debug"] = _debug_frame(frame)
	return _error(id, "timeout", "no settled decision within %d ms" % timeout_ms, observation)


# The debug dump of a frame: the scene and controller tree from the observer, plus the handler that
# matched, whether it is ready and how many actions it offers.
func _debug_frame(frame: Dictionary) -> Dictionary:
	var ctx: Dictionary = frame["ctx"]
	var dump: Dictionary = _observer.debug_dump(frame["scene"])
	var handler: Variant = frame["handler"]
	if handler == null:
		dump["matchedHandler"] = null
	else:
		var decision: Dictionary = frame["decision"]
		dump["matchedHandler"] = {
			"file": str(handler.get_script().resource_path).get_file(),
			"phase": str(frame["phase"]),
			"isReady": handler.is_ready(ctx),
			"actionCount": (decision.get("actions", []) as Array).size(),
		}
	return dump


func _send(response: Dictionary) -> void:
	if _client == null:
		return
	var line := JSON.stringify(_to_safe_json(response))
	_client.put_data((line + "\n").to_utf8_buffer())


func _ok(id: int, result: Variant) -> Dictionary:
	return {"id": id, "ok": true, "result": result}


func _error(id: int, code: String, message: String, details: Variant = null) -> Dictionary:
	return {
		"id": id,
		"ok": false,
		"error": {"code": code, "message": message, "details": details},
	}


func _to_safe_json(value: Variant) -> Variant:
	match typeof(value):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
			return value
		TYPE_FLOAT:
			return value if is_finite(value) else null
		TYPE_DICTIONARY:
			var out := {}
			for key in value:
				out[str(key)] = _to_safe_json(value[key])
			return out
		TYPE_ARRAY:
			var items := []
			for item in value:
				items.append(_to_safe_json(item))
			return items
		TYPE_OBJECT:
			return null
		_:
			return str(value)


# The context of a perf window: the phase and handler of the last frame, the run's deck size and each side's pile sizes
# (0 outside an encounter). Only reads, from the same nodes the frames read, and every node is checked first.
func _perf_context() -> Dictionary:
	var ctx := _build_ctx()
	var macro: Node = ctx["macro"]
	var controller: Node = ctx["game_controller"]
	return {
		"phase": _last_phase,
		"handler": _handler_name(_last_handler),
		"deck": _perf_size(macro, "player_deck"),
		"player": _perf_piles(_views.valid_object(controller, "player")),
		"opponent": _perf_piles(_views.valid_object(controller, "opponent")),
	}


# The handler's file name without its extension, as the class it is.
func _handler_name(handler: Variant) -> String:
	if not is_instance_valid(handler):
		return ""
	var handler_script: Script = handler.get_script()
	if handler_script == null:
		return ""
	return str(handler_script.resource_path).get_file().get_basename()


func _perf_piles(side: Object) -> Dictionary:
	return {
		"hand": _perf_size(side, "sleeve_pile"),
		"draw": _perf_size(side, "draw_pile"),
		"play": _perf_size(side, "play_pile"),
		"discard": _perf_size(side, "discard_pile"),
	}


# The number of items in an array property of a node, or 0 when the node is gone or the property is not an array.
func _perf_size(node: Object, prop: String) -> int:
	if not is_instance_valid(node):
		return 0
	var value: Variant = node.get(prop)
	if typeof(value) != TYPE_ARRAY:
		return 0
	return (value as Array).size()
