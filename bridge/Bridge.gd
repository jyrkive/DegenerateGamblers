extends Node

const PROTOCOL_VERSION := 1
const BRIDGE_VERSION := "0.1.0"
const HOST := "127.0.0.1"
const PORT_ARG_PREFIX := "--harness-port="
const OBSERVER_FILE := "Observer.gd"
const NEWLINE_BYTE := 10

var _server: TCPServer
var _client: StreamPeerTCP
var _inbox := PackedByteArray()
var _observer: Variant


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	var port := _read_port()
	if port <= 0:
		push_error("HarnessBridge: no valid %s argument after '--', bridge inactive" % PORT_ARG_PREFIX)
		set_process(false)
		return
	_server = TCPServer.new()
	var listen_error := _server.listen(port, HOST)
	if listen_error != OK:
		push_error("HarnessBridge: cannot listen on %s:%d (error %d), bridge inactive" % [HOST, port, listen_error])
		set_process(false)
		return
	_observer = _load_observer()


func _exit_tree() -> void:
	if _client != null:
		_client.disconnect_from_host()
	if _server != null:
		_server.stop()


func _process(_delta: float) -> void:
	if _server == null:
		return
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


func _load_observer() -> Variant:
	var self_script: Script = get_script()
	var observer_path: String = self_script.resource_path.get_base_dir().path_join(OBSERVER_FILE)
	var observer_script := load(observer_path) as GDScript
	if observer_script == null:
		push_error("HarnessBridge: cannot load " + observer_path)
		return null
	return observer_script.new()


func _accept_client() -> void:
	if _client != null:
		_client.disconnect_from_host()
	_client = _server.take_connection()
	_inbox.clear()


func _drain_lines() -> void:
	var newline := _inbox.find(NEWLINE_BYTE)
	while newline != -1:
		var line := _inbox.slice(0, newline).get_string_from_utf8()
		_inbox = _inbox.slice(newline + 1)
		_handle_line(line)
		newline = _inbox.find(NEWLINE_BYTE)


func _handle_line(line: String) -> void:
	var text := line.strip_edges()
	if text.is_empty():
		return
	var parsed: Variant = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		_send(_error(-1, "bad_params", "request must be a JSON object"))
		return
	var request: Dictionary = parsed
	var id := _read_id(request)
	var method := str(request.get("method", ""))
	_send(_dispatch(id, method, _read_params(request)))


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


func _dispatch(id: int, method: String, params: Dictionary) -> Dictionary:
	match method:
		"hello":
			return _ok(id, _hello())
		"observe":
			return _observe(id, params)
		"configure":
			return _configure(id, params)
		_:
			return _error(id, "unknown_method", "unknown method: " + method)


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
	var scene := get_tree().current_scene
	var observation := {
		"seq": 0,
		"settled": false,
		"phase": _observer.detect_phase(scene),
		"decision": null,
		"run": _observer.build_run_state(scene),
		"encounter": null,
	}
	if bool(params.get("debug", false)):
		observation["debug"] = _observer.debug_dump(scene)
	return _ok(id, observation)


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


func _is_positive_number(value: Variant) -> bool:
	if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
		return false
	var number := float(value)
	return is_finite(number) and number > 0.0


func _ok(id: int, result: Variant) -> Dictionary:
	return {"id": id, "ok": true, "result": result}


func _error(id: int, code: String, message: String, details: Variant = null) -> Dictionary:
	return {
		"id": id,
		"ok": false,
		"error": {"code": code, "message": message, "details": details},
	}


func _send(response: Dictionary) -> void:
	if _client == null:
		return
	var line := JSON.stringify(_to_safe_json(response))
	_client.put_data((line + "\n").to_utf8_buffer())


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
