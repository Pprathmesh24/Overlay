// Liquid Glass for the panel: puts macOS 26's NSGlassEffectView behind a transparent Electron
// window's page, moves it, lets clicks through the window's clear part, and says whether the
// glass is light or dark. A Node-API add-on, built by scripts/build-glass.sh with the Command
// Line Tools (no node-gyp, nothing downloaded).
//
// Electron's own `vibrancy` blurs too, but only as the window's rectangle with the system's small
// corners; the panel is a capsule (Spotlight's shape) that grows into a card. Every function
// takes the window's `getNativeWindowHandle()` (a buffer holding its content NSView) and must be
// called on the main thread, as Electron's main process does.

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <node_api.h>
#include <stdlib.h>
#include <string.h>

// MARK: Arguments

static void *HandlePointer(napi_env env, napi_value buffer) {
  void *data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, buffer, &data, &length) != napi_ok || length < sizeof(void *)) return nullptr;
  return *(void **)data;
}

/// The window's content view. Only for a window that's still open: the pointer is read as an
/// object.
static NSView *ContentView(napi_env env, napi_value buffer) {
  void *pointer = HandlePointer(env, buffer);
  if (!pointer) return nil;
  id object = (__bridge id)pointer;
  return [object isKindOfClass:[NSView class]] ? (NSView *)object : nil;
}

/// The panel's glass is marked, so the floating buttons' glass (`setOrbs`) is never taken for it.
static NSString *const MainGlassID = @"overlay-glass";
static NSString *const OrbGlassID = @"overlay-orb";

static NSGlassEffectView *GlassIn(NSView *content) {
  for (NSView *view in content.subviews) {
    if ([view isKindOfClass:[NSGlassEffectView class]] && ![view.identifier isEqualToString:OrbGlassID]) return (NSGlassEffectView *)view;
  }
  return nil;
}

static double NumberArg(napi_env env, napi_value value, double fallback) {
  double number = fallback;
  if (napi_get_value_double(env, value, &number) != napi_ok || !isfinite(number)) return fallback;
  return number;
}

static napi_value JSBool(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

/// AppKit's ease-out with a soft landing; the page uses the same curve (panel.css → --ease).
static CAMediaTimingFunction *Ease(void) {
  return [CAMediaTimingFunction functionWithControlPoints:0.2f :0.9f :0.25f :1.0f];
}

// MARK: Per window

static void *ToneContext = &ToneContext;

/// What the add-on keeps for one window: the click-through monitors and the tone watcher.
@interface OverlayGlassWindow : NSObject
@property(weak) NSWindow *window;
@property(weak) NSGlassEffectView *glass;
/// Small glass pills floating near the panel (its Draw and Next buttons); hidden ones are reused.
@property(strong) NSMutableArray<NSGlassEffectView *> *orbs;
@property CGFloat margin;
@property(strong) id localMonitor;
@property(strong) id globalMonitor;
/// An empty view inside the glass: AppKit gives it the glass's light or dark appearance.
@property(strong) NSView *toneView;
@property napi_threadsafe_function toneCallback;
@property(copy) NSString *lastTone;
@end

@implementation OverlayGlassWindow

- (void)updateMouse {
  NSWindow *window = self.window;
  NSView *glass = self.glass;
  if (!window || !glass || !window.visible) return;
  NSRect inWindow = [glass convertRect:glass.bounds toView:nil];
  NSRect onScreen = NSInsetRect([window convertRectToScreen:inWindow], -self.margin, -self.margin);
  NSPoint mouse = NSEvent.mouseLocation;
  BOOL over = NSPointInRect(mouse, onScreen);
  for (NSGlassEffectView *orb in self.orbs) {
    if (over) break;
    if (orb.hidden || orb.alphaValue < 0.01) continue;
    over = NSPointInRect(mouse, [window convertRectToScreen:[orb convertRect:orb.bounds toView:nil]]);
  }
  if (window.ignoresMouseEvents == over) window.ignoresMouseEvents = !over;
}

- (void)stopMouse {
  if (self.localMonitor) [NSEvent removeMonitor:self.localMonitor];
  if (self.globalMonitor) [NSEvent removeMonitor:self.globalMonitor];
  self.localMonitor = nil;
  self.globalMonitor = nil;
  self.window.ignoresMouseEvents = NO;
}

- (void)reportTone {
  if (!self.toneView || !self.toneCallback) return;
  NSAppearanceName best = [self.toneView.effectiveAppearance bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]];
  NSString *tone = [best isEqualToString:NSAppearanceNameDarkAqua] ? @"dark" : @"light";
  if ([tone isEqualToString:self.lastTone]) return;
  self.lastTone = tone;
  napi_call_threadsafe_function(self.toneCallback, strdup(tone.UTF8String), napi_tsfn_nonblocking);
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
  if (context == ToneContext) {
    [self reportTone];
  } else {
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
  }
}

