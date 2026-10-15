export interface OverrideCfgOptions {
  profile: string;
  bridgeScriptPath: string;
}

export function renderOverrideCfg(options: OverrideCfgOptions): string {
  const bridgePath = options.bridgeScriptPath.replace(/\\/g, "/");
  return [
    "config_version=5",
    "",
    "[application]",
    "",
    "config/use_custom_user_dir=true",
    `config/custom_user_dir_name="DnDG_harness_${options.profile}"`,
    "",
    "[autoload]",
    "",
    `HarnessBridge="*${bridgePath}"`,
    "",
  ].join("\n");
}
