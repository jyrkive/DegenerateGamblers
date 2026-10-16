extends Node

const PROTOCOL_VERSION := 1
const BRIDGE_VERSION := "0.3.0"
const HOST := "127.0.0.1"
const PORT_ARG_PREFIX := "--harness-port="
const DEV_ARG := "--harness-dev"
const OBSERVER_FILE := "Observer.gd"
const VIEWS_FILE := "Views.gd"
const GAME_LOG_FILE := "GameLog.gd"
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
const DEFAULT_TIMEOUT_MS := 60000
const LOG_CAP := 200
const STAND_ACTION := "stand"
const PHASE_BUSY := "busy"
const PHASE_UNKNOWN := "unknown"
const PHASE_ENCOUNTER := "encounter"
const PHASE_ENCOUNTER_CHOICE := "encounter_choice"
const FRAME_EVENT := "frame"
const FRAMES_MAX_FPS := 30.0

var _server: TCPServer
var _client: StreamPeerTCP
var _inbox := PackedByteArray()
var _observer: Variant
var _views: Variant
var _game_log: Variant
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
var _frame_task := -1
var _frame_result: Dictionary = {}
var _frame_readback_pending := false
var _warned_sync_capture := false
var _ended_events := {}
var _deck_position: Variant = null
var _deck_still_frames := 0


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
	if _frame_task != -1:
		WorkerThreadPool.wait_for_task_completion(_frame_task)
	if _client != null:
		_client.disconnect_from_host()
	if _server != null:
		_server.stop()


func _process(_delta: float) -> void:
	if _server == null:
		return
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
	_drain_lines()
	_push_frame_if_due()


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
	if observer_script == null or views_script == null or game_log_script == null:
		push_error("HarnessBridge: cannot load observer, views or game log scripts from " + base_dir)
		return
	_views = views_script.new()
	_observer = observer_script.new()
	_observer.setup(_views)
	_game_log = game_log_script.new()
	_game_log.setup(_views, _observer)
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
	_frames_fps = 0.0


func _drop_client() -> void:
	_client = null
	_inbox.clear()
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
		var response: Dictionary = await _handle_request(request)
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
		"dev_goto_room", "dev_set_chips", "dev_list_rooms", "dev_charm_texts", "dev_add_card":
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
	var start_signature := _settled_signature
	var start_seq := _seq
	if not await _await_change(start_signature):
		var after := _compute_frame()
		var error_text: String = after["handler"].error_text(after["ctx"]) if after["handler"] != null else ""
		return _error(id, "action_rejected", "action had no effect: " + str(action_id), {"errorText": error_text})
	return await _settle_after_action(id, start_seq, timeout_ms)


# Waits up to GRACE_FRAMES for the observation signature to differ from start_signature.
func _await_change(start_signature: String) -> bool:
	for _frame_index in GRACE_FRAMES:
		await get_tree().process_frame
		if _last_signature != start_signature:
			return true
	return false


# Waits for a new settled decision after start_seq, as `act` does.
func _settle_after_action(id: int, start_seq: int, timeout_ms: int) -> Dictionary:
	var deadline := Time.get_ticks_msec() + timeout_ms
	while Time.get_ticks_msec() < deadline:
		var current := _compute_frame()
		if _seq > start_seq and _is_settled(current):
			return _ok(id, {
				"observation": _observation(current),
				"log": _take_log(),
			})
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
	var start_signature := _settled_signature
	var start_seq := _seq
	choice_ui.clear_room_choice_nodes()
	choice_ui.next_room_chosen.emit(str(room_id), true)
	if not await _await_change(start_signature):
		return _error(id, "action_rejected", "room pick had no effect: " + str(room_id))
	return await _settle_after_action(id, start_seq, timeout_ms)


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
	return await _wait(id, params)


# Adds a card to the run deck through the game's own logical add, as the event card printer does. The card is built
# from the CARD scene and only needs its id; it is freed at once because the deck keeps ids, not nodes.
func _dev_add_card(id: int, params: Dictionary) -> Dictionary:
	var card_id: Variant = params.get("id", null)
	if typeof(card_id) != TYPE_STRING or str(card_id).is_empty():
		return _error(id, "bad_params", "id must be a non-empty string")
	if not CardList.CARD_DICTIONARY.has(card_id):
		return _error(id, "bad_params", "unknown card: " + str(card_id))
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
	macro.logically_add_card_to_deck(card)
	card.queue_free()
	return await _wait(id, params)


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
	_frames_fps = float(raw_fps)
	_frames_due_ms = 0
	return _ok(id, {})


# Sends the frame of a finished encode, then starts the next capture when its interval is due. The capture is a GPU
# readback of the root viewport that completes on the main thread; its PNG is encoded on a worker. At most one readback
# and one encode are in flight. Time.get_ticks_msec ignores time_scale.
func _push_frame_if_due() -> void:
	if _frame_task != -1:
		if WorkerThreadPool.is_task_completed(_frame_task):
			WorkerThreadPool.wait_for_task_completion(_frame_task)
			_frame_task = -1
			var finished := _frame_result
			_frame_result = {}
			if _client != null and _frames_fps > 0.0 and not finished.is_empty():
				_send(finished)
		return
	if _frame_readback_pending or _client == null or _frames_fps <= 0.0:
		return
	var now := Time.get_ticks_msec()
	if now < _frames_due_ms:
		return
	_frames_due_ms = now + int(1000.0 / _frames_fps)
	var unix_ms := int(Time.get_unix_time_from_system() * 1000.0)
	if not _start_async_capture(unix_ms):
		_start_sync_capture(unix_ms)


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
	_frame_readback_pending = true
	rd.texture_get_data_async(tex_rid, 0, Callable(self, &"_on_frame_bytes").bind(unix_ms, width, height, image_format))
	return true


# Runs on the main thread when the readback completes. Builds the image and hands it to a worker for the PNG encode.
func _on_frame_bytes(bytes: PackedByteArray, unix_ms: int, width: int, height: int, image_format: int) -> void:
	_frame_readback_pending = false
	if bytes.is_empty() or _client == null or _frames_fps <= 0.0 or _frame_task != -1:
		return
	var image: Image = Image.create_from_data(width, height, false, image_format, bytes)
	if image == null or image.is_empty():
		return
	_frame_task = WorkerThreadPool.add_task(Callable(self, &"_encode_frame").bind(image, unix_ms))


func _start_sync_capture(unix_ms: int) -> void:
	var image := _capture_image()
	if image == null:
		return
	_frame_task = WorkerThreadPool.add_task(Callable(self, &"_encode_frame").bind(image, unix_ms))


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


# Runs on a worker thread. Leaves the frame event in _frame_result, or {} when encoding fails.
func _encode_frame(image: Image, unix_ms: int) -> void:
	var png: PackedByteArray = image.save_png_to_buffer()
	if png.is_empty():
		_frame_result = {}
		return
	_frame_result = {
		"event": FRAME_EVENT,
		"t": unix_ms,
		"width": image.get_width(),
		"height": image.get_height(),
		"png": Marshalls.raw_to_base64(png),
	}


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
	_update_deck_still()
	_run_handler_tick()
	_prune_ended_events()
	var frame := _compute_frame()
	_last_signature = str(frame["signature"])
	_update_phase_log(str(frame["phase"]))
	for entry in _game_log.track(frame["ctx"]):
		_append_log(entry)
	if _clear_pending_dialogue(frame["ctx"]):
		frame["ready"] = false
	_update_settle(frame)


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


func _take_log() -> Array[Dictionary]:
	var entries: Array[Dictionary] = _game_log.finish_act(_log)
	_log.clear()
	return entries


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
