import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeRequest } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectNativeCli } from "./native-cli.ts";
import { SimulatorScreens, simulators } from "./native-devices.ts";
import { installNative, installPlans } from "./native-installer.ts";
import { NativeOperations } from "./native-operations.ts";
import { nativeBinary } from "./native-tools.ts";

const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "native-devices-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("native device contracts", () => {
  it("finishes fast input with a single request", async () => {
    const ops = new NativeOperations(async () => "ok");
    const request = {
      instance: ops.instance,
      commandId: `c-${randomUUID()}`,
      action: { kind: "key", key: "home", id: "abc" },
    } as const;
    expect((await ops.submit(request)).state).toBe("ok");
  });
  it("uses only available iOS devices with exact UDIDs", () => {
    const sim = { name: "iPhone", state: "Shutdown", udid: randomUUID() };
    const result = simulators(
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
            sim,
            { ...sim, isAvailable: false },
            { ...sim, udid: "booted" },
          ],
          "com.apple.CoreSimulator.SimRuntime.tvOS-26-5": [sim],
        },
      }),
    );
    expect(result).toEqual([
      { id: `sim:${sim.udid}`, name: "iPhone", state: "stopped", kind: "simulator", detail: "iOS 26.5" },
    ]);
  });
  it("limits screenshot reuse to recent booted simulators in the same Host device set and Xcode", () => {
    const env = { SIMULATOR_DEVICE_SET_PATH: "/set", DEVELOPER_DIR: "/developer" };
    const screens = new SimulatorScreens();
    const device = {
      id: `sim:${randomUUID()}`,
      kind: "simulator",
      state: "ready",
      name: "Phone",
      detail: "iOS",
    } as const;
    vi.useFakeTimers();
    try {
      screens.remember(env, [
        device,
        { ...device, id: "two", state: "stopped" },
        { ...device, id: "three", kind: "android" },
      ]);
      expect(screens.find(env, device.id)).toBe(device);
      expect(screens.find(env, "two")).toBeUndefined();
      expect(screens.find(env, "three")).toBeUndefined();
      expect(screens.find({ ...env, SIMULATOR_DEVICE_SET_PATH: "/another" }, device.id)).toBeUndefined();
      expect(screens.find({ ...env, DEVELOPER_DIR: "/other" }, device.id)).toBeUndefined();
      vi.advanceTimersByTime(30001);
      expect(screens.find(env, device.id)).toBeUndefined();
      screens.remember(env, [device]);
      screens.remember(env, []);
      expect(screens.find(env, device.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects unknown package ids, command flags, invalid gestures and injected shell strings", () => {
    const key = { instance: randomUUID(), commandId: `c-${randomUUID()}` };
    for (const action of [
      { kind: "install", id: "foo" },
      { kind: "install", id: "rg" },
      { kind: "install", id: "batch", packages: ["jq"] },
      { kind: "install", id: "batch", packages: [] },
      { kind: "install", id: "batch", packages: ["gh", "gh"] },
      { kind: "install", id: "batch", packages: ["gh", "androidKit"] },
      { kind: "install", id: "batch", packages: ["delta", "--force"] },
      { kind: "install", id: "batch", packages: ["gh"], command: "brew" },
      { kind: "install", id: "gh", args: ["--force"] },
      { kind: "tap", x: -1, y: 0, id: "a" },
      { kind: "key", id: "a", key: "back;whoami" },
      { kind: "swipe", id: "a", x: 0, y: 0, endX: 2, endY: 3, duration: 9999 },
    ]) {
      expect(NativeRequest.safeParse({ ...key, action }).success).toBe(false);
    }
  });
  it("shares an in-flight receipt and rejects conflicts and stale Host instances", async () => {
    const execute = vi.fn(async () => "ok" as const);
    const ops = new NativeOperations(execute);
    const req = {
      instance: ops.instance,
      commandId: `c-${randomUUID()}`,
      action: { kind: "install", id: "androidKit" },
    } as const;
    expect(ops.perform(req).state).toBe("running");
    expect(ops.installation()?.installing).toBe("androidKit");
    expect(ops.perform(req).state).toBe("running");
    expect(ops.perform({ ...req, action: { kind: "install", id: "gh" } }).state).toBe("conflict");
    expect(ops.perform({ ...req, commandId: "other" }).state).toBe("busy");
    expect(ops.perform({ ...req, instance: randomUUID() }).state).toBe("unknown");
    await Promise.resolve();
    expect(ops.result(req).state).toBe("ok");
    expect(ops.perform(req).state).toBe("ok");
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it.runIf(process.platform !== "win32")(
    "checks the kit one component at a time without bringing up QEMU or accepting licenses",
    async () => {
      const root = temporary();
      const env = { HOME: root, PATH: root, ANDROID_HOME: join(root, "sdk") };
      writeFileSync(
        join(root, "android"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$*" in
*"sdk install --no-downgrade platform-tools") /bin/cp "$HOME/check" "$HOME/adb";;
*"sdk install --no-downgrade emulator") /bin/cp "$HOME/check" "$HOME/emulator";;
*) exit 2;;
esac`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(root, "check"),
        `#!/bin/sh
echo "$@" >> "$HOME/calls"
[ "$*" = version ] || [ "$*" = "-list-avds" ]`,
        { mode: 0o755 },
      );
      const progress: string[] = [];
      expect(
        await installNative("androidKit", env, root, (id, state) => {
          if (!state) progress.push(id);
        }),
      ).toBe("ok");
      expect(progress).toEqual(["adb", "emulator"]);
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual([
        `--no-metrics --sdk=${env.ANDROID_HOME} sdk install --no-downgrade platform-tools`,
        "version",
        `--no-metrics --sdk=${env.ANDROID_HOME} sdk install --no-downgrade emulator`,
        "-list-avds",
      ]);
    },
  );
  it.runIf(process.platform !== "win32")(
    "runs independent tools together, verifies each result and skips unapproved prerequisites",
    async () => {
      const root = temporary();
      const env = { PATH: root, HOME: root, ANDROID_HOME: join(root, "sdk") };
      writeFileSync(join(root, "axe"), '#!/bin/sh\necho unexpected >> "$HOME/calls"\nexit 1', { mode: 0o755 });
      writeFileSync(
        join(root, "brew"),
        `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$*" in
  "install gh") exit 1;;
  "install git-delta") name=delta;;
  *) exit 99;;
esac
/bin/cp "$HOME/check" "$HOME/$name"
`,
        { mode: 0o755 },
      );
      writeFileSync(join(root, "check"), '#!/bin/sh\necho "$*" >> "$HOME/calls"\n[ "$*" = "--version" ]', {
        mode: 0o755,
      });
      const report = await inspectNativeCli(env, [], "linux", true);
      expect(report.tools.map((tool) => tool.id)).not.toContain("rg");
      expect(installPlans(env, "linux", "arm64").map((p) => p.id)).toEqual(["gh", "delta"]);
      expect(existsSync(join(root, "calls"))).toBe(false);
      let execution: ReturnType<typeof installNative> | undefined;
      const ops = new NativeOperations((action, progress) => {
        if (action.kind !== "install" || action.id !== "batch") throw Error("unexpected");
        execution = installNative(action.packages, env, root, progress);
        return execution;
      });
      const request = NativeRequest.parse({
        instance: ops.instance,
        commandId: `c-${randomUUID()}`,
        action: { kind: "install", id: "batch", packages: ["gh", "delta", "axe", "adb"] },
      });
      const result = ops.perform(request);
      expect(result.state).toBe("running");
      expect(result.items?.filter((item) => item.state === "running").map((item) => item.id)).toEqual(["gh", "delta"]);
      expect(ops.perform(request)).toBe(result);
      expect(
        ops.perform({ ...request, commandId: `c-${randomUUID()}`, action: { kind: "install", id: "gh" } }).state,
      ).toBe("busy");
      await execution;
      expect(ops.result(request).state).toBe("failed");
      expect(result.items).toEqual([
        { id: "gh", state: "failed" },
        { id: "delta", state: "ok" },
        { id: "axe", state: "present" },
        { id: "adb", state: "unavailable" },
      ]);
      expect(await installNative(["delta", "axe"], env, root)).toBe("ok");
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n").sort()).toEqual([
        "--version",
        "install gh",
        "install git-delta",
      ]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "uses the latest available numeric SDK manager in the selected SDK without bootstrapping Android CLI",
    () => {
      const root = temporary();
      const env = { PATH: root, HOME: root, ANDROID_HOME: join(root, "sdk") };
      for (const id of ["9.0", "12.0", "preview"]) {
        const dir = join(env.ANDROID_HOME, "cmdline-tools", id, "bin");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "sdkmanager"), "", { mode: 0o755 });
      }
      expect(nativeBinary("sdkmanager", env)?.file).toContain("12.0");
      expect(installPlans(env, "linux", "arm64")).toContainEqual({
        id: "adb",
        method: "sdkmanager",
        packages: ["adb"],
      });
    },
  );

  it("offers the Windows Android bundle through WinGet with explicit prerequisites", () => {
    const root = temporary();
    writeFileSync(join(root, "winget.exe"), "fixture");
    const plans = installPlans({ Path: root, PATHEXT: ".EXE", USERPROFILE: root }, "win32", "x64");
    expect(plans).toContainEqual({ id: "androidKit", method: "winget", packages: ["android", "adb", "emulator"] });
    expect(plans).toContainEqual({ id: "adb", method: "winget", packages: ["android", "adb"] });
    expect(plans).toContainEqual({ id: "gh", method: "winget", packages: ["gh"] });
    expect(plans).toContainEqual({ id: "delta", method: "winget", packages: ["delta"] });
  });
  it.runIf(process.platform !== "win32")("skips existing tools and selects only supported installers", () => {
    const root = temporary();
    const env = { HOME: root, PATH: root };
    expect(installPlans(env, "darwin", "arm64").find((p) => p.id === "androidKit")?.packages).toEqual([
      "android",
      "adb",
      "emulator",
    ]);
    expect(installPlans(env, "linux", "arm64")).toEqual([]);
    writeFileSync(join(root, "brew"), "", { mode: 0o755 });
    for (const name of ["android", "emulator"]) writeFileSync(join(root, name), "", { mode: 0o755 });
    mkdirSync(join(root, "sdk", "platform-tools"), { recursive: true });
    writeFileSync(join(root, "sdk", "platform-tools", "adb"), "", { mode: 0o755 });
    expect(installPlans({ ...env, ANDROID_HOME: join(root, "sdk") }, "darwin", "arm64", false)).toEqual([
      { id: "gh", method: "brew", packages: ["gh"] },
      { id: "axe", method: "axe", packages: ["axe"] },
    ]);
  });
});
