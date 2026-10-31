extends RefCounted

# Frame-time instrumentation (docs/architecture.md section 5.5, item N). The bridge times its own work with
# Time.get_ticks_usec() and prints one HARNESS_PERF line per window with what the window measured. It changes nothing
# the bridge does.
#
# A section is timed once per process frame. Its avg_us is the window's total for it divided by the process frames in
# the window, so a frame in which the section did not run counts 0. max_us is the most it took in one frame. Request
# times are wall time from dispatch to response, so wait and act include the frames they wait for.

const PRINT_PREFIX := "HARNESS_PERF "
const WINDOW_MS := 2000
const USEC_PER_MS := 1000.0
const USEC_PER_SECOND := 1000000.0
const SECTIONS := [
	"deck_still",
	"handler_tick",
	"compute_frame",
	"game_log",
	"gl_run",
	"gl_deck",
	"gl_attributions",
	"gl_encounter",
	"gl_values",
	"gl_causes",
	"gl_bubbles",
	"dialogue_settle",
	"drain_lines",
	"push_frame",
]
const REQUESTS := [
	"hello",
	"observe",
	"configure",
	"frames",
	"wait",
	"act",
	"dev_goto_room",
	"dev_set_chips",
	"dev_list_rooms",
	"dev_charm_texts",
	"dev_add_card",
	"dev_add_charm",
	"dev_script_error",
]
const UNKNOWN_REQUEST := "unknown"
const COUNTERS := ["readbacks", "unchanged", "sent", "dropped"]

var _window_start_ms := 0
# Per process frame: the bridge's whole _process, and the real frame time.
var _bridge_us: Dictionary = {}
var _delta_us: Dictionary = {}
# Per section: "sum" and "max" over the window, and "frame" for the process frame in progress.
var _sections: Dictionary = {}
# Per request method: the wall time of each call.
var _requests: Dictionary = {}
var _counters: Dictionary = {}
# Per encoded frame: the encode time on the worker, and the PNG size. Per sent frame: the time to send it.
var _encode_us: Dictionary = {}
var _png_bytes: Dictionary = {}
var _send_us: Dictionary = {}


func _init() -> void:
	_window_start_ms = Time.get_ticks_msec()
	for name in SECTIONS:
		_sections[name] = {"sum": 0, "max": 0, "frame": 0}
	for name in COUNTERS:
		_counters[name] = 0
	_reset_window()


# Adds time to a section within the process frame in progress. A name that is not a section is ignored.
func add_section(name: String, usec: int) -> void:
	var section: Dictionary = _sections.get(name, {})
	if section.is_empty():
		return
	section["frame"] = int(section["frame"]) + usec


func add_request(method: String, usec: int) -> void:
	var name: String = method if REQUESTS.has(method) else UNKNOWN_REQUEST
	if not _requests.has(name):
		_requests[name] = _new_stat()
	_add_stat(_requests[name], usec)


func count_capture(name: String) -> void:
	if _counters.has(name):
		_counters[name] = int(_counters[name]) + 1


func add_encode(usec: int, png_bytes: int) -> void:
	_add_stat(_encode_us, usec)
	_add_stat(_png_bytes, png_bytes)


func add_send(usec: int) -> void:
	_add_stat(_send_us, usec)


# Ends a process frame: its time, its real frame time, and each section's time in it.
func end_frame(usec: int, delta: float) -> void:
	_add_stat(_bridge_us, usec)
	_add_stat(_delta_us, int(delta * USEC_PER_SECOND))
	for name in SECTIONS:
		var section: Dictionary = _sections[name]
		var frame_us := int(section["frame"])
		section["sum"] = int(section["sum"]) + frame_us
		section["max"] = maxi(int(section["max"]), frame_us)
		section["frame"] = 0


func window_due(now_ms: int) -> bool:
	return now_ms - _window_start_ms >= WINDOW_MS


