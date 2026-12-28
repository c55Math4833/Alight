#!/usr/bin/env python3
import sys
import os
import time
import ctypes

display_name = os.environ.get('DISPLAY', ':91').encode('utf-8')

x11 = ctypes.CDLL("libX11.so.6")
xtst = ctypes.CDLL("libXtst.so.6")

x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p

x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XFlush.restype = ctypes.c_int

x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XSync.restype = ctypes.c_int

x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong

x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_uint

x11.XChangeKeyboardMapping.argtypes = [
    ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
    ctypes.POINTER(ctypes.c_ulong), ctypes.c_int
]
x11.XChangeKeyboardMapping.restype = ctypes.c_int

xtst.XTestFakeKeyEvent.argtypes = [
    ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong
]
xtst.XTestFakeKeyEvent.restype = ctypes.c_int

dpy = x11.XOpenDisplay(display_name)
if not dpy:
    sys.stderr.write(f"native-typer: Cannot open display {display_name.decode()}\n")
    sys.exit(1)

x11.XGetModifierMapping.argtypes = [ctypes.c_void_p]
x11.XGetModifierMapping.restype = ctypes.c_void_p
x11.XSetModifierMapping.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
x11.XSetModifierMapping.restype = ctypes.c_int

class XModifierKeymap(ctypes.Structure):
    _fields_ = [
        ('max_keypermod', ctypes.c_int),
        ('modifiermap', ctypes.POINTER(ctypes.c_ubyte)),
    ]

# LRU cache of keycodes: 210..241 (completely free of X11 modifier keys!)
# Keycodes 203..207 were Alt_L, Meta_L, Super_L, Hyper_L, ISO_Level5_Shift which caused duplicate commits.
POOL_START = 210
POOL_SIZE = 32

# Explicitly ensure no keycode in our pool is bound to any modifier
raw_mod = x11.XGetModifierMapping(dpy)
if raw_mod:
    modmap = ctypes.cast(raw_mod, ctypes.POINTER(XModifierKeymap)).contents
    max_k = modmap.max_keypermod
    mod_changed = False
    for i in range(8 * max_k):
        kc = modmap.modifiermap[i]
        if POOL_START <= kc < POOL_START + POOL_SIZE or 203 <= kc <= 207:
            modmap.modifiermap[i] = 0
            mod_changed = True
    if mod_changed:
        x11.XSetModifierMapping(dpy, raw_mod)
        x11.XSync(dpy, False)

sym_to_kc = {}
kc_to_sym = {}
kc_last_used = {kc: 0.0 for kc in range(POOL_START, POOL_START + POOL_SIZE)}

def get_or_map_char(ch):
    code = ord(ch)
    if code < 0x100:
        keysym = code
    else:
        keysym = 0x01000000 + code

    # If already mapped, reuse existing keycode directly without any MappingNotify!
    if keysym in sym_to_kc:
        kc = sym_to_kc[keysym]
        kc_last_used[kc] = time.monotonic()
        return kc, False

    # Allocate LRU keycode
    kc = min(kc_last_used.keys(), key=lambda k: kc_last_used[k])
    old_sym = kc_to_sym.get(kc)
    if old_sym is not None and old_sym in sym_to_kc:
        del sym_to_kc[old_sym]

    sym_to_kc[keysym] = kc
    kc_to_sym[kc] = keysym
    kc_last_used[kc] = time.monotonic()

    # Map exactly 2 keysyms: [keysym, NoSymbol]. This prevents X11 from auto-filling
    # column 2 with AltGr / Mode_switch which would cause double keystrokes in Flash.
    sym_arr = (ctypes.c_ulong * 2)(keysym, 0)
    x11.XChangeKeyboardMapping(dpy, kc, 2, sym_arr, 1)
    return kc, True

def type_text(text):
    if not text:
        return

    # Pass 1: Resolve all keycodes and apply any necessary mappings
    keycodes = []
    any_changed = False
    for ch in text:
        kc, changed = get_or_map_char(ch)
        if changed:
            any_changed = True
        keycodes.append(kc)

    if any_changed:
        x11.XSync(dpy, False)
        # Crucial settling delay: allows GTK/Firefox event loop to reload its
        # keymap before key events arrive, preventing stale keycode translations.
        time.sleep(0.02)

    # Pass 2: Inject key events cleanly in sequence with realistic keypress hold duration
    for kc in keycodes:
        xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)
        x11.XSync(dpy, False)
        time.sleep(0.012)
        xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)
        x11.XSync(dpy, False)
        time.sleep(0.015)

def press_named_key(name):
    # Common standard keys
    name_bytes = name.encode('ascii')
    sym = x11.XStringToKeysym(name_bytes)
    if not sym:
        # Fallback mappings
        fallbacks = {
            b'BackSpace': 0xff08,
            b'Return': 0xff0d,
            b'Enter': 0xff0d,
            b'Tab': 0xff09,
            b'Escape': 0xff1b,
            b'Delete': 0xffff,
        }
        sym = fallbacks.get(name_bytes, 0)

    if sym:
        kc = x11.XKeysymToKeycode(dpy, sym)
        if kc:
            xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)
            x11.XSync(dpy, False)
            time.sleep(0.012)
            xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)
            x11.XSync(dpy, False)
            return

    # If not mapped to a hardware keycode, type it via pool
    kc, changed = get_or_map_char(name)
    if changed:
        x11.XSync(dpy, False)
        time.sleep(0.02)
    xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)
    x11.XSync(dpy, False)
    time.sleep(0.012)
    xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)
    x11.XSync(dpy, False)

# Read commands from stdin line by line
sys.stdout.write("READY\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.rstrip('\r\n')
    if not line:
        continue
    if line.startswith("TEXT "):
        text = line[5:]
        type_text(text)
        sys.stdout.write("OK\n")
        sys.stdout.flush()
    elif line.startswith("KEY "):
        key = line[4:]
        press_named_key(key)
        sys.stdout.write("OK\n")
        sys.stdout.flush()
    elif line == "PING":
        sys.stdout.write("PONG\n")
        sys.stdout.flush()
