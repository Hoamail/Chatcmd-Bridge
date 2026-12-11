#!/usr/bin/env python3
"""
ChatCMD Bridge — Linux X11 CUA Driver (MCP over stdio).

Implements JSON-RPC 2.0 / MCP stdio protocol compatible with server/cua.mjs:
  - initialize / notifications/initialized / ping
  - tools/list (with readOnlyHint, risk class, full JSON inputSchema)
  - tools/call (returns native MCP image blocks + structured JSON metadata)

Uses native X11 (python-xlib XTest), Gdk/Gtk 3.0, Pillow (PIL), wmctrl,
xrandr, and AT-SPI2 (pyatspi) so it works out of the box with zero extra
dependencies, while supporting Vietnamese/Unicode typing via clipboard paste.
"""

import base64
import io
import json
import os
import re
import shlex
import subprocess
import sys
import time
import traceback
from typing import Any, Dict, List, Optional, Tuple

# Ensure DISPLAY is set for X11
if not os.environ.get("DISPLAY"):
    os.environ["DISPLAY"] = ":0"

from PIL import Image, ImageDraw
from Xlib import X, XK, display as xdisplay
from Xlib.ext import xtest

GTK_AVAILABLE = False
try:
    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gdk, Gtk
    Gtk.init([])
    GTK_AVAILABLE = True
except Exception as exc:
    sys.stderr.write(f"[cua-linux] GTK/Gdk init warning: {exc}\n")

ATSPI_AVAILABLE = False
try:
    import pyatspi
    ATSPI_AVAILABLE = True
except Exception:
    ATSPI_AVAILABLE = False


# ---------------------------------------------------------------------------
# X11 Display & Low-level Helpers
# ---------------------------------------------------------------------------

_XDISP = None


def get_display() -> xdisplay.Display:
    global _XDISP
    if _XDISP is None:
        _XDISP = xdisplay.Display()
    return _XDISP


def get_screen_size() -> Tuple[int, int]:
    d = get_display()
    s = d.screen()
    return int(s.width_in_pixels), int(s.height_in_pixels)


def get_cursor_pos() -> Tuple[int, int]:
    d = get_display()
    qp = d.screen().root.query_pointer()
    return int(qp.root_x), int(qp.root_y)


def resolve_coords(args: Dict[str, Any], prefix: str = "") -> Tuple[int, int]:
    """Resolve pixel (x, y) or normalized 0..1000 (norm_x, norm_y)."""
    sw, sh = get_screen_size()
    kx = f"{prefix}x"
    ky = f"{prefix}y"
    knx = f"{prefix}norm_x"
    kny = f"{prefix}norm_y"
    if knx in args and kny in args and args[knx] is not None and args[kny] is not None:
        x = int(round(float(args[knx]) * sw / 1000.0))
        y = int(round(float(args[kny]) * sh / 1000.0))
    elif kx in args and ky in args and args[kx] is not None and args[ky] is not None:
        x = int(round(float(args[kx])))
        y = int(round(float(args[ky])))
    else:
        return get_cursor_pos()
    x = max(0, min(sw - 1, x))
    y = max(0, min(sh - 1, y))
    return x, y


def pump_gtk(duration_sec: float = 0.05) -> None:
    if not GTK_AVAILABLE:
        time.sleep(duration_sec)
        return
    deadline = time.monotonic() + duration_sec
    while time.monotonic() < deadline:
        while Gtk.events_pending():
            Gtk.main_iteration_do(False)
        time.sleep(0.005)


def clipboard_get_text() -> str:
    if GTK_AVAILABLE:
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
        pump_gtk(0.02)
        text = cb.wait_for_text()
        return text if text is not None else ""
    for cmd in (["xclip", "-o", "-selection", "clipboard"], ["xsel", "-ob"]):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
            if r.returncode == 0:
                return r.stdout
        except Exception:
            pass
    return ""


def clipboard_set_text(text: str) -> None:
    if GTK_AVAILABLE:
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
        cb.set_text(text, -1)
        cb.store()
        pump_gtk(0.04)
        return
    for cmd in (["xclip", "-i", "-selection", "clipboard"], ["xsel", "-ib"]):
        try:
            p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
            p.communicate(input=text.encode("utf-8"), timeout=3)
            if p.returncode == 0:
                return
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Screenshot Capture
# ---------------------------------------------------------------------------

def capture_pil_image(region: Optional[Dict[str, int]] = None) -> Tuple[Image.Image, Dict[str, int]]:
    sw, sh = get_screen_size()
    if region:
        rx = max(0, min(sw - 1, int(region.get("x", 0))))
        ry = max(0, min(sh - 1, int(region.get("y", 0))))
        rw = max(1, min(sw - rx, int(region.get("width", sw - rx))))
        rh = max(1, min(sh - ry, int(region.get("height", sh - ry))))
    else:
        rx, ry, rw, rh = 0, 0, sw, sh

    img = None
    if GTK_AVAILABLE:
        try:
            root = Gdk.get_default_root_window()
            pb = Gdk.pixbuf_get_from_window(root, rx, ry, rw, rh)
            if pb is not None:
                mode = "RGBA" if pb.get_has_alpha() else "RGB"
                img = Image.frombytes(
                    mode,
                    (pb.get_width(), pb.get_height()),
                    pb.get_pixels(),
                    "raw",
                    mode,
                    pb.get_rowstride(),
                )
                if mode == "RGBA":
                    img = img.convert("RGB")
        except Exception as exc:
            sys.stderr.write(f"[cua-linux] Gdk screenshot fallback: {exc}\n")

    if img is None:
        from PIL import ImageGrab
        img = ImageGrab.grab(bbox=(rx, ry, rx + rw, ry + rh)).convert("RGB")

    return img, {"x": rx, "y": ry, "width": rw, "height": rh}