- (void)stopTone {
  if (self.toneView) [self.toneView removeObserver:self forKeyPath:@"effectiveAppearance" context:ToneContext];
  if (self.toneCallback) napi_release_threadsafe_function(self.toneCallback, napi_tsfn_release);
  self.toneCallback = nullptr;
  self.toneView = nil;
}

@end

/// By the content view's address, which stays a usable key after the window is gone.
static NSMutableDictionary<NSValue *, OverlayGlassWindow *> *Windows(void) {
  static NSMutableDictionary *windows;
  if (!windows) windows = [NSMutableDictionary dictionary];
  return windows;
}

static OverlayGlassWindow *StateFor(NSView *content, bool create) {
  NSValue *key = [NSValue valueWithPointer:(__bridge void *)content];
  OverlayGlassWindow *state = Windows()[key];
  if (!state && create) {
    state = [OverlayGlassWindow new];
    Windows()[key] = state;
  }
  return state;
}

// MARK: Functions

/// attach(handle, cornerRadius, clear) → true when the glass is behind the page. Again on the
/// same window only updates the radius and style.
static napi_value Attach(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 3) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  if (!content || !NSClassFromString(@"NSGlassEffectView")) return JSBool(env, false);
  bool clear = false;
  napi_get_value_bool(env, argv[2], &clear);
  NSGlassEffectView *glass = GlassIn(content);
  if (!glass) {
    glass = [[NSGlassEffectView alloc] initWithFrame:content.bounds];
    glass.identifier = MainGlassID;
    glass.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [content addSubview:glass positioned:NSWindowBelow relativeTo:nil];
  }
  glass.cornerRadius = NumberArg(env, argv[1], 0);
  glass.style = clear ? NSGlassEffectViewStyleClear : NSGlassEffectViewStyleRegular;
  OverlayGlassWindow *state = StateFor(content, true);
  state.window = content.window;
  state.glass = glass;
  return JSBool(env, true);
}

/// setGlassFrame(handle, x, y, width, height, radius, seconds): where the glass is inside the
/// window (points from the window's top left) and its corner radius, animated together when
/// seconds > 0. The window itself keeps its size: resizing a window makes Chromium redraw the
/// page each frame, and its bottom row visibly jumps (measured: up to 16 px for ten frames),
/// while the glass alone moves smoothly. The glass stays pinned to the window's bottom edge.
static napi_value SetGlassFrame(napi_env env, napi_callback_info info) {
  size_t argc = 7;
  napi_value argv[7];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 6) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  NSGlassEffectView *glass = content ? GlassIn(content) : nil;
  if (!glass) return JSBool(env, false);
  double x = NumberArg(env, argv[1], NAN), y = NumberArg(env, argv[2], NAN);
  double width = NumberArg(env, argv[3], NAN), height = NumberArg(env, argv[4], NAN);
  if (isnan(x) || isnan(y) || isnan(width) || isnan(height) || width < 1 || height < 1) return JSBool(env, false);
  CGFloat radius = NumberArg(env, argv[5], glass.cornerRadius);
  double seconds = argc > 6 ? NumberArg(env, argv[6], 0) : 0;
  CGFloat top = content.isFlipped ? y : NSHeight(content.bounds) - y - height;
  NSRect frame = NSMakeRect(x, top, width, height);
  glass.autoresizingMask = NSViewWidthSizable | (content.isFlipped ? NSViewMinYMargin : NSViewMaxYMargin);
  if (seconds > 0) {
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
      context.duration = seconds;
      context.allowsImplicitAnimation = YES;
      context.timingFunction = Ease();
      glass.animator.frame = frame;
      glass.animator.cornerRadius = radius;
    }];
  } else {
    glass.frame = frame;
    glass.cornerRadius = radius;
  }
  return JSBool(env, true);
}

