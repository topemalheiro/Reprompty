#!/usr/bin/env python3
"""KDE Plasma 6 Activities & KWin window manager helper for Reprompty.

Uses GLib/Gio (standard PyGObject on Linux desktops) to talk directly to:
  - org.kde.ActivityManager (/ActivityManager/Activities)
  - com.local.ActivitySlots (/ActivitySlots), when running, for Base cloning
  - org.kde.plasmashell (/PlasmaShell) as a generic wallpaper-clone fallback
  - org.kde.KWin (/Scripting) for single-call window snapshots & moves

Never switches the user's Activity or virtual desktop unless `switch-activity`
is explicitly invoked.
"""

import argparse
import json
import os
import sys
import tempfile
import time
import uuid
from typing import Any, Dict, List, Optional


def ensure_linux_session_env() -> None:
    uid = os.getuid()
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{uid}"
    if os.path.isdir(runtime_dir):
        os.environ.setdefault("XDG_RUNTIME_DIR", runtime_dir)
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        bus_path = os.path.join(runtime_dir, "bus")
        if os.path.exists(bus_path):
            os.environ["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={bus_path}"


ensure_linux_session_env()

try:
    from gi.repository import Gio, GLib
except Exception as exc:  # pragma: no cover
    print(json.dumps({"success": False, "error": f"PyGObject Gio unavailable: {exc}"}))
    sys.exit(1)

AM_BUS = "org.kde.ActivityManager"
AM_PATH = "/ActivityManager/Activities"
AM_IFACE = "org.kde.ActivityManager.Activities"

SLOTS_BUS = "com.local.ActivitySlots"
SLOTS_PATH = "/ActivitySlots"
SLOTS_IFACE = "com.local.ActivitySlots"

PLASMA_BUS = "org.kde.plasmashell"
PLASMA_PATH = "/PlasmaShell"
PLASMA_IFACE = "org.kde.PlasmaShell"

KWIN_BUS = "org.kde.KWin"
KWIN_SCRIPTING_PATH = "/Scripting"
KWIN_SCRIPTING_IFACE = "org.kde.kwin.Scripting"
KWIN_VDM_PATH = "/VirtualDesktopManager"
KWIN_VDM_IFACE = "org.kde.KWin.VirtualDesktopManager"
DBUS_PROPS_IFACE = "org.freedesktop.DBus.Properties"


def _bus() -> Gio.DBusConnection:
    return Gio.bus_get_sync(Gio.BusType.SESSION, None)


def _call(
    bus: Gio.DBusConnection,
    dest: str,
    path: str,
    iface: str,
    method: str,
    params: Optional[GLib.Variant] = None,
    timeout_ms: int = 5000,
) -> Any:
    res = bus.call_sync(dest, path, iface, method, params, None, Gio.DBusCallFlags.NONE, timeout_ms, None)
    return res.unpack() if res is not None else None


def _current_activity_id(bus: Gio.DBusConnection) -> Optional[str]:
    try:
        out = _call(bus, AM_BUS, AM_PATH, AM_IFACE, "CurrentActivity")
        return str(out[0]) if out else None
    except Exception:
        return None


def list_activities(bus: Gio.DBusConnection) -> List[Dict[str, Any]]:
    current_id = _current_activity_id(bus)
    items: List[Dict[str, Any]] = []
    try:
        raw = _call(bus, AM_BUS, AM_PATH, AM_IFACE, "ListActivitiesWithInformation")
        entries = raw[0] if raw else []
        for entry in entries:
            act_id, name, description, icon, state = entry[:5]
            items.append({
                "id": str(act_id),
                "name": str(name),
                "description": str(description),
                "icon": str(icon),
                "state": int(state),
                "isCurrent": str(act_id) == current_id,
            })
        return items
    except Exception:
        ids_raw = _call(bus, AM_BUS, AM_PATH, AM_IFACE, "ListActivities")
        for act_id in (ids_raw[0] if ids_raw else []):
            name_raw = _call(
                bus, AM_BUS, AM_PATH, AM_IFACE, "ActivityName", GLib.Variant("(s)", (str(act_id),))
            )
            items.append({
                "id": str(act_id),
                "name": str(name_raw[0]) if name_raw else str(act_id),
                "description": "",
                "icon": "",
                "state": 2,
                "isCurrent": str(act_id) == current_id,
            })
        return items


def resolve_activity(bus: Gio.DBusConnection, ref: str) -> Optional[Dict[str, Any]]:
    needle = ref.strip()
    if not needle:
        return None
    activities = list_activities(bus)
    for act in activities:
        if act["id"] == needle:
            return act
    lower = needle.lower()
    matches = [act for act in activities if act["name"].strip().lower() == lower]
    return matches[0] if len(matches) == 1 else None


def _clone_wallpaper_via_plasma(bus: Gio.DBusConnection, source_id: str, target_id: str) -> bool:
    js = f"""
const srcId = {json.dumps(source_id)};
const dstId = {json.dumps(target_id)};
const all = desktops();
const srcByScreen = {{}};
for (let i = 0; i < all.length; i++) {{
  const d = all[i];
  if (d.activity === srcId) {{
    srcByScreen[d.screen] = d;
  }}
}}
let changed = false;
for (let i = 0; i < all.length; i++) {{
  const d = all[i];
  if (d.activity !== dstId) continue;
  const src = srcByScreen[d.screen] || Object.values(srcByScreen)[0];
  if (!src) continue;
  d.wallpaperPlugin = src.wallpaperPlugin;
  d.currentConfigGroup = ['Wallpaper', src.wallpaperPlugin, 'General'];
  src.currentConfigGroup = ['Wallpaper', src.wallpaperPlugin, 'General'];
  const keys = src.configKeys;
  for (let k = 0; k < keys.length; k++) {{
    d.writeConfig(keys[k], src.readConfig(keys[k]));
  }}
  changed = true;
}}
changed ? 'ok' : 'no_dst';
"""
    try:
        # Give plasmashell a brief moment to instantiate containments for the new activity.
        for _ in range(8):
            out = _call(bus, PLASMA_BUS, PLASMA_PATH, PLASMA_IFACE, "evaluateScript", GLib.Variant("(s)", (js,)))
            if out and "ok" in str(out[0]):
                return True
            time.sleep(0.25)
    except Exception:
        pass
    return False


def _try_clone_via_activity_slots(bus: Gio.DBusConnection, target_id: str) -> bool:
    try:
        _call(
            bus,
            SLOTS_BUS,
            SLOTS_PATH,
            SLOTS_IFACE,
            "CloneActivity",
            GLib.Variant("(s)", (target_id,)),
            timeout_ms=10000,
        )
        return True
    except Exception:
        return False


def run_kwin_js(bus: Gio.DBusConnection, body_js: str, timeout_ms: int = 4000) -> Optional[str]:
    tag = uuid.uuid4().hex[:10]
    bus_name = f"org.reprompty.KWin_{tag}"
    obj_path = "/Callback"
    iface = "org.reprompty.KWinCallback"
    plugin_name = f"reprompty_kwin_{tag}"
    result: List[str] = []
    loop = GLib.MainLoop()

    node_info = Gio.DBusNodeInfo.new_for_xml(
        f'<node><interface name="{iface}">'
        '<method name="Report"><arg type="s" name="data" direction="in"/></method>'
        "</interface></node>"
    )

    def on_call(_conn, _sender, _path, _iface_name, method, params, invocation):
        if method == "Report":
            result.append(str(params.unpack()[0]))
        invocation.return_value(None)
        loop.quit()

    reg_id = bus.register_object(obj_path, node_info.interfaces[0], on_call, None, None)
    name_id = Gio.bus_own_name_on_connection(bus, bus_name, Gio.BusNameOwnerFlags.NONE, None, None)

    wrapped_js = (
        f"{body_js}\n"
        f'callDBus("{bus_name}", "{obj_path}", "{iface}", "Report", String(__repromptyResult));\n'
    )

    script_path = ""
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
            f.write(wrapped_js)
            script_path = f.name
        _call(bus, KWIN_BUS, KWIN_SCRIPTING_PATH, KWIN_SCRIPTING_IFACE, "loadScript",
              GLib.Variant("(ss)", (script_path, plugin_name)))
        _call(bus, KWIN_BUS, KWIN_SCRIPTING_PATH, KWIN_SCRIPTING_IFACE, "start")
        GLib.timeout_add(timeout_ms, loop.quit)
        loop.run()
    finally:
        try:
            _call(bus, KWIN_BUS, KWIN_SCRIPTING_PATH, KWIN_SCRIPTING_IFACE, "unloadScript",
                  GLib.Variant("(s)", (plugin_name,)))
        except Exception:
            pass
        if script_path and os.path.exists(script_path):
            try:
                os.unlink(script_path)
            except OSError:
                pass
        bus.unregister_object(reg_id)
        Gio.bus_unown_name(name_id)

    return result[0] if result else None


def list_windows(bus: Gio.DBusConnection) -> Dict[str, Any]:
    acts = list_activities(bus)
    act_by_id = {a["id"]: a for a in acts}

    body = """
const currentActivity = String(workspace.currentActivity || "");
const currentDesktop = workspace.currentDesktop ? {
  id: String(workspace.currentDesktop.id),
  name: String(workspace.currentDesktop.name || ""),
  x11DesktopNumber: Number(workspace.currentDesktop.x11DesktopNumber || 0)
} : null;
const desktops = (workspace.desktops || []).map(d => ({
  id: String(d.id),
  name: String(d.name || ""),
  x11DesktopNumber: Number(d.x11DesktopNumber || 0)
}));
const windows = workspace.windowList()
  .filter(w => w.normalWindow && !w.skipTaskbar && (w.caption || w.resourceClass))
  .map(w => ({
    id: String(w.internalId),
    caption: String(w.caption || ""),
    resourceClass: String(w.resourceClass || ""),
    resourceName: String(w.resourceName || ""),
    pid: Number(w.pid || 0),
    desktops: (w.desktops || []).map(d => ({
      id: String(d.id),
      name: String(d.name || ""),
      x11DesktopNumber: Number(d.x11DesktopNumber || 0)
    })),
    activities: Array.from(w.activities || []).map(String),
    x: Math.round(w.frameGeometry.x),
    y: Math.round(w.frameGeometry.y),
    width: Math.round(w.frameGeometry.width),
    height: Math.round(w.frameGeometry.height),
    maximizeMode: Number(w.maximizeMode || 0),
    minimized: Boolean(w.minimized),
    fullScreen: Boolean(w.fullScreen),
    onAllDesktops: Boolean(w.onAllDesktops)
  }));
const __repromptyResult = JSON.stringify({ currentActivity, currentDesktop, desktops, windows });
"""
    raw = run_kwin_js(bus, body)
    if not raw:
        return {"success": False, "error": "KWin scripting returned no response"}
    data = json.loads(raw)
    current_act_id = data.get("currentActivity") or ""
    for w in data.get("windows", []):
        w_acts = w.get("activities") or []
        act_id = w_acts[0] if w_acts else ""
        act_info = act_by_id.get(act_id)
        w["activityId"] = act_id or None
        w["activityName"] = act_info["name"] if act_info else None
        w["isCurrentActivity"] = bool(act_id and act_id == current_act_id)
    data["activities"] = acts
    data["success"] = True
    return data


def check_ready(bus: Gio.DBusConnection) -> Dict[str, Any]:
    """Lightweight readiness probe (no KWin JS injection): checks ActivityManager + VirtualDesktopManager."""
    try:
        cur_act = _call(bus, AM_BUS, AM_PATH, AM_IFACE, "CurrentActivity", timeout_ms=2000)
        activity_id = str(cur_act[0]) if cur_act and cur_act[0] else ""
        if not activity_id:
            return {"ready": False, "reason": "ActivityManager returned empty current activity"}
        cur_desktop = _call(
            bus,
            KWIN_BUS,
            KWIN_VDM_PATH,
            DBUS_PROPS_IFACE,
            "Get",
            GLib.Variant("(ss)", (KWIN_VDM_IFACE, "current")),
            timeout_ms=2000,
        )
        desktop_id = str(cur_desktop[0]) if cur_desktop and cur_desktop[0] else ""
        count_raw = _call(
            bus,
            KWIN_BUS,
            KWIN_VDM_PATH,
            DBUS_PROPS_IFACE,
            "Get",
            GLib.Variant("(ss)", (KWIN_VDM_IFACE, "count")),
            timeout_ms=2000,
        )
        desktop_count = int(count_raw[0]) if count_raw else 0
        if not desktop_id or desktop_count < 1:
            return {"ready": False, "reason": "KWin VirtualDesktopManager not ready yet"}
        return {
            "ready": True,
            "currentActivity": activity_id,
            "currentDesktop": desktop_id,
            "desktopCount": desktop_count,
        }
    except Exception as exc:
        return {"ready": False, "reason": str(exc)}


def move_window(bus: Gio.DBusConnection, args: argparse.Namespace) -> Dict[str, Any]:
    target_activity_id: Optional[str] = None
    if args.activity:
        resolved = resolve_activity(bus, args.activity)
        if not resolved:
            return {"success": False, "error": f'Activity "{args.activity}" not found'}
        target_activity_id = resolved["id"]

    payload = {
        "handle": args.handle,
        "activityId": target_activity_id,
        "desktopId": args.desktop_id or None,
        "desktopName": args.desktop_name or None,
        "onAllDesktops": None if args.on_all_desktops is None else (args.on_all_desktops.lower() == "true"),
        "x": args.x,
        "y": args.y,
        "width": args.width,
        "height": args.height,
        "maximizeMode": args.maximize,
        "minimized": None if args.minimized is None else (args.minimized.lower() == "true"),
    }

    body = f"""
const opts = {json.dumps(payload)};
const win = workspace.windowList().find(w => String(w.internalId) === opts.handle);
let __repromptyResult;
if (!win) {{
  __repromptyResult = JSON.stringify({{ success: false, error: "Window not found in KWin: " + opts.handle }});
}} else {{
  let desktopMatched = null;
  let desktopMatchError = null;
  if (opts.activityId) {{
    win.activities = [opts.activityId];
  }}
  if (opts.onAllDesktops === true) {{
    win.onAllDesktops = true;
    desktopMatched = true;
  }} else if (opts.onAllDesktops === false) {{
    win.onAllDesktops = false;
  }}
  if (opts.onAllDesktops !== true && (opts.desktopId || opts.desktopName)) {{
    const allDesktops = workspace.desktops || [];
    let target = null;
    if (opts.desktopId) {{
      target = allDesktops.find(d => String(d.id) === opts.desktopId) || null;
    }} else if (opts.desktopName) {{
      const lower = opts.desktopName.trim().toLowerCase();
      const matches = allDesktops.filter(d => String(d.name || "").trim().toLowerCase() === lower);
      if (matches.length === 1) {{
        target = matches[0];
      }} else if (matches.length > 1) {{
        desktopMatchError = "Ambiguous desktop name: " + opts.desktopName + " (" + matches.length + " matches)";
      }}
    }}
    if (target) {{
      win.desktops = [target];
      desktopMatched = {{ id: String(target.id), name: String(target.name || "") }};
    }} else {{
      desktopMatched = false;
    }}
  }}
  const hasGeom = opts.x !== null && opts.y !== null && opts.width !== null && opts.height !== null;
  if (hasGeom || opts.maximizeMode !== null) {{
    // Clear maximize before setting explicit frame geometry so KWin honors it.
    if (opts.maximizeMode === 0 || (hasGeom && opts.maximizeMode === null)) {{
      win.setMaximize(false, false);
    }}
    if (hasGeom) {{
      win.frameGeometry = {{
        x: opts.x,
        y: opts.y,
        width: opts.width,
        height: opts.height,
      }};
    }}
    if (opts.maximizeMode !== null && opts.maximizeMode > 0) {{
      const vert = (opts.maximizeMode & 1) !== 0;
      const horiz = (opts.maximizeMode & 2) !== 0;
      win.setMaximize(vert, horiz);
    }}
  }}
  if (opts.minimized !== null) {{
    win.minimized = opts.minimized;
  }}
  const __result = {{
    success: true,
    handle: String(win.internalId),
    activities: Array.from(win.activities || []).map(String),
    desktops: (win.desktops || []).map(d => ({{ id: String(d.id), name: String(d.name || "") }})),
    onAllDesktops: Boolean(win.onAllDesktops),
    desktopMatched,
    frameGeometry: {{
      x: Math.round(win.frameGeometry.x),
      y: Math.round(win.frameGeometry.y),
      width: Math.round(win.frameGeometry.width),
      height: Math.round(win.frameGeometry.height),
      maximizeMode: Number(win.maximizeMode || 0),
      minimized: Boolean(win.minimized),
    }},
  }};
  if (desktopMatchError) {{
    __result.desktopMatchError = desktopMatchError;
  }}
  __repromptyResult = JSON.stringify(__result);
}}
"""
    raw = run_kwin_js(bus, body)
    if not raw:
        return {"success": False, "error": "KWin move script returned no response"}
    return json.loads(raw)


def main() -> int:
    parser = argparse.ArgumentParser(description="Reprompty KWin Activities helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list-activities")
    sub.add_parser("current-activity")
    sub.add_parser("list-windows")
    sub.add_parser("check-ready")

    p_create = sub.add_parser("create-activity")
    p_create.add_argument("name")
    p_create.add_argument("--no-clone", action="store_true")

    p_rename = sub.add_parser("rename-activity")
    p_rename.add_argument("activity")
    p_rename.add_argument("new_name")

    p_remove = sub.add_parser("remove-activity")
    p_remove.add_argument("activity")

    p_switch = sub.add_parser("switch-activity")
    p_switch.add_argument("activity")

    p_move = sub.add_parser("move-window")
    p_move.add_argument("handle")
    p_move.add_argument("--activity")
    p_move.add_argument("--desktop-id")
    p_move.add_argument("--desktop-name")
    p_move.add_argument("--on-all-desktops", choices=["true", "false"])
    p_move.add_argument("--x", type=int)
    p_move.add_argument("--y", type=int)
    p_move.add_argument("--width", type=int)
    p_move.add_argument("--height", type=int)
    p_move.add_argument("--maximize", type=int)
    p_move.add_argument("--minimized", choices=["true", "false"])

    args = parser.parse_args()
    bus = _bus()

    if args.cmd == "list-activities":
        print(json.dumps({"success": True, "activities": list_activities(bus)}))
        return 0

    if args.cmd == "current-activity":
        cid = _current_activity_id(bus)
        acts = list_activities(bus)
        cur = next((a for a in acts if a["id"] == cid), None)
        print(json.dumps({"success": True, "activity": cur, "id": cid}))
        return 0

    if args.cmd == "create-activity":
        name = args.name.strip()
        if not name:
            print(json.dumps({"success": False, "error": "Activity name is required"}))
            return 1
        existing = resolve_activity(bus, name)
        if existing:
            print(json.dumps({"success": True, "created": False, "cloned": False, "activity": existing}))
            return 0
        # Capture Base (or current) before creation so cloning copies its wallpaper without switching.
        before = list_activities(bus)
        base = next((a for a in before if a["name"].strip().lower() == "base"), None) or next(
            (a for a in before if a["isCurrent"]), before[0] if before else None
        )
        out = _call(bus, AM_BUS, AM_PATH, AM_IFACE, "AddActivity", GLib.Variant("(s)", (name,)))
        new_id = str(out[0]) if out else ""
        if not new_id:
            print(json.dumps({"success": False, "error": "AddActivity returned empty id"}))
            return 1
        cloned = False
        if not args.no_clone:
            cloned = _try_clone_via_activity_slots(bus, new_id)
            if not cloned and base:
                cloned = _clone_wallpaper_via_plasma(bus, base["id"], new_id)
        created_info = resolve_activity(bus, new_id) or {
            "id": new_id,
            "name": name,
            "description": "",
            "icon": "",
            "state": 2,
            "isCurrent": False,
        }
        print(json.dumps({"success": True, "created": True, "cloned": cloned, "activity": created_info}))
        return 0

    if args.cmd == "rename-activity":
        act = resolve_activity(bus, args.activity)
        if not act:
            print(json.dumps({"success": False, "error": f'Activity "{args.activity}" not found'}))
            return 1
        new_name = args.new_name.strip()
        if not new_name:
            print(json.dumps({"success": False, "error": "New activity name is required"}))
            return 1
        _call(bus, AM_BUS, AM_PATH, AM_IFACE, "SetActivityName", GLib.Variant("(ss)", (act["id"], new_name)))
        updated = resolve_activity(bus, act["id"]) or {**act, "name": new_name}
        print(json.dumps({"success": True, "activity": updated}))
        return 0

    if args.cmd == "remove-activity":
        acts = list_activities(bus)
        if len(acts) <= 1:
            print(json.dumps({"success": False, "error": "Cannot remove the last remaining activity"}))
            return 1
        act = resolve_activity(bus, args.activity)
        if not act:
            print(json.dumps({"success": False, "error": f'Activity "{args.activity}" not found'}))
            return 1
        _call(bus, AM_BUS, AM_PATH, AM_IFACE, "RemoveActivity", GLib.Variant("(s)", (act["id"],)))
        print(json.dumps({"success": True, "removed": act}))
        return 0

    if args.cmd == "switch-activity":
        act = resolve_activity(bus, args.activity)
        if not act:
            print(json.dumps({"success": False, "error": f'Activity "{args.activity}" not found'}))
            return 1
        ok = bool(_call(bus, AM_BUS, AM_PATH, AM_IFACE, "SetCurrentActivity", GLib.Variant("(s)", (act["id"],)))[0])
        print(json.dumps({"success": ok, "activity": act}))
        return 0 if ok else 1

    if args.cmd == "list-windows":
        res = list_windows(bus)
        print(json.dumps(res))
        return 0 if res.get("success") else 1

    if args.cmd == "check-ready":
        res = check_ready(bus)
        print(json.dumps(res))
        return 0 if res.get("ready") else 1

    if args.cmd == "move-window":
        res = move_window(bus, args)
        print(json.dumps(res))
        return 0 if res.get("success") else 1

    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"success": False, "error": str(exc)}))
        raise SystemExit(1)