def annotate_image(
    img: Image.Image,
    region: Dict[str, int],
    show_cursor: bool = True,
    show_grid: bool = False,
) -> Image.Image:
    if not show_cursor and not show_grid:
        return img
    out = img.copy()
    draw = ImageDraw.Draw(out)
    rx, ry, rw, rh = region["x"], region["y"], region["width"], region["height"]

    if show_grid:
        step = 200
        start_x = ((rx + step - 1) // step) * step
        start_y = ((ry + step - 1) // step) * step
        for gx in range(start_x, rx + rw, step):
            lx = gx - rx
            draw.line([(lx, 0), (lx, rh)], fill=(0, 200, 255), width=1)
            draw.rectangle([(lx + 2, 2), (lx + 42, 16)], fill=(0, 0, 0))
            draw.text((lx + 4, 3), str(gx), fill=(0, 255, 255))
        for gy in range(start_y, ry + rh, step):
            ly = gy - ry
            draw.line([(0, ly), (rw, ly)], fill=(0, 200, 255), width=1)
            draw.rectangle([(2, ly + 2), (42, ly + 16)], fill=(0, 0, 0))
            draw.text((4, ly + 3), str(gy), fill=(0, 255, 255))

    if show_cursor:
        cx, cy = get_cursor_pos()
        if rx <= cx < rx + rw and ry <= cy < ry + rh:
            lx, ly = cx - rx, cy - ry
            r = 10
            draw.ellipse([(lx - r, ly - r), (lx + r, ly + r)], outline=(255, 40, 40), width=2)
            draw.line([(lx - r - 4, ly), (lx + r + 4, ly)], fill=(255, 40, 40), width=2)
            draw.line([(lx, ly - r - 4), (lx, ly + r + 4)], fill=(255, 40, 40), width=2)

    return out


def take_screenshot_blocks(args: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    sw, sh = get_screen_size()
    cx, cy = get_cursor_pos()
    region = args.get("region")

    if not region and args.get("active_only"):
        aw = get_active_window_info()
        if aw and aw.get("width", 0) > 10 and aw.get("height", 0) > 10:
            region = {
                "x": aw["x"],
                "y": aw["y"],
                "width": aw["width"],
                "height": aw["height"],
            }
    elif not region and args.get("window_id"):
        wid_norm = normalize_wid(args["window_id"])
        for w in list_windows_data():
            if w["id"] == wid_norm:
                region = {"x": w["x"], "y": w["y"], "width": w["width"], "height": w["height"]}
                break

    img, cap_region = capture_pil_image(region)
    show_cursor = args.get("show_cursor", True)
    show_grid = args.get("show_grid", False)
    img = annotate_image(img, cap_region, show_cursor=show_cursor, show_grid=show_grid)

    max_width = int(args.get("max_width", 1280))
    if max_width > 0 and img.width > max_width:
        scale = max_width / float(img.width)
        new_h = max(1, int(round(img.height * scale)))
        img = img.resize((max_width, new_h), Image.Resampling.LANCZOS)

    fmt = str(args.get("format", "jpeg")).lower()
    buf = io.BytesIO()
    if fmt == "png":
        img.save(buf, format="PNG", optimize=True)
        mime = "image/png"
    else:
        quality = max(30, min(95, int(args.get("quality", 82))))
        img.save(buf, format="JPEG", quality=quality, optimize=True)
        mime = "image/jpeg"

    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    meta = {
        "screen": {"width": sw, "height": sh},
        "captured_region": cap_region,
        "image": {"width": img.width, "height": img.height, "mimeType": mime, "bytes": len(buf.getvalue())},
        "cursor": {"x": cx, "y": cy},
        "coordinate_note": (
            f"All mouse coordinates (x, y) use REAL screen pixels (0..{sw - 1}, 0..{sh - 1}), "
            "OR normalized norm_x/norm_y (0..1000)."
        ),
    }
    content = [
        {"type": "image", "data": b64, "mimeType": mime},
        {"type": "text", "text": json.dumps(meta, ensure_ascii=False)},
    ]
    return content, meta


# ---------------------------------------------------------------------------
# Window Management (wmctrl + xprop)
# ---------------------------------------------------------------------------

def normalize_wid(wid: Any) -> str:
    s = str(wid).strip().lower()
    if s.startswith("0x"):
        return f"0x{int(s, 16):08x}"
    try:
        return f"0x{int(s):08x}"
    except Exception:
        return s


def get_active_window_id() -> Optional[str]:
    try:
        r = subprocess.run(
            ["xprop", "-root", "_NET_ACTIVE_WINDOW"],
            capture_output=True,
            text=True,
            timeout=2,
        )
        m = re.search(r"0x[0-9a-fA-F]+", r.stdout)
        if m:
            val = int(m.group(0), 16)
            if val != 0:
                return f"0x{val:08x}"
    except Exception:
        pass
    return None


def list_windows_data() -> List[Dict[str, Any]]:
    active_id = get_active_window_id()
    windows: List[Dict[str, Any]] = []
    try:
        r = subprocess.run(
            ["wmctrl", "-lpGx"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        for line in r.stdout.splitlines():
            parts = line.split(None, 8)
            if len(parts) < 9:
                continue
            wid = normalize_wid(parts[0])
            desktop = int(parts[1])
            pid = int(parts[2])
            x, y, w, h = int(parts[3]), int(parts[4]), int(parts[5]), int(parts[6])
            wm_class = parts[7]
            # parts[8] has "<host> <title>"
            host_and_title = parts[8].split(None, 1)
            title = host_and_title[1] if len(host_and_title) > 1 else host_and_title[0]
            windows.append(
                {
                    "id": wid,
                    "title": title,
                    "wm_class": wm_class,
                    "pid": pid,
                    "desktop": desktop,
                    "x": x,
                    "y": y,
                    "width": w,
                    "height": h,
                    "is_active": wid == active_id,
                }
            )
    except Exception as exc:
        sys.stderr.write(f"[cua-linux] wmctrl error: {exc}\n")
    return windows


def get_active_window_info() -> Optional[Dict[str, Any]]:
    for w in list_windows_data():
        if w["is_active"]:
            return w
    return None


def get_monitors_info() -> List[Dict[str, Any]]:
    monitors = []
    try:
        r = subprocess.run(["xrandr", "--current"], capture_output=True, text=True, timeout=3)
        for line in r.stdout.splitlines():
            m = re.match(r"^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)", line)
            if m:
                monitors.append(
                    {
                        "name": m.group(1),
                        "primary": bool(m.group(2)),
                        "width": int(m.group(3)),
                        "height": int(m.group(4)),
                        "x": int(m.group(5)),
                        "y": int(m.group(6)),
                    }
                )
    except Exception:
        pass
    return monitors


# ---------------------------------------------------------------------------
# Accessibility Tree (AT-SPI2)
# ---------------------------------------------------------------------------

INTERACTIVE_ROLES = {
    "push button", "toggle button", "radio button", "check box", "menu item",
    "check menu item", "radio menu item", "menu", "menu bar", "combo box",
    "text", "password text", "entry", "spin button", "slider", "page tab",
    "link", "tree item", "table cell", "list item", "icon", "tool bar",
}


def inspect_a11y_tree(args: Dict[str, Any]) -> Dict[str, Any]:
    if not ATSPI_AVAILABLE:
        return {"available": False, "error": "pyatspi not installed", "nodes": []}

    app_filter = str(args.get("app_name") or "").strip().lower()
    pid_filter = args.get("pid")
    max_depth = max(1, min(14, int(args.get("max_depth", 8))))
    max_nodes = max(10, min(400, int(args.get("max_nodes", 150))))
    interactive_only = bool(args.get("interactive_only", True))

    if not app_filter and pid_filter is None:
        aw = get_active_window_info()
        if aw:
            pid_filter = aw.get("pid")

    desktop = pyatspi.Registry.getDesktop(0)
    nodes: List[Dict[str, Any]] = []
    matched_apps: List[str] = []

    def walk(acc: Any, depth: int) -> None:
        if len(nodes) >= max_nodes or depth > max_depth or acc is None:
            return
        try:
            role = acc.getRoleName()
            name = (acc.name or "").strip()
            states = set()
            try:
                st = acc.getState()
                for s_name, s_const in (
                    ("visible", pyatspi.STATE_VISIBLE),
                    ("showing", pyatspi.STATE_SHOWING),
                    ("focused", pyatspi.STATE_FOCUSED),
                    ("enabled", pyatspi.STATE_ENABLED),
                    ("editable", pyatspi.STATE_EDITABLE),
                    ("checked", pyatspi.STATE_CHECKED),
                    ("selected", pyatspi.STATE_SELECTED),
                ):
                    if st.contains(s_const):
                        states.add(s_name)
            except Exception:
                pass

            if "showing" not in states and depth > 1:
                return

            bbox = None
            try:
                comp = acc.queryComponent()
                ext = comp.getExtents(pyatspi.DESKTOP_COORDS)
                if ext.width > 0 and ext.height > 0:
                    bbox = {
                        "x": int(ext.x),
                        "y": int(ext.y),
                        "width": int(ext.width),
                        "height": int(ext.height),
                        "cx": int(ext.x + ext.width // 2),
                        "cy": int(ext.y + ext.height // 2),
                    }
            except Exception:
                pass

            include = False
            if interactive_only:
                if role in INTERACTIVE_ROLES and bbox is not None and (name or role in ("text", "entry", "password text", "combo box")):
                    include = True
            else:
                if bbox is not None and (name or role in INTERACTIVE_ROLES):
                    include = True

            if include:
                item: Dict[str, Any] = {
                    "role": role,
                    "name": name[:120],
                    "cx": bbox["cx"],
                    "cy": bbox["cy"],
                    "bbox": [bbox["x"], bbox["y"], bbox["width"], bbox["height"]],
                }
                if "focused" in states:
                    item["focused"] = True
                if "checked" in states:
                    item["checked"] = True
                nodes.append(item)

            try:
                n_children = min(acc.childCount, 80)
                for i in range(n_children):
                    if len(nodes) >= max_nodes:
                        break
                    walk(acc.getChildAtIndex(i), depth + 1)
            except Exception:
                pass
        except Exception:
            return

    for i in range(desktop.childCount):
        if len(nodes) >= max_nodes:
            break
        try:
            app = desktop.getChildAtIndex(i)
            if app is None:
                continue
            aname = (app.name or "").strip()
            apid = None
            try:
                apid = app.get_process_id()
            except Exception:
                pass
            if pid_filter is not None and apid != int(pid_filter):
                continue
            if app_filter and app_filter not in aname.lower():
                continue
            matched_apps.append(aname)
            walk(app, 0)
        except Exception:
            continue

    return {
        "available": True,
        "matched_apps": matched_apps,
        "count": len(nodes),
        "truncated": len(nodes) >= max_nodes,
        "nodes": nodes,
    }


# ---------------------------------------------------------------------------
# Mouse & Keyboard Actions (Xlib XTest)
# ---------------------------------------------------------------------------

BUTTON_MAP = {"left": 1, "middle": 2, "right": 3}

KEY_ALIASES = {
    "ctrl": "Control_L",
    "control": "Control_L",
    "control_l": "Control_L",
    "control_r": "Control_R",
    "alt": "Alt_L",
    "alt_l": "Alt_L",
    "alt_r": "Alt_R",
    "shift": "Shift_L",
    "shift_l": "Shift_L",
    "shift_r": "Shift_R",
    "super": "Super_L",
    "meta": "Super_L",
    "win": "Super_L",
    "cmd": "Super_L",
    "enter": "Return",
    "return": "Return",
    "esc": "Escape",
    "escape": "Escape",
    "tab": "Tab",
    "backspace": "BackSpace",
    "bs": "BackSpace",
    "delete": "Delete",
    "del": "Delete",
    "insert": "Insert",
    "ins": "Insert",
    "space": "space",
    "up": "Up",
    "down": "Down",
    "left": "Left",
    "right": "Right",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "page_up": "Page_Up",
    "pgup": "Page_Up",
    "pagedown": "Page_Down",
    "page_down": "Page_Down",
    "pgdn": "Page_Down",
    "capslock": "Caps_Lock",
    "print": "Print",
    "menu": "Menu",
}

CHAR_KEYSYM_MAP = {
    " ": "space",
    "\n": "Return",
    "\t": "Tab",
    "!": "exclam",
    '"': "quotedbl",
    "#": "numbersign",
    "$": "dollar",
    "%": "percent",
    "&": "ampersand",
    "'": "apostrophe",
    "(": "parenleft",
    ")": "parenright",
    "*": "asterisk",
    "+": "plus",
    ",": "comma",
    "-": "minus",
    ".": "period",
    "/": "slash",
    ":": "colon",
    ";": "semicolon",
    "<": "less",
    "=": "equal",
    ">": "greater",
    "?": "question",
    "@": "at",
    "[": "bracketleft",
    "\\": "backslash",
    "]": "bracketright",
    "^": "asciicircum",
    "_": "underscore",
    "`": "grave",
    "{": "braceleft",
    "|": "bar",
    "}": "braceright",
    "~": "asciitilde",
}

SHIFT_CHARS = set('~!@#$%^&*()_+{}|:"<>?ABCDEFGHIJKLMNOPQRSTUVWXYZ')


def keyname_to_keycode(name: str) -> Tuple[int, bool]:
    """Return (keycode, needs_shift) for a key name or single character."""
    d = get_display()
    raw = name.strip()
    low = raw.lower()

    if low in KEY_ALIASES:
        ks_name = KEY_ALIASES[low]
        ks = XK.string_to_keysym(ks_name)
        kc = d.keysym_to_keycode(ks)
        return kc, False

    if re.fullmatch(r"f([1-9]|1[0-2])", low):
        ks = XK.string_to_keysym(low.upper())
        return d.keysym_to_keycode(ks), False

    if len(raw) == 1:
        needs_shift = raw in SHIFT_CHARS
        ks_name = CHAR_KEYSYM_MAP.get(raw, raw)
        ks = XK.string_to_keysym(ks_name)
        if ks == 0:
            ks = XK.string_to_keysym(raw.lower())
        kc = d.keysym_to_keycode(ks)
        return kc, needs_shift

    ks = XK.string_to_keysym(raw)
    if ks == 0:
        raise ValueError(f"Unknown key name: {name!r}")
    return d.keysym_to_keycode(ks), False


def x_move(x: int, y: int, duration_ms: int = 0) -> None:
    d = get_display()
    if duration_ms > 0:
        sx, sy = get_cursor_pos()
        steps = max(2, min(60, duration_ms // 15))
        for i in range(1, steps + 1):
            t = i / float(steps)
            ix = int(round(sx + (x - sx) * t))
            iy = int(round(sy + (y - sy) * t))
            xtest.fake_input(d, X.MotionNotify, x=ix, y=iy)
            d.sync()
            time.sleep(duration_ms / 1000.0 / steps)
    else:
        xtest.fake_input(d, X.MotionNotify, x=x, y=y)
        d.sync()


def x_key_combo(combo: str, repeat: int = 1, delay_ms: int = 40) -> None:
    d = get_display()
    parts = [p.strip() for p in combo.split("+") if p.strip()]
    if not parts:
        raise ValueError("Empty key combo")

    mod_codes: List[int] = []
    for p in parts[:-1]:
        kc, _ = keyname_to_keycode(p)
        if kc == 0:
            raise ValueError(f"Unmapped modifier key: {p!r}")
        mod_codes.append(kc)

    main_kc, needs_shift = keyname_to_keycode(parts[-1])
    if main_kc == 0:
        raise ValueError(f"Unmapped key: {parts[-1]!r}")

    shift_kc = d.keysym_to_keycode(XK.string_to_keysym("Shift_L"))
    if needs_shift and shift_kc not in mod_codes:
        mod_codes.append(shift_kc)

    for _ in range(max(1, min(50, repeat))):
        for mc in mod_codes:
            xtest.fake_input(d, X.KeyPress, detail=mc)
        xtest.fake_input(d, X.KeyPress, detail=main_kc)
        d.sync()
        time.sleep(0.015)
        xtest.fake_input(d, X.KeyRelease, detail=main_kc)
        for mc in reversed(mod_codes):
            xtest.fake_input(d, X.KeyRelease, detail=mc)
        d.sync()
        if repeat > 1:
            time.sleep(max(5, delay_ms) / 1000.0)


def x_click(
    x: int,
    y: int,
    button: str = "left",
    clicks: int = 1,
    modifiers: Optional[List[str]] = None,
) -> None:
    d = get_display()
    btn = BUTTON_MAP.get(button.lower(), 1)
    x_move(x, y)
    time.sleep(0.02)

    mod_codes: List[int] = []
    for m in modifiers or []:
        kc, _ = keyname_to_keycode(m)
        if kc:
            mod_codes.append(kc)

    for mc in mod_codes:
        xtest.fake_input(d, X.KeyPress, detail=mc)
    d.sync()

    for i in range(max(1, min(3, clicks))):
        xtest.fake_input(d, X.ButtonPress, detail=btn)
        d.sync()
        time.sleep(0.02)
        xtest.fake_input(d, X.ButtonRelease, detail=btn)
        d.sync()
        if i + 1 < clicks:
            time.sleep(0.06)

    for mc in reversed(mod_codes):
        xtest.fake_input(d, X.KeyRelease, detail=mc)
    d.sync()


def x_drag(sx: int, sy: int, ex: int, ey: int, button: str = "left", duration_ms: int = 250) -> None:
    d = get_display()
    btn = BUTTON_MAP.get(button.lower(), 1)
    x_move(sx, sy)
    time.sleep(0.03)
    xtest.fake_input(d, X.ButtonPress, detail=btn)
    d.sync()
    time.sleep(0.03)
    x_move(ex, ey, duration_ms=max(60, duration_ms))
    time.sleep(0.03)
    xtest.fake_input(d, X.ButtonRelease, detail=btn)
    d.sync()


def x_scroll(x: Optional[int], y: Optional[int], dy: int = 0, dx: int = 0) -> None:
    d = get_display()
    if x is not None and y is not None:
        x_move(x, y)
        time.sleep(0.02)

    # dy > 0 scrolls UP (button 4), dy < 0 scrolls DOWN (button 5)
    if dy != 0:
        btn = 4 if dy > 0 else 5
        for _ in range(min(50, abs(dy))):
            xtest.fake_input(d, X.ButtonPress, detail=btn)
            xtest.fake_input(d, X.ButtonRelease, detail=btn)
            d.sync()
            time.sleep(0.015)

    # dx < 0 scrolls LEFT (button 6), dx > 0 scrolls RIGHT (button 7)
    if dx != 0:
        btn = 6 if dx < 0 else 7
        for _ in range(min(50, abs(dx))):
            xtest.fake_input(d, X.ButtonPress, detail=btn)
            xtest.fake_input(d, X.ButtonRelease, detail=btn)
            d.sync()
            time.sleep(0.015)


def x_type_text(text: str, use_clipboard: Optional[bool] = None, terminal: bool = False, interval_ms: int = 8) -> str:
    is_ascii = all(32 <= ord(ch) <= 126 or ch in "\n\t" for ch in text)
    if use_clipboard is None:
        use_clipboard = (not is_ascii) or ("\n" in text) or (len(text) > 40)

    if use_clipboard:
        prev = clipboard_get_text()
        clipboard_set_text(text)
        pump_gtk(0.05)
        x_key_combo("ctrl+shift+v" if terminal else "ctrl+v")
        # Keep serving clipboard selection while the target app reads it
        pump_gtk(0.20)
        if prev:
            clipboard_set_text(prev)
        return "clipboard_paste"

    d = get_display()
    shift_kc = d.keysym_to_keycode(XK.string_to_keysym("Shift_L"))
    delay = max(0, min(100, interval_ms)) / 1000.0
    for ch in text:
        kc, needs_shift = keyname_to_keycode(ch)
        if kc == 0:
            continue
        if needs_shift:
            xtest.fake_input(d, X.KeyPress, detail=shift_kc)
        xtest.fake_input(d, X.KeyPress, detail=kc)
        xtest.fake_input(d, X.KeyRelease, detail=kc)
        if needs_shift:
            xtest.fake_input(d, X.KeyRelease, detail=shift_kc)
        d.sync()
        if delay > 0:
            time.sleep(delay)
    return "xtest_keys"


# ---------------------------------------------------------------------------
# Window Actions & App Launch
# ---------------------------------------------------------------------------

def perform_window_action(args: Dict[str, Any]) -> Dict[str, Any]:
    action = str(args.get("action", "focus")).lower()
    wid = args.get("window_id")
    title_sub = str(args.get("title_contains") or "").strip().lower()

    target = None
    windows = list_windows_data()
    if wid:
        wn = normalize_wid(wid)
        for w in windows:
            if w["id"] == wn:
                target = w
                break
    elif title_sub:
        for w in windows:
            if title_sub in w["title"].lower() or title_sub in w["wm_class"].lower():
                target = w
                break

    if not target:
        raise ValueError(f"Window not found (window_id={wid!r}, title_contains={title_sub!r})")

    tid = target["id"]
    if action in ("focus", "activate"):
        subprocess.run(["wmctrl", "-ia", tid], check=True, timeout=3)
    elif action == "close":
        subprocess.run(["wmctrl", "-ic", tid], check=True, timeout=3)
    elif action == "maximize":
        subprocess.run(["wmctrl", "-ir", tid, "-b", "add,maximized_vert,maximized_horz"], check=True, timeout=3)
    elif action == "unmaximize":
        subprocess.run(["wmctrl", "-ir", tid, "-b", "remove,maximized_vert,maximized_horz"], check=True, timeout=3)
    elif action == "minimize":
        subprocess.run(["wmctrl", "-ir", tid, "-b", "add,hidden"], check=True, timeout=3)
    elif action == "move_resize":
        x = int(args.get("x", target["x"]))
        y = int(args.get("y", target["y"]))
        w = int(args.get("width", target["width"]))
        h = int(args.get("height", target["height"]))
        subprocess.run(["wmctrl", "-ir", tid, "-b", "remove,maximized_vert,maximized_horz"], timeout=3)
        subprocess.run(["wmctrl", "-ir", tid, "-e", f"0,{x},{y},{w},{h}"], check=True, timeout=3)
    else:
        raise ValueError(f"Unsupported window action: {action!r}")

    return {"ok": True, "action": action, "window": target}


def launch_app(args: Dict[str, Any]) -> Dict[str, Any]:
    cmd = str(args.get("command") or "").strip()
    url = str(args.get("url") or "").strip()
    if url:
        argv = ["xdg-open", url]
    elif cmd:
        argv = shlex.split(cmd)
    else:
        raise ValueError("Provide either 'command' or 'url'")

    proc = subprocess.Popen(
        argv,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    return {"ok": True, "pid": proc.pid, "argv": argv}


# ---------------------------------------------------------------------------
# Tool Definitions (MCP Schema)
# ---------------------------------------------------------------------------

TOOLS: List[Dict[str, Any]] = [
    {
        "name": "desktop_info",
        "description": "Get screen resolution, monitor layout, current mouse coordinates, and active window details.",
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "read_only"},
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "screenshot",
        "description": (
            "Capture a screenshot of the full desktop, active window, specific window_id, or cropped region. "
            "Returns a native image plus exact screen dimensions and cursor position."
        ),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "read_only"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "active_only": {"type": "boolean", "description": "Capture only the active window."},
                "window_id": {"type": "string", "description": "Capture only this window ID (hex from window_list)."},
                "region": {
                    "type": "object",
                    "description": "Optional crop rectangle in real screen pixels.",
                    "properties": {
                        "x": {"type": "integer"},
                        "y": {"type": "integer"},
                        "width": {"type": "integer"},
                        "height": {"type": "integer"},
                    },
                    "required": ["x", "y", "width", "height"],
                },
                "max_width": {"type": "integer", "description": "Downscale width for faster transfer (default 1280; 0 = native)."},
                "format": {"type": "string", "enum": ["jpeg", "png"], "description": "Image format (default jpeg)."},
                "quality": {"type": "integer", "description": "JPEG quality 30..95 (default 82)."},
                "show_cursor": {"type": "boolean", "description": "Draw red crosshair at current mouse position (default true)."},
                "show_grid": {"type": "boolean", "description": "Overlay 200px screen-coordinate grid (default false)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "window_list",
        "description": "List all open desktop windows with IDs, titles, app classes, PIDs, geometries, and active state.",
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "read_only"},
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "a11y_tree",
        "description": (
            "Inspect the Linux AT-SPI2 Accessibility Tree of the active window (or specified app_name/pid) "
            "to get exact UI element roles, names, and clickable center coordinates (cx, cy)."
        ),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "read_only"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "app_name": {"type": "string", "description": "Substring of application name to inspect."},
                "pid": {"type": "integer", "description": "Process ID to inspect (defaults to active window)."},
                "interactive_only": {"type": "boolean", "description": "Return only interactive controls (default true)."},
                "max_depth": {"type": "integer", "description": "Max tree depth 1..14 (default 8)."},
                "max_nodes": {"type": "integer", "description": "Max returned nodes 10..400 (default 150)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "clipboard_get",
        "description": "Read the current text contents of the X11 clipboard.",
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "read_only"},
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "mouse_move",
        "description": "Move the mouse cursor to screen pixel (x, y) or normalized 0..1000 (norm_x, norm_y).",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": True},
        "risk": {"class": "low"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "number"},
                "y": {"type": "number"},
                "norm_x": {"type": "number"},
                "norm_y": {"type": "number"},
                "duration_ms": {"type": "integer", "description": "Optional smooth move duration in ms."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "mouse_click",
        "description": "Click the mouse at (x, y) or (norm_x, norm_y), or at current position if omitted.",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "medium"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "number"},
                "y": {"type": "number"},
                "norm_x": {"type": "number"},
                "norm_y": {"type": "number"},
                "button": {"type": "string", "enum": ["left", "right", "middle"]},
                "clicks": {"type": "integer", "minimum": 1, "maximum": 3},
                "modifiers": {"type": "array", "items": {"type": "string"}},
                "screenshot_after": {"type": "boolean", "description": "Optionally return a screenshot after clicking."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "mouse_drag",
        "description": "Drag from (start_x, start_y) to (end_x, end_y) (or normalized start_norm_x/y to end_norm_x/y).",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "medium"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "start_x": {"type": "number"},
                "start_y": {"type": "number"},
                "end_x": {"type": "number"},
                "end_y": {"type": "number"},
                "start_norm_x": {"type": "number"},
                "start_norm_y": {"type": "number"},
                "end_norm_x": {"type": "number"},
                "end_norm_y": {"type": "number"},
                "button": {"type": "string", "enum": ["left", "right", "middle"]},
                "duration_ms": {"type": "integer"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "mouse_scroll",
        "description": "Scroll vertically (dy > 0 up, dy < 0 down) and/or horizontally (dx) at optional (x, y).",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": True},
        "risk": {"class": "low"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "number"},
                "y": {"type": "number"},
                "norm_x": {"type": "number"},
                "norm_y": {"type": "number"},
                "dy": {"type": "integer", "description": "Vertical scroll ticks (+up, -down)."},
                "dx": {"type": "integer", "description": "Horizontal scroll ticks (+right, -left)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "keyboard_type",
        "description": "Type text into the focused window. Automatically uses safe clipboard paste for Vietnamese/Unicode or long text.",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "medium"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "use_clipboard": {"type": "boolean", "description": "Force clipboard paste (auto for Unicode/long text)."},
                "terminal": {"type": "boolean", "description": "Use Ctrl+Shift+V when pasting into a terminal."},
                "press_enter": {"type": "boolean", "description": "Press Return after typing."},
                "interval_ms": {"type": "integer", "description": "Delay between keys for direct typing (default 8)."},
            },
            "required": ["text"],
            "additionalProperties": False,
        },
    },
    {
        "name": "keyboard_key",
        "description": "Press a key or hotkey combo (e.g. 'Return', 'Escape', 'ctrl+c', 'ctrl+l', 'alt+Tab', 'ctrl+shift+t', 'F5').",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "medium"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "key": {"type": "string", "description": "Key or '+'-separated hotkey combo."},
                "repeat": {"type": "integer", "minimum": 1, "maximum": 50},
                "delay_ms": {"type": "integer"},
            },
            "required": ["key"],
            "additionalProperties": False,
        },
    },
    {
        "name": "clipboard_set",
        "description": "Set the X11 clipboard to the given text.",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "low"},
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
            "additionalProperties": False,
        },
    },
    {
        "name": "window_action",
        "description": "Focus, minimize, maximize, unmaximize, close, or move/resize a window by window_id or title_contains.",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "medium"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["focus", "activate", "minimize", "maximize", "unmaximize", "close", "move_resize"]},
                "window_id": {"type": "string"},
                "title_contains": {"type": "string"},
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "width": {"type": "integer"},
                "height": {"type": "integer"},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "app_launch",
        "description": "Launch an application command or open a URL/file detached in the desktop session.",
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "high"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "Command line to launch (e.g. 'microsoft-edge', 'code')."},
                "url": {"type": "string", "description": "URL or file path to open via xdg-open."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "wait",
        "description": "Wait for ms milliseconds (up to 30000), optionally taking a screenshot afterwards.",
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
        "risk": {"class": "low"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "ms": {"type": "integer", "minimum": 10, "maximum": 30000},
                "screenshot_after": {"type": "boolean"},
            },
            "required": ["ms"],
            "additionalProperties": False,
        },
    },
    {
        "name": "run_steps",
        "description": (
            "Execute a batch of actions in a single call for fast, smooth multi-step UI automation. "
            "Each step is {op: 'mouse_click'|'mouse_move'|'mouse_drag'|'mouse_scroll'|'keyboard_type'|'keyboard_key'|'window_action'|'wait', ...params}. "
            "Set screenshot_after=true (default) to capture the resulting screen."
        ),
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
        "risk": {"class": "medium"},
        "inputSchema": {
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {"op": {"type": "string"}},
                        "required": ["op"],
                    },
                    "minItems": 1,
                    "maxItems": 30,
                },
                "screenshot_after": {"type": "boolean", "description": "Return a screenshot after finishing all steps (default true)."},
                "screenshot_options": {"type": "object"},
            },
            "required": ["steps"],
            "additionalProperties": False,
        },
    },
]


# ---------------------------------------------------------------------------
# Tool Dispatcher
# ---------------------------------------------------------------------------

def json_result(data: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}],
        "structuredContent": data,
        "isError": False,
    }


