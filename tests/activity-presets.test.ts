import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({
  detectWindows: vi.fn(),
  detectAllWindows: vi.fn(),
  spawnWindow: vi.fn(),
  getCdpPort: vi.fn(() => null),
  getWorkspacePathFromPid: vi.fn(() => null),
}));
const desktops = vi.hoisted(() => ({
  listVirtualDesktops: vi.fn(),
  ensureVirtualDesktop: vi.fn(),
  moveWindowToVirtualDesktop: vi.fn(),
}));
const activities = vi.hoisted(() => ({
  isActivitiesSupported: vi.fn(() => true),
  checkKwinReady: vi.fn(() => ({ ready: true })),
  listActivities: vi.fn(() => [
    { id: "act-base", name: "Base", description: "", icon: "", state: 2, isCurrent: true },
    { id: "act-2", name: "Activity 2", description: "", icon: "", state: 2, isCurrent: false },
  ]),
  ensureActivity: vi.fn(),
  getCurrentActivityId: vi.fn(() => "act-base"),
  setCurrentActivity: vi.fn(() => ({ success: true })),
  getKwinSnapshot: vi.fn(() => ({
    success: true,
    currentActivity: "act-base",
    currentDesktop: { id: "d-1", name: "Desktop 1", x11DesktopNumber: 1 },
    desktops: [{ id: "d-1", name: "Desktop 1", x11DesktopNumber: 1 }],
    activities: [],
    windows: [],
  })),
  moveKwinWindow: vi.fn(() => ({ success: true })),
}));

vi.mock("../src/platform/index.ts", async () => {
  const linux = await import("../src/platform/linux.ts");
  return {
    ...platform,
    isSupportedEditorProcessName: linux.isSupportedEditorProcessName,
    normalizeEditorProcessName: linux.normalizeEditorProcessName,
  };
});
vi.mock("../src/core/virtual-desktop-manager.ts", () => desktops);
vi.mock("../src/core/activity-manager.ts", () => activities);

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let savedEnv: Record<string, string | undefined>;
let root: string;
let home: string;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reprompty-act-presets-"));
  home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".config", "autostart"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  for (const fn of [...Object.values(platform), ...Object.values(desktops)]) fn.mockReset();
  platform.getCdpPort.mockReturnValue(null);
  platform.getWorkspacePathFromPid.mockReturnValue(null);
  activities.isActivitiesSupported.mockReturnValue(true);
  activities.ensureActivity.mockReset();
  activities.getCurrentActivityId.mockReset().mockReturnValue("act-base");
  activities.setCurrentActivity.mockReset().mockReturnValue({ success: true });
  activities.moveKwinWindow.mockReset().mockReturnValue({ success: true });
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function presetFile(name: string): string {
  return path.join(home, ".config", "reprompty", "presets", `${name}.json`);
}