/// setClickThrough(handle, on, margin): while on, the window takes the mouse only over the glass
/// (plus `margin` points around it, for the resize edges); everywhere else clicks and scrolls go
/// to the app below, as if the window weren't there. Decided on every mouse move, in AppKit, so
/// a click right after moving onto the glass is never lost the way a round trip through the
/// page could lose it. Mouse moves need no permission to watch (key presses would).
static napi_value SetClickThrough(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  OverlayGlassWindow *state = content ? StateFor(content, false) : nil;
  if (!state || !state.window || !state.glass) return JSBool(env, false);
  bool on = false;
  napi_get_value_bool(env, argv[1], &on);
  if (!on) {
    [state stopMouse];
    return JSBool(env, true);
  }
  state.margin = argc > 2 ? fmax(0, NumberArg(env, argv[2], 0)) : 0;
  if (!state.localMonitor) {
    NSEventMask moves = NSEventMaskMouseMoved | NSEventMaskLeftMouseDragged | NSEventMaskRightMouseDragged;
    __weak OverlayGlassWindow *weakState = state;
    state.localMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:moves handler:^NSEvent *(NSEvent *event) {
      [weakState updateMouse];
      return event;
    }];
    state.globalMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:moves handler:^(NSEvent *event) {
      [weakState updateMouse];
    }];
  }
  [state updateMouse];
  return JSBool(env, true);
}

static void FadeOut(NSGlassEffectView *orb) {
  if (orb.hidden) return;
  [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
    context.duration = 0.14;
    orb.animator.alphaValue = 0;
  } completionHandler:^{
    if (orb.alphaValue < 0.01) orb.hidden = YES;
  }];
}

/// setOrbs(handle, rects, seconds): small glass pills in the window, for buttons floating near
/// the panel. `rects` is flat: x, y, width, height for each, in window points from the top left
/// (as setGlassFrame); a zero width leaves that slot empty, so each pill keeps its slot. Each is
/// fully round. Pills already showing move over `seconds` with the
/// panel's glass; new ones fade in; ones no longer listed fade out. They take clicks like the
/// glass does (setClickThrough).
static napi_value SetOrbs(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  OverlayGlassWindow *state = content ? StateFor(content, false) : nil;
  if (!state || !state.glass || !NSClassFromString(@"NSGlassEffectView")) return JSBool(env, false);
  bool isArray = false;
  if (napi_is_array(env, argv[1], &isArray) != napi_ok || !isArray) return JSBool(env, false);
  uint32_t length = 0;
  napi_get_array_length(env, argv[1], &length);
  double seconds = argc > 2 ? NumberArg(env, argv[2], 0) : 0;
  if (!state.orbs) state.orbs = [NSMutableArray array];
  NSUInteger count = length / 4;
  for (NSUInteger index = 0; index < count; index += 1) {
    double values[4];
    for (uint32_t part = 0; part < 4; part += 1) {
      napi_value item;
      napi_get_element(env, argv[1], (uint32_t)(index * 4 + part), &item);
      values[part] = NumberArg(env, item, NAN);
    }
    if (isnan(values[0]) || isnan(values[1]) || isnan(values[2]) || isnan(values[3]) || values[2] < 1 || values[3] < 1) {
      // An empty slot: that pill isn't shown now; the others keep their places.
      if (index < state.orbs.count) FadeOut(state.orbs[index]);
      else {
        NSGlassEffectView *placeholder = [[NSGlassEffectView alloc] initWithFrame:NSZeroRect];
        placeholder.identifier = OrbGlassID;
        placeholder.hidden = YES;
        [content addSubview:placeholder positioned:NSWindowBelow relativeTo:nil];
        [state.orbs addObject:placeholder];
      }
      continue;
    }
    CGFloat top = content.isFlipped ? values[1] : NSHeight(content.bounds) - values[1] - values[3];
    NSRect frame = NSMakeRect(values[0], top, values[2], values[3]);
    BOOL fresh = index >= state.orbs.count;
    NSGlassEffectView *orb;
    if (fresh) {
      orb = [[NSGlassEffectView alloc] initWithFrame:frame];
      orb.identifier = OrbGlassID;
      orb.style = state.glass.style;
      [content addSubview:orb positioned:NSWindowBelow relativeTo:nil];
      [state.orbs addObject:orb];
    } else {
      orb = state.orbs[index];
    }
    orb.autoresizingMask = content.isFlipped ? NSViewMinYMargin : NSViewMaxYMargin;
    orb.cornerRadius = values[3] / 2;
    BOOL appearing = fresh || orb.hidden || orb.alphaValue < 0.99;
    if (appearing) {
      orb.frame = frame;
      orb.hidden = NO;
      if (orb.alphaValue >= 0.99) orb.alphaValue = 0;
      [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.18;
        context.timingFunction = Ease();
        orb.animator.alphaValue = 1;
      }];
    } else if (seconds > 0) {
      [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = seconds;
        context.allowsImplicitAnimation = YES;
        context.timingFunction = Ease();
        orb.animator.frame = frame;
      }];
    } else {
      orb.frame = frame;
    }
  }
  for (NSUInteger index = count; index < state.orbs.count; index += 1) FadeOut(state.orbs[index]);
  [state updateMouse];
  return JSBool(env, true);
}