def dispatch_tool(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    if name == "desktop_info":
        sw, sh = get_screen_size()
        cx, cy = get_cursor_pos()
        return json_result(
            {
                "display": os.environ.get("DISPLAY", ":0"),
                "screen": {"width": sw, "height": sh},
                "monitors": get_monitors_info(),
                "cursor": {"x": cx, "y": cy},
                "active_window": get_active_window_info(),
                "capabilities": {"gtk": GTK_AVAILABLE, "atspi": ATSPI_AVAILABLE},
            }
        )

    if name == "screenshot":
        content, meta = take_screenshot_blocks(args)
        return {"content": content, "structuredContent": meta, "isError": False}

    if name == "window_list":
        wins = list_windows_data()
        return json_result({"count": len(wins), "windows": wins})

    if name == "a11y_tree":
        return json_result(inspect_a11y_tree(args))

    if name == "clipboard_get":
        return json_result({"text": clipboard_get_text()})

    if name == "mouse_move":
        x, y = resolve_coords(args)
        x_move(x, y, duration_ms=int(args.get("duration_ms", 0)))
        return json_result({"ok": True, "x": x, "y": y})

    if name == "mouse_click":
        x, y = resolve_coords(args)
        x_click(
            x,
            y,
            button=str(args.get("button", "left")),
            clicks=int(args.get("clicks", 1)),
            modifiers=args.get("modifiers"),
        )
        if args.get("screenshot_after"):
            time.sleep(0.15)
            content, meta = take_screenshot_blocks({})
            meta["clicked"] = {"x": x, "y": y}
            return {"content": content, "structuredContent": meta, "isError": False}
        return json_result({"ok": True, "x": x, "y": y})

    if name == "mouse_drag":
        sx, sy = resolve_coords(args, prefix="start_")
        ex, ey = resolve_coords(args, prefix="end_")
        x_drag(
            sx,
            sy,
            ex,
            ey,
            button=str(args.get("button", "left")),
            duration_ms=int(args.get("duration_ms", 250)),
        )
        return json_result({"ok": True, "start": [sx, sy], "end": [ex, ey]})

    if name == "mouse_scroll":
        has_pos = any(k in args for k in ("x", "y", "norm_x", "norm_y"))
        x, y = resolve_coords(args) if has_pos else (None, None)
        dy = int(args.get("dy", 0))
        dx = int(args.get("dx", 0))
        x_scroll(x, y, dy=dy, dx=dx)
        return json_result({"ok": True, "dy": dy, "dx": dx})

    if name == "keyboard_type":
        text = str(args.get("text", ""))
        mode = x_type_text(
            text,
            use_clipboard=args.get("use_clipboard"),
            terminal=bool(args.get("terminal", False)),
            interval_ms=int(args.get("interval_ms", 8)),
        )
        if args.get("press_enter"):
            time.sleep(0.03)
            x_key_combo("Return")
        return json_result({"ok": True, "length": len(text), "mode": mode})

    if name == "keyboard_key":
        key = str(args.get("key", ""))
        x_key_combo(key, repeat=int(args.get("repeat", 1)), delay_ms=int(args.get("delay_ms", 40)))
        return json_result({"ok": True, "key": key})

    if name == "clipboard_set":
        clipboard_set_text(str(args.get("text", "")))
        return json_result({"ok": True})

    if name == "window_action":
        return json_result(perform_window_action(args))

    if name == "app_launch":
        return json_result(launch_app(args))

    if name == "wait":
        ms = max(10, min(30000, int(args.get("ms", 500))))
        pump_gtk(ms / 1000.0)
        if args.get("screenshot_after"):
            content, meta = take_screenshot_blocks({})
            meta["waited_ms"] = ms
            return {"content": content, "structuredContent": meta, "isError": False}
        return json_result({"ok": True, "waited_ms": ms})

    if name == "run_steps":
        steps = args.get("steps") or []
        results = []
        for idx, step in enumerate(steps):
            op = str(step.get("op", ""))
            if op == "run_steps":
                raise ValueError("Nested run_steps is not allowed")
            step_args = {k: v for k, v in step.items() if k != "op"}
            res = dispatch_tool(op, step_args)
            results.append({"step": idx, "op": op, "ok": not res.get("isError")})
            time.sleep(0.04)
        if args.get("screenshot_after", True):
            time.sleep(0.15)
            content, meta = take_screenshot_blocks(args.get("screenshot_options") or {})
            meta["steps_executed"] = len(results)
            return {"content": content, "structuredContent": meta, "isError": False}
        return json_result({"ok": True, "steps_executed": len(results), "results": results})

    raise ValueError(f"Unknown tool: {name!r}")


# ---------------------------------------------------------------------------
# JSON-RPC 2.0 / MCP stdio Main Loop
# ---------------------------------------------------------------------------

def send_msg(obj: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle_message(msg: Dict[str, Any]) -> None:
    msg_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    # Notifications have no id
    if msg_id is None:
        return

    try:
        if method == "initialize":
            send_msg(
                {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "chatcmd-cua-linux-x11", "version": "1.0.0"},
                    },
                }
            )
            return

        if method == "ping":
            send_msg({"jsonrpc": "2.0", "id": msg_id, "result": {}})
            return

        if method == "tools/list":
            send_msg({"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}})
            return

        if method == "tools/call":
            tool_name = str(params.get("name") or "")
            tool_args = params.get("arguments") or {}
            try:
                result = dispatch_tool(tool_name, tool_args)
            except Exception as exc:
                sys.stderr.write(f"[cua-linux] tool {tool_name} error:\n{traceback.format_exc()}\n")
                result = {
                    "content": [{"type": "text", "text": f"Error in {tool_name}: {exc}"}],
                    "isError": True,
                }
            send_msg({"jsonrpc": "2.0", "id": msg_id, "result": result})
            return

        send_msg(
            {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            }
        )
    except Exception as exc:
        sys.stderr.write(f"[cua-linux] rpc error:\n{traceback.format_exc()}\n")
        send_msg(
            {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32000, "message": str(exc)},
            }
        )


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception as exc:
            sys.stderr.write(f"[cua-linux] invalid json: {exc}\n")
            continue
        handle_message(msg)


if __name__ == "__main__":
    main()