# Prints the window's line, with the context the bridge reads for it, and starts the next window.
func emit_window(context: Dictionary) -> void:
	var line := _window_line(context)
	print(PRINT_PREFIX + JSON.stringify(line))
	_reset_window()
	_window_start_ms = Time.get_ticks_msec()


func _window_line(context: Dictionary) -> Dictionary:
	var frames := int(_bridge_us["n"])
	var sections := {}
	for name in SECTIONS:
		var section: Dictionary = _sections[name]
		sections[name] = {"avg_us": _per_frame_us(int(section["sum"]), frames), "max_us": int(section["max"])}
	var requests := {}
	for method in _requests:
		var stat: Dictionary = _requests[method]
		requests[method] = {
			"n": int(stat["n"]),
			"avg_ms": _as_ms(_avg(stat)),
			"max_ms": _as_ms(_max(stat)),
		}
	var counters := {}
	for name in COUNTERS:
		counters[name] = int(_counters[name])
	var capture := counters
	capture["encode_avg_ms"] = _as_ms(_avg(_encode_us))
	capture["encode_max_ms"] = _as_ms(_max(_encode_us))
	capture["png_avg_bytes"] = _avg_int(_png_bytes)
	capture["send_avg_us"] = _avg_int(_send_us)
	var monitors := {
		"fps_engine": Performance.get_monitor(Performance.TIME_FPS),
		"process_ms": snappedf(Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0, 0.001),
		"physics_ms": snappedf(Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS) * 1000.0, 0.001),
		"nodes": int(Performance.get_monitor(Performance.OBJECT_NODE_COUNT)),
		"objects": int(Performance.get_monitor(Performance.OBJECT_COUNT)),
		"draw_calls": int(Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME)),
		"render_objects": int(Performance.get_monitor(Performance.RENDER_TOTAL_OBJECTS_IN_FRAME)),
		"video_mem": int(Performance.get_monitor(Performance.RENDER_VIDEO_MEM_USED)),
	}
	var line := {
		"t": int(Time.get_unix_time_from_system() * 1000.0),
		"frames": frames,
		"delta_avg_ms": _as_ms(_avg(_delta_us)),
		"delta_max_ms": _as_ms(_max(_delta_us)),
		"bridge_ms": {"avg": _as_ms(_avg(_bridge_us)), "max": _as_ms(_max(_bridge_us))},
		"sections": sections,
		"requests": requests,
		"capture": capture,
		"ctx": context,
	}
	for key in monitors:
		line[key] = monitors[key]
	return line


func _reset_window() -> void:
	_bridge_us = _new_stat()
	_delta_us = _new_stat()
	_requests = {}
	_encode_us = _new_stat()
	_png_bytes = _new_stat()
	_send_us = _new_stat()
	for name in COUNTERS:
		_counters[name] = 0
	for name in SECTIONS:
		var section: Dictionary = _sections[name]
		section["sum"] = 0
		section["max"] = 0


func _new_stat() -> Dictionary:
	return {"n": 0, "sum": 0, "max": 0}


func _add_stat(stat: Dictionary, value: int) -> void:
	stat["n"] = int(stat["n"]) + 1
	stat["sum"] = int(stat["sum"]) + value
	stat["max"] = maxi(int(stat["max"]), value)


# The mean of a statistic in its own unit, or null when it has no samples.
func _avg(stat: Dictionary) -> Variant:
	var count := int(stat["n"])
	if count == 0:
		return null
	return float(stat["sum"]) / count


func _max(stat: Dictionary) -> Variant:
	if int(stat["n"]) == 0:
		return null
	return int(stat["max"])


func _avg_int(stat: Dictionary) -> Variant:
	var mean: Variant = _avg(stat)
	return null if mean == null else int(round(float(mean)))


func _as_ms(usec: Variant) -> Variant:
	return null if usec == null else snappedf(float(usec) / USEC_PER_MS, 0.001)


func _per_frame_us(total_us: int, frames: int) -> int:
	if frames == 0:
		return 0
	return int(round(float(total_us) / frames))
