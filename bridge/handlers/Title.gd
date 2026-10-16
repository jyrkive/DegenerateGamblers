extends RefCounted

const SCENE_NAME := "TitleScreen"


func matches(ctx: Dictionary) -> bool:
	var scene: Variant = ctx["scene"]
	return is_instance_valid(scene) and ctx["observer"].is_scene(scene, SCENE_NAME)


func phase(_ctx: Dictionary) -> String:
	return "title"


func is_ready(_ctx: Dictionary) -> bool:
	return InteractionState.current_state == InteractionState.States.PLAYING


# With a saved run, only continue is offered. New game would silently abandon that run and record a loss
# (TitleScreen._on_NewGameButton_pressed has no confirmation), so the bridge never offers it then.
func decision(ctx: Dictionary) -> Dictionary:
	var actions: Array[Dictionary] = []
	if bool(ctx["scene"].get("show_continue")):
		actions.append({"id": "continue", "label": "Continue the saved run"})
	else:
		actions.append({"id": "new_game", "label": "Start a new run"})
	return {"prompt": "Title screen.", "actions": actions}


func perform(ctx: Dictionary, action_id: String) -> bool:
	var scene: Variant = ctx["scene"]
	match action_id:
		"new_game":
			scene._on_NewGameButton_pressed()
			return true
		"continue":
			scene._on_ContinueButton_pressed()
			return true
		_:
			return false


func fingerprint(_ctx: Dictionary) -> String:
	return ""


func realtime(_ctx: Dictionary) -> Variant:
	return null


func error_text(_ctx: Dictionary) -> String:
	return ""