describe("activity-preset-manager", () => {
  it("normalizes legacy v1 TaskPreset JSON files cleanly", async () => {
    fs.mkdirSync(path.dirname(presetFile("Base")), { recursive: true });
    fs.writeFileSync(
      presetFile("Base"),
      JSON.stringify({
        name: "Base",
        createdAt: "2026-06-07T00:00:00.000Z",
        desktops: [{ name: "Main", order: 0 }],
        windows: [
          {
            app: "code",
            folderPath: "/tmp/example",
            desktopName: "Main",
            windowTitleHint: "example - Visual Studio Code",
          },
        ],
      })
    );

    const { listActivityPresets } = await import("../src/core/activity-preset-manager.ts");
    const list = listActivityPresets();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: "Base",
      version: 2,
      loadOnStartup: false,
      editorCount: 1,
      appCount: 0,
      enabledCount: 1,
    });
  });

  it("saves only the requested Activity with geometry and skips autostart apps", async () => {
    const repo = path.join(home, "Projects", "Spite");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(
      path.join(home, ".config", "autostart", "com.slack.Slack.desktop"),
      "[Desktop Entry]\nName=Slack\nExec=/usr/bin/flatpak run com.slack.Slack\n"
    );

    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 1", isCurrent: true }]);
    platform.detectWindows.mockResolvedValue([
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{spite-win}",
        title: "Spite - Visual Studio Code",
        folderPath: repo,
        processName: "code",
        desktop: "Desktop 1",
        desktopId: "d-act2-1",
        activity: "Activity 2",
        activityId: "act-2",
        geometry: { x: 100, y: 200, width: 1600, height: 900, maximizeMode: 0 },
        extension: "antigravity",
        activeAgent: "antigravity",
        availableAgents: ["antigravity"],
        backgroundRoute: "cdp-antigravity",
        pipePath: null,
        sendMethod: "background",
      },
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{other-win}",
        title: "Other - Visual Studio Code",
        folderPath: path.join(home, "Projects", "Other"),
        processName: "code",
        desktop: "Desktop 3",
        activity: "Base",
        activityId: "act-base",
        extension: "unknown",
        activeAgent: "unknown",
        availableAgents: [],
        backgroundRoute: "foreground",
        pipePath: null,
        sendMethod: "foreground",
      },
    ]);
    platform.detectAllWindows.mockReturnValue([
      {
        handle: 99,
        pid: 0,
        kdotoolHandle: "{slack-win}",
        title: "Slack",
        processName: "slack",
        resourceClass: "Slack",
        activity: "Activity 2",
        activityId: "act-2",
        desktop: "Desktop 1",
        desktopId: "d-act2-1",
      },
    ]);

    const { saveActivityPreset, setPresetLoadOnStartup, setPresetWindowEnabled } = await import(
      "../src/core/activity-preset-manager.ts"
    );

    const saved = await saveActivityPreset("SpiteWork", {
      activity: "act-2",
      includeApps: true,
      skipAutostart: true,
      loadOnStartup: true,
    });
    expect(saved.success).toBe(true);
    expect(saved.preset?.activityName).toBe("Activity 2");
    expect(saved.preset?.loadOnStartup).toBe(true);
    expect(saved.preset?.windows).toHaveLength(2);
    expect(saved.preset?.windows[0]).toMatchObject({
      app: "code",
      folderPath: repo,
      desktopId: "d-act2-1",
      geometry: { x: 100, y: 200, width: 1600, height: 900, maximizeMode: 0 },
      enabled: true,
    });
    expect(saved.preset?.windows[1]).toMatchObject({
      app: "app",
      resourceClass: "Slack",
      skipAutostart: true,
      enabled: false,
    });

    const toggled = setPresetLoadOnStartup("SpiteWork", false);
    expect(toggled.success).toBe(true);
    expect(toggled.preset?.loadOnStartup).toBe(false);

    const winToggled = setPresetWindowEnabled("SpiteWork", saved.preset!.windows[0].id, false);
    expect(winToggled.success).toBe(true);
    expect(winToggled.preset?.enabledCount).toBe(0);
  });

  it("loads startup presets only when global restorePresetsOnStartup is true, skipping disabled & autostart windows", async () => {
    const repo = path.join(home, "Projects", "AppA");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.dirname(presetFile("Work")), { recursive: true });
    fs.writeFileSync(
      presetFile("Work"),
      JSON.stringify({
        name: "Work",
        version: 2,
        createdAt: "2026-12-20T00:00:00.000Z",
        activityId: "act-2",
        activityName: "Activity 2",
        loadOnStartup: true,
        desktops: [{ name: "Desktop 1", id: "d-act2-1", order: 0 }],
        windows: [
          {
            id: "w-code",
            app: "code",
            folderPath: repo,
            desktopId: "d-act2-1",
            desktopName: "Desktop 1",
            activityId: "act-2",
            activityName: "Activity 2",
            windowTitleHint: "AppA - Visual Studio Code",
            geometry: { x: 10, y: 20, width: 1200, height: 800, maximizeMode: 0 },
            enabled: true,
          },
          {
            id: "w-slack",
            app: "app",
            command: "/usr/bin/flatpak",
            resourceClass: "Slack",
            desktopName: "Desktop 1",
            windowTitleHint: "Slack",
            enabled: false,
            skipAutostart: true,
          },
          {
            id: "w-betterbird",
            app: "app",
            command: "/usr/bin/flatpak",
            resourceClass: "eu.betterbird.Betterbird",
            desktopName: "Desktop 1",
            windowTitleHint: "Betterbird",
            skipAutostart: false,
          },
        ],
      })
    );

    const { loadStartupActivityPresets } = await import("../src/core/activity-preset-manager.ts");
    const offRes = await loadStartupActivityPresets();
    expect(offRes.ran).toBe(false);

    // Seed an autostart file matching Betterbird so load skips it automatically even with skipAutostart: false.
    fs.writeFileSync(
      path.join(home, ".config", "autostart", "eu.betterbird.Betterbird.desktop"),
      "[Desktop Entry]\nName=Betterbird\nExec=/usr/bin/flatpak run eu.betterbird.Betterbird\n"
    );

    // Enable global setting and simulate spawning + snapping.
    fs.mkdirSync(path.join(home, ".reprompty"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".reprompty", "settings.json"),
      JSON.stringify({ restorePresetsOnStartup: true })
    );
    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-2", name: "Activity 2", description: "", icon: "", state: 2, isCurrent: false },
    });
    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 1", isCurrent: true }]);
    platform.detectWindows
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          pid: 55,
          handle: 55,
          kdotoolHandle: "{spawned-a}",
          title: "AppA - Visual Studio Code",
          folderPath: repo,
          processName: "code",
          extension: "unknown",
          activeAgent: "unknown",
          availableAgents: [],
          backgroundRoute: "foreground",
          pipePath: null,
          sendMethod: "foreground",
        },
      ]);
    platform.detectAllWindows.mockReturnValue([]);
    platform.spawnWindow.mockResolvedValue({ success: true, message: "spawned" });

    const onRes = await loadStartupActivityPresets();
    expect(onRes.ran).toBe(true);
    expect(onRes.presets).toEqual(["Work"]);
    expect(onRes.results[0].skippedAutostart).toBe(1);
    expect(platform.spawnWindow).toHaveBeenCalledTimes(1);
    expect(platform.spawnWindow).toHaveBeenCalledWith(repo, "AppA - Visual Studio Code", "");
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{spawned-a}", {
      activity: "act-2",
      desktopId: "d-act2-1",
      desktopName: undefined,
      geometry: { x: 10, y: 20, width: 1200, height: 800, maximizeMode: 0 },
    });
  });

  it("prevents path traversal in preset names", async () => {
    const { sanitizePresetName } = await import("../src/core/activity-preset-manager.ts");
    expect(sanitizePresetName("../evil/preset.json")).toBe(".-evil-preset");
    expect(sanitizePresetName("Base")).toBe("Base");
  });

  it("auto-saves last-session.json outside presets/ and never overwrites it with an empty session", async () => {
    const repo = path.join(home, "Projects", "Demo");
    fs.mkdirSync(repo, { recursive: true });
    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 1", isCurrent: true }]);
    platform.detectWindows.mockResolvedValue([
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{demo-win}",
        title: "Demo - Visual Studio Code",
        folderPath: repo,
        processName: "code",
        desktop: "Desktop 1",
        desktopId: "d-1",
        activity: "Base",
        activityId: "act-base",
        geometry: { x: 0, y: 0, width: 1200, height: 800, maximizeMode: 0 },
        extension: "antigravity",
        activeAgent: "antigravity",
        availableAgents: ["antigravity"],
        backgroundRoute: "cdp-antigravity",
        pipePath: null,
        sendMethod: "background",
      },
    ]);
    platform.detectAllWindows.mockReturnValue([]);

    const {
      lastSessionPath,
      listActivityPresets,
      readLastSessionSnapshot,
      saveLastSessionSnapshot,
      loadStartupActivityPresets,
    } = await import("../src/core/activity-preset-manager.ts");

    const saved = await saveLastSessionSnapshot();
    expect(saved.success).toBe(true);
    expect(fs.existsSync(lastSessionPath())).toBe(true);
    expect(listActivityPresets()).toHaveLength(0);
    expect(readLastSessionSnapshot()?.editorCount).toBe(1);

    // Simulate shutdown closing all windows: must NOT clobber the saved snapshot.
    platform.detectWindows.mockResolvedValue([]);
    const emptyRes = await saveLastSessionSnapshot();
    expect(emptyRes.success).toBe(false);
    expect(readLastSessionSnapshot()?.editorCount).toBe(1);

    // Enable global restore and confirm startup restores Last Session first.
    fs.mkdirSync(path.join(home, ".reprompty"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".reprompty", "settings.json"),
      JSON.stringify({ restorePresetsOnStartup: true })
    );
    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-base", name: "Base", description: "", icon: "", state: 2, isCurrent: true },
    });
    platform.spawnWindow.mockResolvedValue({ success: true, message: "spawned" });
    platform.detectWindows
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          pid: 99,
          handle: 99,
          kdotoolHandle: "{demo-restored}",
          title: "Demo - Visual Studio Code",
          folderPath: repo,
          processName: "code",
          extension: "unknown",
          activeAgent: "unknown",
          availableAgents: [],
          backgroundRoute: "foreground",
          pipePath: null,
          sendMethod: "foreground",
        },
      ]);

    const res = await loadStartupActivityPresets({ waitMs: 500 });
    expect(res.ran).toBe(true);
    expect(res.presets[0]).toBe("Last Session");
    expect(res.results[0].spawned).toBe(1);
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{demo-restored}", {
      activity: "act-base",
      desktopId: "d-1",
      desktopName: undefined,
      geometry: { x: 0, y: 0, width: 1200, height: 800, maximizeMode: 0 },
    });
  });

  it("does not skip spawning a second browser window when one with the same app suffix is open", async () => {
    const file = path.join(home, ".config", "reprompty", "last-session.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: "Last Session",
        version: 2,
        createdAt: "2026-12-20T00:00:00.000Z",
        loadOnStartup: true,
        desktops: [],
        windows: [
          {
            id: "edge-1",
            app: "app",
            command: "/bin/true",
            resourceClass: "Microsoft-edge",
            desktopName: "Desktop 3",
            desktopId: "d-3",
            activityName: "Base",
            activityId: "act-base",
            windowTitleHint: "GitHub - Microsoft Edge",
            enabled: true,
          },
          {
            id: "edge-2",
            app: "app",
            command: "/bin/true",
            resourceClass: "Microsoft-edge",
            desktopName: "Desktop 3",
            desktopId: "d-3",
            activityName: "Base",
            activityId: "act-base",
            windowTitleHint: "Docs - Microsoft Edge",
            enabled: true,
          },
        ],
      })
    );

    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-base", name: "Base", description: "", icon: "", state: 2, isCurrent: true },
    });
    desktops.listVirtualDesktops.mockResolvedValue([]);
    platform.detectWindows.mockResolvedValue([]);
    platform.detectAllWindows.mockReturnValue([
      {
        handle: 1,
        pid: 100,
        kdotoolHandle: "{edge-live-1}",
        title: "GitHub - Microsoft Edge",
        processName: "msedge",
        resourceClass: "Microsoft-edge",
      },
    ]);

    const { loadLastSessionSnapshot } = await import("../src/core/activity-preset-manager.ts");
    const res = await loadLastSessionSnapshot({ waitMs: 0 });
    expect(res.skippedAlreadyOpen).toBe(1);
    expect(res.spawned).toBe(1);
  });

  it("extracts Flatpak app IDs from systemd cgroups and deduplicates window IDs", async () => {
    const { parseFlatpakAppIdFromCgroup, saveActivityPreset } = await import(
      "../src/core/activity-preset-manager.ts"
    );
    expect(
      parseFlatpakAppIdFromCgroup(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-com.discordapp.Discord-2278688911.scope"
      )
    ).toBe("com.discordapp.Discord");
    expect(
      parseFlatpakAppIdFromCgroup("0::/user.slice/user-1000.slice/session.scope")
    ).toBeNull();

    const repo = path.join(home, "Projects", "Same");
    fs.mkdirSync(repo, { recursive: true });
    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 1", isCurrent: true }]);
    platform.detectWindows.mockResolvedValue([
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{same-1}",
        title: "Same - Visual Studio Code",
        folderPath: repo,
        processName: "code",
        desktop: "Desktop 1",
        desktopId: "d-1",
        activity: "Base",
        activityId: "act-base",
        extension: "unknown",
        activeAgent: "unknown",
        availableAgents: [],
        backgroundRoute: "foreground",
        pipePath: null,
        sendMethod: "foreground",
      },
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{same-2}",
        title: "Same - Visual Studio Code",
        folderPath: repo,
        processName: "code",
        desktop: "Desktop 1",
        desktopId: "d-1",
        activity: "Base",
        activityId: "act-base",
        extension: "unknown",
        activeAgent: "unknown",
        availableAgents: [],
        backgroundRoute: "foreground",
        pipePath: null,
        sendMethod: "foreground",
      },
    ]);
    platform.detectAllWindows.mockReturnValue([]);

    const saved = await saveActivityPreset("Dupes", { includeApps: false });
    expect(saved.success).toBe(true);
    const ids = saved.preset!.windows.map((w) => w.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("splits space-delimited Chromium argv[0] strings and preserves safe flags", async () => {
    const { parseCmdlineLaunch } = await import("../src/core/activity-preset-manager.ts");
    const exists = (p: string) => p === "/opt/microsoft/msedge/msedge";
    expect(
      parseCmdlineLaunch(
        [
          "/opt/microsoft/msedge/msedge --disable-features=ElasticOverscroll --profile-directory=Default --ozone-platform=x11",
        ],
        exists
      )
    ).toEqual({
      command: "/opt/microsoft/msedge/msedge",
      args: ["--profile-directory=Default"],
    });
    expect(parseCmdlineLaunch(["/app/discord/Discord"], () => true)).toBeNull();
  });

  it("does not create another Activity's desktop inside the current Activity and reports desktopMatched=false", async () => {
    const file = path.join(home, ".config", "reprompty", "last-session.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: "Last Session",
        version: 2,
        createdAt: "2026-12-21T00:00:00.000Z",
        loadOnStartup: true,
        desktops: [
          { name: "Desktop 2", id: "d-base-2", activityId: "act-base", order: 0 },
          { name: "Desktop 1", id: "d-act2-1", activityId: "act-2", order: 1 },
        ],
        windows: [
          {
            id: "w-train",
            app: "code",
            label: "Training Code",
            folderPath: "/tmp/train",
            desktopId: "d-act2-1",
            desktopName: "Desktop 1",
            activityId: "act-2",
            activityName: "Activity 2",
            windowTitleHint: "Training Code - Visual Studio Code",
            enabled: true,
          },
        ],
      })
    );

    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-2", name: "Activity 2", description: "", icon: "", state: 2, isCurrent: false },
    });
    activities.getKwinSnapshot.mockReturnValue({
      success: true,
      currentActivity: "act-base",
      currentDesktop: { id: "d-base-2", name: "Desktop 2", x11DesktopNumber: 1 },
      desktops: [{ id: "d-base-2", name: "Desktop 2", x11DesktopNumber: 1 }],
      activities: [],
      windows: [],
    });
    activities.moveKwinWindow.mockReturnValue({ success: true, desktopMatched: false });
    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 2", isCurrent: true }]);
    platform.detectWindows.mockResolvedValue([
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{train-win}",
        title: "Training Code - Visual Studio Code",
        folderPath: "/tmp/train",
        processName: "code",
        extension: "unknown",
        activeAgent: "unknown",
        availableAgents: [],
        backgroundRoute: "foreground",
        pipePath: null,
        sendMethod: "foreground",
      },
    ]);
    platform.detectAllWindows.mockReturnValue([]);

    const { loadLastSessionSnapshot } = await import("../src/core/activity-preset-manager.ts");
    const res = await loadLastSessionSnapshot({ waitMs: 0 });
    expect(desktops.ensureVirtualDesktop).not.toHaveBeenCalled();
    expect(res.errors.some((e) => e.includes("not in the active Activity"))).toBe(true);
  });

  it("adds --restore-last-session for Chromium browsers and snaps autostart apps & Reprompty without double-launching", async () => {
    const {
      isChromiumBrowserCommand,
      withBrowserRestoreArgs,
      saveLastSessionSnapshot,
      loadLastSessionSnapshot,
    } = await import("../src/core/activity-preset-manager.ts");

    expect(isChromiumBrowserCommand("/opt/microsoft/msedge/msedge")).toBe(true);
    expect(isChromiumBrowserCommand("/usr/bin/alacritty")).toBe(false);
    expect(withBrowserRestoreArgs("/opt/microsoft/msedge/msedge", ["--profile-directory=Default"])).toEqual([
      "--restore-last-session",
      "--profile-directory=Default",
    ]);
    expect(
      withBrowserRestoreArgs("/opt/microsoft/msedge/msedge", ["--restore-last-session"])
    ).toEqual(["--restore-last-session"]);
    expect(withBrowserRestoreArgs("/usr/bin/alacritty", [])).toEqual([]);

    fs.writeFileSync(
      path.join(home, ".config", "autostart", "com.slack.Slack.desktop"),
      "[Desktop Entry]\nName=Slack\nExec=/usr/bin/flatpak run com.slack.Slack\n"
    );
    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 1", isCurrent: true }]);
    platform.detectWindows.mockResolvedValue([]);
    platform.detectAllWindows.mockReturnValue([
      {
        handle: 1,
        pid: 100,
        kdotoolHandle: "{rep-win}",
        title: "Reprompty",
        processName: "reprompty",
        resourceClass: "reprompty",
        activity: "Base",
        activityId: "act-base",
        desktop: "Desktop 1",
        desktopId: "d-1",
        geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 3, minimized: false },
      },
      {
        handle: 2,
        pid: 0,
        kdotoolHandle: "{slack-win}",
        title: "Slack",
        processName: "slack",
        resourceClass: "Slack",
        activity: "Base",
        activityId: "act-base",
        desktop: "Desktop 1",
        desktopId: "d-1",
        geometry: { x: 0, y: 0, width: 1200, height: 800, maximizeMode: 3, minimized: false },
      },
    ]);

    const saved = await saveLastSessionSnapshot({ activeTab: "accounts" });
    expect(saved.success).toBe(true);
    expect(saved.preset?.windows.some((w) => w.resourceClass === "reprompty")).toBe(false);
    expect(saved.preset?.repromptyWindow).toMatchObject({
      activityId: "act-base",
      desktopId: "d-1",
      activeTab: "accounts",
      geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 3, minimized: false },
    });
    expect(saved.preset?.windows[0]).toMatchObject({
      resourceClass: "Slack",
      skipAutostart: true,
      enabled: true,
    });

    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-base", name: "Base", description: "", icon: "", state: 2, isCurrent: true },
    });
    activities.moveKwinWindow.mockReset().mockReturnValue({ success: true, desktopMatched: true });
    const loaded = await loadLastSessionSnapshot({ waitMs: 0 });
    expect(loaded.skippedAutostart).toBe(1);
    expect(loaded.spawned).toBe(0);
    expect(loaded.snapped).toBe(2);
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{slack-win}", {
      activity: "act-base",
      desktopId: "d-1",
      desktopName: undefined,
      geometry: { x: 0, y: 0, width: 1200, height: 800, maximizeMode: 3, minimized: false },
    });
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{rep-win}", {
      activity: "act-base",
      desktopId: "d-1",
      desktopName: undefined,
      geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 3, minimized: false },
    });
  });

  it("captures Untitled (Workspace) and floating tab windows as snapOnly and visits non-current Activity once on boot restore", async () => {
    const { saveLastSessionSnapshot, loadLastSessionSnapshot } = await import(
      "../src/core/activity-preset-manager.ts"
    );

    desktops.listVirtualDesktops.mockResolvedValue([{ index: 0, name: "Desktop 2", isCurrent: true }]);
    platform.detectWindows.mockResolvedValue([]);
    platform.detectAllWindows.mockReturnValue([
      {
        handle: 10,
        pid: 500,
        kdotoolHandle: "{reprompty-code}",
        title: "Reprompty - Visual Studio Code",
        processName: "code",
        resourceClass: "code",
        activity: "Base",
        activityId: "act-base",
        desktop: "Desktop 2",
        desktopId: "d-base-2",
      },
      {
        handle: 11,
        pid: 500,
        kdotoolHandle: "{cpp-main}",
        title: "expected_output.txt - Untitled (Workspace) - Visual Studio Code",
        processName: "code",
        resourceClass: "code",
        activity: "Activity 2",
        activityId: "act-2",
        desktop: "Desktop 1",
        desktopId: "d-act2-1",
        geometry: { x: 1360, y: 1083, width: 3200, height: 848, maximizeMode: 0, minimized: false },
      },
      {
        handle: 12,
        pid: 500,
        kdotoolHandle: "{cpp-float}",
        title: "lesson.md - Untitled (Workspace) - Visual Studio Code",
        processName: "code",
        resourceClass: "code",
        activity: "Activity 2",
        activityId: "act-2",
        desktop: "Desktop 1",
        desktopId: "d-act2-1",
        geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 0, minimized: false },
      },
    ]);

    const saved = await saveLastSessionSnapshot();
    expect(saved.success).toBe(true);
    expect(saved.preset?.windows.every((w) => w.snapOnly === true)).toBe(true);

    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-2", name: "Activity 2", description: "", icon: "", state: 2, isCurrent: false },
    });
    let curActivity = "act-base";
    activities.getCurrentActivityId.mockImplementation(() => curActivity);
    activities.setCurrentActivity.mockImplementation((id: string) => {
      curActivity = id;
      return { success: true };
    });
    activities.moveKwinWindow.mockImplementation((_h: string, opts: { desktopId?: string }) => {
      const ok = curActivity === "act-2" || opts.desktopId === "d-base-2";
      return { success: true, desktopMatched: ok };
    });

    const loaded = await loadLastSessionSnapshot({
      waitMs: 0,
      allowActivityVisitForRestore: true,
    });
    expect(loaded.spawned).toBe(0);
    expect(loaded.errors).toEqual([]);
    expect(activities.setCurrentActivity.mock.calls.map((c) => c[0])).toEqual([
      "act-2",
      "act-base",
    ]);
    expect(curActivity).toBe("act-base");
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{cpp-float}", {
      activity: "act-2",
      desktopId: "d-act2-1",
      geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 0, minimized: false },
    });
  });

  it("preserves onAllDesktops windows like Discord without storing or expecting a desktop UUID", async () => {
    const { saveLastSessionSnapshot, loadLastSessionSnapshot } = await import(
      "../src/core/activity-preset-manager.ts"
    );

    activities.getKwinSnapshot.mockReturnValue({
      success: true,
      currentActivity: "act-base",
      currentDesktop: { id: "d-base-3a", name: "Desktop 3", x11DesktopNumber: 2 },
      desktops: [
        { id: "d-base-2", name: "Desktop 2", x11DesktopNumber: 1 },
        { id: "d-base-3a", name: "Desktop 3", x11DesktopNumber: 2 },
        { id: "d-base-3b", name: "Desktop 3", x11DesktopNumber: 3 },
      ],
      activities: [],
      windows: [],
    });
    desktops.listVirtualDesktops.mockResolvedValue([
      { index: 0, name: "Desktop 2", isCurrent: false },
      { index: 1, name: "Desktop 3", isCurrent: true },
      { index: 2, name: "Desktop 3", isCurrent: false },
    ]);
    platform.detectWindows.mockResolvedValue([]);
    platform.detectAllWindows.mockReturnValue([
      {
        handle: 50,
        pid: 0,
        kdotoolHandle: "{discord-win}",
        title: "General - Discord",
        processName: "discord",
        resourceClass: "discord",
        activity: "Base",
        activityId: "act-base",
        onAllDesktops: true,
        geometry: { x: 0, y: 449, width: 1360, height: 728, maximizeMode: 3, minimized: false },
      },
    ]);
    fs.writeFileSync(
      path.join(home, ".config", "autostart", "com.discordapp.Discord.desktop"),
      "[Desktop Entry]\nName=Discord\nExec=/usr/bin/flatpak run com.discordapp.Discord\n"
    );

    const saved = await saveLastSessionSnapshot();
    expect(saved.success).toBe(true);
    expect(saved.preset?.windows[0]).toMatchObject({
      resourceClass: "discord",
      onAllDesktops: true,
      desktopName: "",
    });
    expect(saved.preset?.windows[0].desktopId).toBeUndefined();

    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-base", name: "Base", description: "", icon: "", state: 2, isCurrent: true },
    });
    activities.moveKwinWindow.mockReset().mockReturnValue({
      success: true,
      onAllDesktops: true,
      desktopMatched: true,
    });

    const loaded = await loadLastSessionSnapshot({ waitMs: 0 });
    expect(loaded.errors).toEqual([]);
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{discord-win}", {
      activity: "act-base",
      onAllDesktops: true,
      geometry: { x: 0, y: 449, width: 1360, height: 728, maximizeMode: 3, minimized: false },
    });
  });

  it("matches duplicate desktop names by UUID without creating extra desktops and retries stale Reprompty handle once", async () => {
    const file = path.join(home, ".config", "reprompty", "last-session.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: "Last Session",
        version: 2,
        createdAt: "2026-12-22T00:00:00.000Z",
        loadOnStartup: true,
        desktops: [
          { name: "Desktop 3", id: "d-base-3a", activityId: "act-base", order: 0 },
          { name: "Desktop 3", id: "d-base-3b", activityId: "act-base", order: 1 },
          { name: "Desktop 2", id: "d-act2-2", activityId: "act-2", order: 2 },
        ],
        windows: [
          {
            id: "code-3a",
            app: "code",
            label: "Reprompty",
            folderPath: "/tmp/reprompty",
            desktopId: "d-base-3a",
            desktopName: "Desktop 3",
            activityId: "act-base",
            activityName: "Base",
            windowTitleHint: "Reprompty - Visual Studio Code",
            enabled: true,
          },
          {
            id: "code-3b",
            app: "code",
            label: "KDE",
            folderPath: "/tmp/kde",
            desktopId: "d-base-3b",
            desktopName: "Desktop 3",
            activityId: "act-base",
            activityName: "Base",
            windowTitleHint: "KDE - Visual Studio Code",
            enabled: true,
          },
        ],
        repromptyWindow: {
          activityId: "act-base",
          activityName: "Base",
          desktopId: "d-base-3a",
          desktopName: "Desktop 3",
          geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 3, minimized: false },
        },
      })
    );

    activities.ensureActivity.mockReturnValue({
      success: true,
      activity: { id: "act-base", name: "Base", description: "", icon: "", state: 2, isCurrent: true },
    });
    activities.getKwinSnapshot.mockReturnValue({
      success: true,
      currentActivity: "act-base",
      currentDesktop: { id: "d-base-3a", name: "Desktop 3", x11DesktopNumber: 2 },
      desktops: [
        { id: "d-base-3a", name: "Desktop 3", x11DesktopNumber: 2 },
        { id: "d-base-3b", name: "Desktop 3", x11DesktopNumber: 3 },
      ],
      activities: [],
      windows: [],
    });
    desktops.listVirtualDesktops.mockResolvedValue([
      { index: 0, name: "Desktop 3", isCurrent: true },
      { index: 1, name: "Desktop 3", isCurrent: false },
    ]);
    platform.detectWindows.mockResolvedValue([
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{win-3a}",
        title: "Reprompty - Visual Studio Code",
        folderPath: "/tmp/reprompty",
        processName: "code",
        extension: "unknown",
        activeAgent: "unknown",
        availableAgents: [],
        backgroundRoute: "foreground",
        pipePath: null,
        sendMethod: "foreground",
      },
      {
        pid: 10,
        handle: 10,
        kdotoolHandle: "{win-3b}",
        title: "KDE - Visual Studio Code",
        folderPath: "/tmp/kde",
        processName: "code",
        extension: "unknown",
        activeAgent: "unknown",
        availableAgents: [],
        backgroundRoute: "foreground",
        pipePath: null,
        sendMethod: "foreground",
      },
    ]);
    platform.detectAllWindows
      .mockReturnValueOnce([
        {
          handle: 9,
          pid: 200,
          kdotoolHandle: "{rep-stale}",
          title: "Reprompty",
          processName: "reprompty",
          resourceClass: "reprompty",
        },
      ])
      .mockReturnValue([
        {
          handle: 9,
          pid: 200,
          kdotoolHandle: "{rep-fresh}",
          title: "Reprompty",
          processName: "reprompty",
          resourceClass: "reprompty",
        },
      ]);
    activities.moveKwinWindow.mockImplementation((handle: string) => {
      if (handle === "{rep-stale}") {
        return { success: false, error: "Window not found in KWin: {rep-stale}" };
      }
      return { success: true, desktopMatched: true };
    });

    const { loadLastSessionSnapshot } = await import("../src/core/activity-preset-manager.ts");
    const res = await loadLastSessionSnapshot({ waitMs: 0 });
    expect(res.errors).toEqual([]);
    expect(desktops.ensureVirtualDesktop).not.toHaveBeenCalled();
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{win-3a}", {
      activity: "act-base",
      desktopId: "d-base-3a",
      desktopName: undefined,
      geometry: undefined,
    });
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{win-3b}", {
      activity: "act-base",
      desktopId: "d-base-3b",
      desktopName: undefined,
      geometry: undefined,
    });
    expect(activities.moveKwinWindow).toHaveBeenCalledWith("{rep-fresh}", {
      activity: "act-base",
      desktopId: "d-base-3a",
      desktopName: undefined,
      geometry: { x: 1360, y: 0, width: 1920, height: 1040, maximizeMode: 3, minimized: false },
    });
  });

  it("waitForCompositorReady waits for consecutive healthy checks and supports abort and timeout", async () => {
    const { waitForCompositorReady } = await import("../src/core/activity-preset-manager.ts");
    const noopSleep = async () => {};

    const seq = [
      { ready: false, reason: "starting" },
      { ready: true },
      { ready: false, reason: "transient stall" },
      { ready: true },
      { ready: true },
    ];
    let i = 0;
    const ok = await waitForCompositorReady({
      initialDelayMs: 0,
      pollMs: 1,
      timeoutMs: 5000,
      consecutiveOk: 2,
      sleep: noopSleep,
      checkReady: () => seq[i++] ?? { ready: true },
    });
    expect(ok).toEqual({ ready: true, aborted: false, attempts: 5 });

    let checks = 0;
    const aborted = await waitForCompositorReady({
      initialDelayMs: 0,
      pollMs: 1,
      timeoutMs: 5000,
      sleep: noopSleep,
      shouldAbort: () => checks >= 1,
      checkReady: () => {
        checks++;
        return { ready: false, reason: "busy" };
      },
    });
    expect(aborted.aborted).toBe(true);
    expect(aborted.ready).toBe(false);

    const timedOut = await waitForCompositorReady({
      initialDelayMs: 0,
      pollMs: 1,
      timeoutMs: 0,
      sleep: noopSleep,
      checkReady: () => ({ ready: false, reason: "no dbus" }),
    });
    expect(timedOut).toEqual({ ready: false, aborted: false, attempts: 1, lastReason: "no dbus" });
  });

  it("keeps KWin JS in kwin-activities.py free of object spread syntax unsupported by QJSEngine", () => {
    const scriptPath = path.resolve(__dirname, "..", "linux", "kwin-activities.py");
    const source = fs.readFileSync(scriptPath, "utf-8");
    expect(source).not.toMatch(/\.\.\.\s*\(/);
  });
});