static void CallTone(napi_env env, napi_value callback, void *context, void *data) {
  char *tone = (char *)data;
  if (env && callback) {
    napi_value argument, receiver;
    napi_create_string_utf8(env, tone, NAPI_AUTO_LENGTH, &argument);
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, callback, 1, &argument, nullptr);
  }
  free(tone);
}

/// onTone(handle, callback): calls back with "light" or "dark" now and whenever the glass turns.
/// Liquid Glass follows what's behind it, as Spotlight's does: over a white document it turns
/// light even in dark mode. AppKit gives the views inside the glass the matching appearance, so
/// an empty view there says which way it went, and the page's text turns with it.
static napi_value OnTone(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  OverlayGlassWindow *state = content ? StateFor(content, false) : nil;
  NSGlassEffectView *glass = state.glass;
  if (!glass) return JSBool(env, false);
  [state stopTone];
  napi_value name;
  napi_create_string_utf8(env, "overlay-glass-tone", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function callback = nullptr;
  if (napi_create_threadsafe_function(env, argv[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallTone, &callback) != napi_ok) {
    return JSBool(env, false);
  }
  // Doesn't keep the app's event loop alive.
  napi_unref_threadsafe_function(env, callback);
  if (!glass.contentView) glass.contentView = [[NSView alloc] initWithFrame:glass.bounds];
  state.toneView = glass.contentView;
  state.toneCallback = callback;
  state.lastTone = nil;
  [state.toneView addObserver:state forKeyPath:@"effectiveAppearance" options:NSKeyValueObservingOptionNew context:ToneContext];
  [state reportTone];
  return JSBool(env, true);
}

/// forget(handle): the window closed; stops watching it. Never reads the window itself.
static napi_value Forget(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) return JSBool(env, false);
  void *pointer = HandlePointer(env, argv[0]);
  if (!pointer) return JSBool(env, false);
  NSValue *key = [NSValue valueWithPointer:pointer];
  OverlayGlassWindow *state = Windows()[key];
  [state stopMouse];
  [state stopTone];
  [Windows() removeObjectForKey:key];
  return JSBool(env, state != nil);
}

/// setFrame(handle, x, y, width, height, seconds): Electron's screen points (origin at the top
/// left of the primary display). Animated when seconds > 0, without blocking the main thread
/// the way `setBounds(…, true)` does.
static napi_value SetFrame(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value argv[6];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 5) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  NSWindow *window = content.window;
  NSScreen *primary = NSScreen.screens.firstObject;
  if (!window || !primary) return JSBool(env, false);
  double x = NumberArg(env, argv[1], NAN), y = NumberArg(env, argv[2], NAN);
  double width = NumberArg(env, argv[3], NAN), height = NumberArg(env, argv[4], NAN);
  if (isnan(x) || isnan(y) || isnan(width) || isnan(height) || width < 1 || height < 1) return JSBool(env, false);
  double seconds = argc > 5 ? NumberArg(env, argv[5], 0) : 0;
  NSRect frame = NSMakeRect(x, NSMaxY(primary.frame) - y - height, width, height);
  if (seconds > 0) {
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
      context.duration = seconds;
      context.timingFunction = Ease();
      [window.animator setFrame:frame display:YES];
    }];
  } else {
    [window setFrame:frame display:YES];
  }
  return JSBool(env, true);
}

/// setAlpha(handle, alpha, seconds): fades the whole window, glass included.
static napi_value SetAlpha(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) return JSBool(env, false);
  NSView *content = ContentView(env, argv[0]);
  NSWindow *window = content.window;
  if (!window) return JSBool(env, false);
  CGFloat alpha = fmin(fmax(NumberArg(env, argv[1], 1), 0), 1);
  double seconds = argc > 2 ? NumberArg(env, argv[2], 0) : 0;
  if (seconds > 0) {
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
      context.duration = seconds;
      context.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
      window.animator.alphaValue = alpha;
    }];
  } else {
    window.alphaValue = alpha;
  }
  return JSBool(env, true);
}

static void Export(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value function;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr, &function);
  napi_set_named_property(env, exports, name, function);
}

static napi_value Init(napi_env env, napi_value exports) {
  Export(env, exports, "attach", Attach);
  Export(env, exports, "setGlassFrame", SetGlassFrame);
  Export(env, exports, "setClickThrough", SetClickThrough);
  Export(env, exports, "setOrbs", SetOrbs);
  Export(env, exports, "onTone", OnTone);
  Export(env, exports, "forget", Forget);
  Export(env, exports, "setFrame", SetFrame);
  Export(env, exports, "setAlpha", SetAlpha);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
