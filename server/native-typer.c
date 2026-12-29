// Native Flash X11/XTest UTF-8 text & named-key injector (C replacement for native-typer.py).
// Compile: gcc -O2 -s -Wall -Wextra -o /usr/local/bin/native-typer server/native-typer.c -lX11 -lXtst
#define _POSIX_C_SOURCE 200809L

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <X11/Xlib.h>
#include <X11/extensions/XTest.h>

#define POOL_START 210
#define POOL_SIZE 32

typedef struct {
  int kc;
  KeySym sym;
  uint64_t last_used;
} PoolSlot;

static Display *dpy = NULL;
static PoolSlot pool[POOL_SIZE];
static uint64_t tick = 0;

static void sleep_ms(long ms) {
  struct timespec ts = { ms / 1000, (ms % 1000) * 1000000L };
  nanosleep(&ts, NULL);
}

static void init_pool(void) {
  for (int i = 0; i < POOL_SIZE; i++) {
    pool[i].kc = POOL_START + i;
    pool[i].sym = NoSymbol;
    pool[i].last_used = 0;
  }
  // Ensure no keycode in our pool (or 203..207) is bound to any X11 modifier.
  XModifierKeymap *modmap = XGetModifierMapping(dpy);
  if (modmap) {
    int changed = 0;
    int total = 8 * modmap->max_keypermod;
    for (int i = 0; i < total; i++) {
      KeyCode kc = modmap->modifiermap[i];
      if ((kc >= POOL_START && kc < POOL_START + POOL_SIZE) || (kc >= 203 && kc <= 207)) {
        modmap->modifiermap[i] = 0;
        changed = 1;
      }
    }
    if (changed) {
      XSetModifierMapping(dpy, modmap);
      XSync(dpy, False);
    }
    XFreeModifiermap(modmap);
  }
}

static int get_or_map_codepoint(uint32_t cp, int *changed) {
  KeySym keysym = (cp < 0x100) ? (KeySym)cp : (KeySym)(0x01000000UL + cp);
  for (int i = 0; i < POOL_SIZE; i++) {
    if (pool[i].sym == keysym) {
      pool[i].last_used = ++tick;
      *changed = 0;
      return pool[i].kc;
    }
  }
  int lru = 0;
  for (int i = 1; i < POOL_SIZE; i++) {
    if (pool[i].last_used < pool[lru].last_used) lru = i;
  }
  pool[lru].sym = keysym;
  pool[lru].last_used = ++tick;
  KeySym syms[2] = { keysym, NoSymbol };
  XChangeKeyboardMapping(dpy, pool[lru].kc, 2, syms, 1);
  *changed = 1;
  return pool[lru].kc;
}

// Decode one UTF-8 codepoint and advance pointer.
static uint32_t next_utf8(const unsigned char **p) {
  const unsigned char *s = *p;
  unsigned char c = s[0];
  if (c < 0x80) {
    *p += 1;
    return c;
  }
  if ((c & 0xE0) == 0xC0 && (s[1] & 0xC0) == 0x80) {
    *p += 2;
    return ((uint32_t)(c & 0x1F) << 6) | (s[1] & 0x3F);
  }
  if ((c & 0xF0) == 0xE0 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80) {
    *p += 3;
    return ((uint32_t)(c & 0x0F) << 12) | ((uint32_t)(s[1] & 0x3F) << 6) | (s[2] & 0x3F);
  }
  if ((c & 0xF8) == 0xF0 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80 && (s[3] & 0xC0) == 0x80) {
    *p += 4;
    return ((uint32_t)(c & 0x07) << 18) | ((uint32_t)(s[1] & 0x3F) << 12) | ((uint32_t)(s[2] & 0x3F) << 6) | (s[3] & 0x3F);
  }
  *p += 1;
  return 0xFFFD;
}

static void type_text(const char *text) {
  if (!text || !*text) return;
  size_t cap = strlen(text);
  int *kcs = malloc(cap * sizeof(int));
  if (!kcs) return;
  size_t count = 0;
  int any_changed = 0;
  const unsigned char *p = (const unsigned char *)text;
  while (*p) {
    uint32_t cp = next_utf8(&p);
    int changed = 0;
    kcs[count++] = get_or_map_codepoint(cp, &changed);
    if (changed) any_changed = 1;
  }
  if (any_changed) {
    XSync(dpy, False);
    sleep_ms(20);
  }
  for (size_t i = 0; i < count; i++) {
    XTestFakeKeyEvent(dpy, (unsigned int)kcs[i], True, 0);
    XSync(dpy, False);
    sleep_ms(12);
    XTestFakeKeyEvent(dpy, (unsigned int)kcs[i], False, 0);
    XSync(dpy, False);
    sleep_ms(15);
  }
  free(kcs);
}

static void press_named_key(const char *name) {
  KeySym sym = XStringToKeysym(name);
  if (sym == NoSymbol) {
    if (strcmp(name, "BackSpace") == 0) sym = 0xff08;
    else if (strcmp(name, "Return") == 0 || strcmp(name, "Enter") == 0) sym = 0xff0d;
    else if (strcmp(name, "Tab") == 0) sym = 0xff09;
    else if (strcmp(name, "Escape") == 0) sym = 0xff1b;
    else if (strcmp(name, "Delete") == 0) sym = 0xffff;
  }
  if (sym != NoSymbol) {
    KeyCode kc = XKeysymToKeycode(dpy, sym);
    if (kc) {
      XTestFakeKeyEvent(dpy, kc, True, 0);
      XSync(dpy, False);
      sleep_ms(12);
      XTestFakeKeyEvent(dpy, kc, False, 0);
      XSync(dpy, False);
      return;
    }
  }
  const unsigned char *p = (const unsigned char *)name;
  if (!*p) return;
  uint32_t cp = next_utf8(&p);
  int changed = 0;
  int kc = get_or_map_codepoint(cp, &changed);
  if (changed) {
    XSync(dpy, False);
    sleep_ms(20);
  }
  XTestFakeKeyEvent(dpy, (unsigned int)kc, True, 0);
  XSync(dpy, False);
  sleep_ms(12);
  XTestFakeKeyEvent(dpy, (unsigned int)kc, False, 0);
  XSync(dpy, False);
}

int main(void) {
  const char *display_name = getenv("DISPLAY");
  if (!display_name || !*display_name) display_name = ":91";
  dpy = XOpenDisplay(display_name);
  if (!dpy) {
    fprintf(stderr, "native-typer: Cannot open display %s\n", display_name);
    return 1;
  }
  init_pool();
  fputs("READY\n", stdout);
  fflush(stdout);

  char *line = NULL;
  size_t len = 0;
  ssize_t n;
  while ((n = getline(&line, &len, stdin)) != -1) {
    while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = '\0';
    if (n == 0) continue;
    if (strncmp(line, "TEXT ", 5) == 0) {
      type_text(line + 5);
      fputs("OK\n", stdout);
      fflush(stdout);
    } else if (strncmp(line, "KEY ", 4) == 0) {
      press_named_key(line + 4);
      fputs("OK\n", stdout);
      fflush(stdout);
    } else if (strcmp(line, "PING") == 0) {
      fputs("PONG\n", stdout);
      fflush(stdout);
    }
  }
  free(line);
  XCloseDisplay(dpy);
  return 0;
}
