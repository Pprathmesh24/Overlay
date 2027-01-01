# Overlay helper protocol (version 1)

The Electron app (`electron/`) starts one native helper per system (`native/macos/` first) and
talks to it over the helper's stdin and stdout. This file is the contract between them: both
sides build against it, and a change here is a change to both.

## Framing
- One JSON object per line (JSON Lines), UTF-8, `\n` after each. No pretty-printing.
- **stdout carries protocol messages only.** The helper's own diagnostics go to the system log
  (macOS: `os_log`, subsystem `com.overlay.guide`, category `helper`), never to stdout.
- stderr is for crashes only. The app may log its length, never its content.
- The helper exits when stdin closes (the app quit or crashed), so it never outlives the app.

## Messages
- **Request** (app → helper): `{"id": 7, "method": "capture", "params": {...}}`. `id` is a
  positive integer, unique per app run. `params` may be left out when empty.
- **Response** (helper → app), exactly one per request, in any order:
  - `{"id": 7, "result": {...}}`, or
  - `{"id": 7, "error": {"code": "no_permission", "message": "..."}}`.
  - Error codes: `bad_request`, `unknown_method`, `no_permission`, `no_target` (nothing to
    read), `app_blocked` (the app in front is one Overlay may not read, by policy; `message`
    carries its bundle id), `password_entry` (a password is being typed in a field the helper
    can't find, so nothing was captured), `busy` (e.g. a second `capture` while one runs), `failed`.
    `message` is for developers and never holds screen content.
  - A line that isn't JSON or has no usable `id` can't be answered: the helper logs it (counts
    only) and drops it.
- **Event** (helper → app, unasked): `{"event": "hotkey", "data": {...}}`.

## Coordinates
All frames are `{"x", "y", "width", "height"}` in **global points, origin at the top-left of
the main display, y growing downward**. This is what CoreGraphics and the Accessibility API use
on macOS and what Electron's `screen` API uses, so the app can place a window on an element's
frame without converting. Display scale is reported separately; never mix pixels into frames.

## Overlay itself
The helper treats its own process, its **parent (the Electron app)** and the pid in the env
var `OVERLAY_APP_PID` as "Overlay itself": never chosen as the app to read, and its windows
(panel, box) left out of screenshots.

**The panel must not make Overlay the app in front.** `capture` reads the frontmost app, so if
the Electron app activates, there's nothing to read (`no_target`). The Swift app uses a
non-activating panel; the Electron panel does the same (`type: 'panel'` on macOS). As a safety
net, when Overlay itself is in front the helper reads the app that was in front just before.

## Methods

### `hello`
→ `{"protocol": 1, "platform": "macos", "helperVersion": "0.20.0"}`. The app sends it first and
refuses to go on if `protocol` differs.

### `permissions.status`
→ `{"accessibility": bool, "screenRecording": bool, "microphone": "granted"|"denied"|"notDetermined",
"speechRecognition": "granted"|"denied"|"notDetermined"}`

### `permissions.request`
params `{"kind": "accessibility"|"screenRecording"|"microphone"|"speechRecognition"}` → `{}`.
Opens the system prompt or the right System Settings pane. The answer arrives later: the app
polls `permissions.status`.

### `displays.list`
→ `{"displays": [{"id": "69733382", "frame": {...}, "scale": 2, "isMain": true}]}`

### `capture`
Reads the frontmost app (not Overlay itself): its Accessibility tree, a screenshot of its
window's display with **password fields blacked out**, and text recognition when the tree is
thin (as the Swift app does today, `SystemPerceiver.capture()`).
→
```
{
  "app": {"name": "Comet", "bundleId": "ai.perplexity.comet", "version": "157.0"},
  "windowTitle": "…", "windowFrame": {...},
  "elements": [{"id": "e22", "role": "AXSlider", "label": "Video timeline", "frame": {...},
                "enabled": true, "secure": false, "menuPath": null, "containerId": null}],
  "image": {"jpegBase64": "…", "pixelWidth": 2576, "pixelHeight": 1332, "frame": {...}},
  "fingerprint": 123456,          // a hash, cut to 53 bits so JavaScript keeps it exact
  "timing": {"treeMs": 108, "captureMs": 156, "ocrMs": 283, "waitMs": 95, "encodeMs": 2, "totalMs": 650}
}
```
- `bundleId`, `windowFrame` and `image` are never null; `windowTitle`, `version`, an element's
  `label`, `menuPath` (an array of menu titles, e.g. `["File", "Export"]`) and `containerId`
  may be null.
- `on` (added 2026-12-11, still protocol 1): only on checkboxes, radio buttons and switches,
  `true` when on (a mixed checkbox counts as on). Left out of every other element: no other
  element's value is ever sent. A toggle's state is part of `fingerprint`, so turning one on
  or off counts as a change of screen.
- `timing`: `captureMs` includes masking, scaling and the JPEG (as the Swift app's `capture_ms`,
  so the two compare like for like); `waitMs` is the rest of the capture (finding the app and
  window, the "window holds still" check of at least 80 ms, Chromium's one-time Accessibility
  wake-up, focus and popups); `encodeMs` is base64 and JSON only; `totalMs` runs from the
  request line arriving to the answer being ready to write.
`image.frame` is the screen area the image covers, in global points. Mirroring displays are
left out of `displays.list`. The image is held in
memory only: never written to disk, never logged.

### `element.frame`
params `{"id": "e22"}` → `{"frame": {...}}` or `{"frame": null}` when it's gone, or while an
unrelated app is in front (as in the Swift app). Where an element of the latest capture is now,
so the box can follow it. Only elements of the **latest** capture can be followed.

`element.frame` also answers `"visible": {...}` (added 2026-12-11, still protocol 1): the part of
the screen the element can be seen in, its window cut to its nearest scroll area, or `null`
when nothing clips it (a menu, a popover) or it isn't known. A control scrolled out of its list
is still found, so its frame alone can't say it's hidden.

### `window.frame` (added 2026-12-11, still protocol 1: additions only)
no params → `{"frame": {...}}` or `{"frame": null}`: where the latest capture's window is now,
or null while an unrelated app is in front or the window closed. An app that replaces its
window object (Electron apps do) is followed when the new window has the same size. Used to
keep a highlight that has no control to follow (an area Claude estimated, or words read from
the screenshot) on the window as it moves, and to hide it after a resize.

### `input.state` (added 2026-12-11, still protocol 1: additions only)
no params → `{"count": 42, "click": {"x": 640.5, "y": 210, "number": 7}}` or `"click": null`.
How many clicks and key presses there have been in other apps since the helper started, and
where the latest mouse press was, in global points; `number` grows with every press, so a step
can tell which presses came after it. Never which keys, never what was under the click, never
written anywhere. Overlay's own processes (its panel) don't count. Used to move a step on once
the person acts, and to hide a highlight they clicked (the Swift app's `InputMonitor`).
It also has `"scroll": {"events": 12, "keyEvents": 2, "impreciseEvents": 3, "dx": -4.5,
"dy": 120, "msSinceLast": 150}` (added 2026-12-11): running totals of scrolling in the latest
capture's window (the Swift app's `ScrollState`). `events` counts wheel, trackpad (momentum
included) and scrolling keys (Page Up/Down, Home, End); `keyEvents` the keys alone;
`impreciseEvents` those without a known distance (wheels that scroll by lines, and keys);
`dx`/`dy` the summed distance of the precise ones, in points; `msSinceLast` how long ago the
latest one was, `null` before the first. Counts and distances only.

### `text.read` (added 2026-12-11, still protocol 1: additions only)
no params → `{"words": [{"text": "Channels", "frame": {...}}]}`: the words on the latest
capture's window now, read on this Mac at full resolution with password fields blacked out
first, in global points. Empty while the app isn't in front or can't be read. Used only to
place a highlight again after a resize or a scroll (the Swift app's `recognizeText`). Like the
capture, the words are held in memory and never written or logged; the helper logs the count.

### `screen.check` (added 2026-12-11, still protocol 1: additions only)
params `{"use": "general"|"typing"}` (optional; general when left out) →
`{"major": bool, "reason": "similarity"|"popup"|"focus"|"title"|"fingerprint"|"words"|"none"|"unreadable", "shared": 3, "total": 9, "fingerprint": 123456}`.
Whether the app's screen really changed since the **latest** capture: a new page, dialog or
panel, not the small updates busy apps make all the time (`ScreenChange.compare`, the Swift
app's rules). `typing` counts only something closing, for a step where the person types.
`fingerprint` is the screen's now, cut to 53 bits as `capture`'s is, so any change at all (a
checkbox ticked) can be told from none; null when unreadable. `unreadable` (never major) when
there's no capture yet or the app isn't in front. Counts and the rule only; nothing on screen
leaves the helper.

### `voice.setWakeWord`
params `{"enabled": bool, "word": "Jarvis"}` → `{}`. Without microphone and speech permission,
`enabled: true` answers `no_permission` but keeps the setting, and listening starts once both
are granted.

### `voice.beginHold` / `voice.endHold`
→ `{}`. Start and stop listening for a held shortcut. The app decides what a press means
(a quick press opens the panel for typing; holding talks), from `hotkey` events.

### `voice.drop`
→ `{}`. Stop listening now and discard what was heard, e.g. when the panel is closed
(`VoiceListener.dropListening`, the 0.12.6 fix). The wake word keeps listening if it's on.

### `voice.setEchoCancelling`
params `{"on": bool}` → `{}`. On while Overlay may talk, as today.

### `speech.say`
params `{"text": "…"}` → `{}` once the first audio is scheduled. A line stopped or replaced
before it starts is answered `{}` with no `speech` events. A line that can't be made, or hasn't
started within 20 s, is answered `failed`. The helper also tells the listener the line, so
Overlay doesn't hear its own voice as a request (`VoiceListener.overlaySaid`).

### `speech.prepare`
→ `{}`. Load the voice now (the natural voice takes a few seconds the first time), e.g. when
the person starts asking. The helper also does this by itself on a hotkey press.

### `speech.stop`
→ `{}`

### `shutdown`
→ `{}`, then the helper puts the sound back (media ducking) and exits.

## Events
- `hotkey`: `{"key": "ctrl+alt+space"|"ctrl+alt+d", "state": "down"|"up"}`. The helper owns the
  global shortcuts, because Electron's `globalShortcut` reports presses only and holding to talk
  needs the release too. `ctrl+alt+d` (added 2026-12-14) is held to draw around what the person
  means; apps that don't know it ignore it.
- `voice`: `{"type": "listening"}`, `{"type": "partial", "text": "…"}`,
  `{"type": "heard", "text": "…"}`, `{"type": "nothing"}`. The same as `VoiceListener.Event`.
  The wake word is already taken out of `partial` and `heard` text ("Jarvis, next" → "next").
  Text is passed to the app in memory and never logged by either side.
- `speech`: `{"type": "started"}` / `{"type": "finished"}`. `finished` also comes when a line
  is stopped or replaced.
- `permissions`: `{...}` as `permissions.status`, when the helper notices a change (optional).

## Settings (added 2026-12-10, still protocol 1: additions only)
The Electron app keeps its own settings and sends the helper the ones it applies. The helper
stores them in **its own** defaults domain (`com.overlay.guide.helper`), which takes priority
over the Swift app's (`com.overlay.guide`); it never writes the Swift app's domain, so trying
the Electron app never changes the Swift app. Settings not sent fall back to the Swift app's
values, then to the defaults. Blocked apps (`BlockedBundleIDs`, set by IT) are still read from
the Swift app's domain and can't be set here.

### `settings.read`
→ the values in effect: `{"voice": "…", "lowerSound": true, "ocrMode": "off"|"auto"|"always"}`.
`voice` is a `speech.voices` id. Used at the Electron app's first launch to start from the
person's Swift settings.

### `settings.apply`
params: any subset of the `settings.read` fields → `{}`. Takes effect from the next capture,
listening or spoken line. `bad_request` for an unknown `ocrMode` or `voice`.

### `speech.voices`
→ `{"voices": [{"id": "…", "name": "Heart", "detail": "…", "kind": "natural"|"system"}]}`, natural
voices first (`NaturalSpeaker.voices`), then the Mac's English voices
(`SystemSpeaker.englishVoices()`), as in the Swift Settings.

### `speech.preview` / `speech.stopPreview`
params `{"voice": "…"}` / none → `{}`. Plays or stops the sample line in that voice, as the
Swift Settings' Preview button does.

## Testing note
Quit the Swift app (`Overlay.app`) while testing the Electron app: if it holds ⌃⌥Space, the
helper's shortcut doesn't register (the helper logs a non-zero `hotkey_status`).

## Audio: one path
The helper owns **all** audio: microphone, wake word, speech recognition, Overlay's voice,
lowering other sound and echo cancellation (Apple's voice processing). The Electron app plays
and records nothing. That keeps one audio path, so echo cancellation can take Overlay's own
voice out of the microphone.

## Privacy
- Logs carry counts, timings, ids and bundle ids only: never screen content, element labels,
  typed or spoken text, or the API key. This applies to the app's logs too.
- Screenshots and speech text travel over the pipe in memory only.
- Speech recognition and speech output run on the device; audio is never sent or stored.
