import { describe, expect, it } from "vitest";
import { renderOverrideCfg } from "./override-cfg.js";

describe("renderOverrideCfg", () => {
  it("renders the override.cfg format from the architecture spec", () => {
    const text = renderOverrideCfg({
      profile: "default",
      bridgeScriptPath: "E:\\DegenerateGamblers\\Harness\\bridge\\Bridge.gd",
    });
    expect(text).toBe(
      [
        "config_version=5",
        "",
        "[application]",
        "",
        "config/use_custom_user_dir=true",
        'config/custom_user_dir_name="DnDG_harness_default"',
        "",
        "[autoload]",
        "",
        'HarnessBridge="*E:/DegenerateGamblers/Harness/bridge/Bridge.gd"',
        "",
      ].join("\n"),
    );
  });

  it("uses the profile in the user dir name", () => {
    const text = renderOverrideCfg({ profile: "scratch-2", bridgeScriptPath: "E:/x/Bridge.gd" });
    expect(text).toContain('config/custom_user_dir_name="DnDG_harness_scratch-2"');
    expect(text).toContain('HarnessBridge="*E:/x/Bridge.gd"');
  });
});
