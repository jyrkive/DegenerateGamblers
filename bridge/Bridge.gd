extends Node

const PROTOCOL_VERSION := 1
const BRIDGE_VERSION := "0.2.0"
const HOST := "127.0.0.1"
const PORT_ARG_PREFIX := "--harness-port="
const OBSERVER_FILE := "Observer.gd"
const VIEWS_FILE := "Views.gd"
const HANDLERS_DIR := "handlers"
const HANDLER_FILES := [
	"Title.gd",
	"DeckSelection.gd",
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
	"events/SimpleChoiceEvent.gd",
]
const NEWLINE_BYTE := 10
const SETTLE_FRAMES := 3
const GRACE_FRAMES := 30
const DEFAULT_TIMEOUT_MS := 60000
const LOG_CAP := 200
const PHASE_BUSY := "busy"
const PHASE_UNKNOWN := "unknown"
const PHASE_ENCOUNTER := "encounter"
const PHASE_ENCOUNTER_CHOICE := "encounter_choice"

var _server: TCPServer
var _client: StreamPeerTCP
var _inbox := PackedByteArray()
var _observer: Variant
var _views: Variant
var _handlers: Array = []
var _queue: Array[Dictionary] = []
var _log: Array[Dictionary] = []
var _last_phase := ""
var _last_signature := ""
var _candidate_signature := ""
var _candidate_count := 0
var _settled := false
var _settled_signature := ""
var _settled_decision: Variant = null
var _seq := 0


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	TranslationServer.set_locale("en")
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
		_client = null
		_inbox.clear()
		return
	var available := _client.get_available_bytes()
	if available > 0:
		var read := _client.get_partial_data(available)
		if read[0] == OK:
			_inbox.append_array(read[1])
	_drain_lines()


func _read_port() -> int:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with(PORT_ARG_PREFIX):
			return arg.trim_prefix(PORT_ARG_PREFIX).to_int()
	return -1


func _load_support_scripts() -> void:
	var base_dir := _base_dir()
	var observer_script := load(base_dir.path_join(OBSERVER_FILE)) as GDScript
	var views_script := load(base_dir.path_join(VIEWS_FILE)) as GDScript
	if observer_script == null or views_script == null:
		push_error("HarnessBridge: cannot load observer or views scripts from " + base_dir)
		return
	_views = views_script.new()
	_observer = observer_script.new()
	_observer.setup(_views)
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
		"wait":
			return await _wait(id, params)
		"act":
			return await _act(id, params)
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
	if handler == null or not handler.perform(before["ctx"], str(action_id)):
		return _error(id, "internal", "handler did not perform action: " + str(action_id))
	var start_signature := _settled_signature
	var start_seq := _seq
	var changed := false
	for _frame_index in GRACE_FRAMES:
		await get_tree().process_frame
		if _last_signature != start_signature:
			changed = true
			break
	if not changed:
		var after := _compute_frame()
		var error_text: String = after["handler"].error_text(after["ctx"]) if after["handler"] != null else ""
		return _error(id, "action_rejected", "action had no effect: " + str(action_id), {"errorText": error_text})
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
	return {
		"scene": scene,
		"macro": macro,
		"game_controller": game_controller,
		"views": _views,
		"observer": _observer,
	}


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
	frame["handler"] = handler
	frame["phase"] = phase
	frame["decision"] = decision
	frame["signature"] = _signature(phase, decision, handler.fingerprint(ctx))
	# An empty action list is a mid-transition state (e.g. a lucky charm pickup effect), so it is never settled.
	frame["ready"] = handler.is_ready(ctx) and _globals_ready() and not (decision.get("actions", []) as Array).is_empty()
	return frame


func _match_handler(ctx: Dictionary) -> Variant:
	for handler in _handlers:
		if handler.matches(ctx):
			return handler
	return null


func _globals_ready() -> bool:
	return not InteractionState.debouncing and not NavigationController.debouncing


func _signature(phase: String, decision: Dictionary, fingerprint: String) -> String:
	var parts: Array[String] = [phase]
	for action in decision.get("actions", []):
		parts.append(str(action["id"]))
	for index in (decision.get("options", []) as Array).size():
		parts.append(_option_key(decision["options"][index], index))
	parts.append(fingerprint)
	return "|".join(parts)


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
	var frame := _compute_frame()
	_last_signature = str(frame["signature"])
	_update_phase_log(str(frame["phase"]))
	if _clear_pending_dialogue(frame["ctx"]):
		frame["ready"] = false
	_update_settle(frame)


func _update_phase_log(phase: String) -> void:
	if phase == _last_phase:
		return
	if not _last_phase.is_empty():
		_append_log({"kind": "phase", "from": _last_phase, "to": phase})
	_last_phase = phase


func _clear_pending_dialogue(ctx: Dictionary) -> bool:
	var manager: Variant = _views.valid_object(ctx["macro"], "dialogue_manager")
	if manager == null or not bool(manager.get("showing_dialogue")) or not bool(manager.get("can_clear_dialogue")):
		return false
	var label := manager.get("dialogue_label") as Label
	var text := ""
	if is_instance_valid(label):
		text = str(_views.plain_text(label.text))
	_append_log({"kind": "dialogue", "text": text})
	manager.clear_dialogue_text()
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
		"run": _observer.build_run_state(ctx["scene"]),
		"encounter": encounter,
		"dialogue": _observer.dialogue_text(macro) if macro != null else null,
		"realtime": handler.realtime(ctx) if handler != null else null,
	}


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
	var entries: Array[Dictionary] = []
	entries.assign(_log)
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
