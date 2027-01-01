# Overlay

Overlay teaches you any app by pointing at it. Say what you want to do, and it highlights the next
thing to click on your own screen, one step at a time. It never clicks or types for you.

[![CI](https://github.com/Pprathmesh24/Overlay/actions/workflows/ci.yml/badge.svg)](https://github.com/Pprathmesh24/Overlay/actions/workflows/ci.yml)
[![Security](https://github.com/Pprathmesh24/Overlay/actions/workflows/security.yml/badge.svg)](https://github.com/Pprathmesh24/Overlay/actions/workflows/security.yml)

## Install

You need an Apple silicon Mac with macOS 26 or later, and a
[Claude API key](https://platform.claude.com/settings/keys). Each step costs about 2.5 cents on your
key.

1. Download the zip from [Releases](https://github.com/Pprathmesh24/Overlay/releases/latest), open
   it, and move **Overlay Electron** to your Applications folder.
2. Open it. macOS says it can't check the app, because it isn't registered with Apple. Go to
   **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**. This is needed
   once.
3. Overlay opens its settings. Allow Accessibility and Screen Recording, and paste your API key.

Later versions install from Overlay's menu in the menu bar.

If there's no release yet, [build it yourself](#build-it-yourself).

## Use it

- Press **⌃⌥Space** and type what you want to do, such as "export this as a PDF".
- Or hold **⌃⌥Space** and say it. You can also turn on the wake word, "Jarvis", in Settings.
- Hold **⌃⌥D** and draw around something to ask about it.

Overlay puts a box around the next thing to click. When you click it, the next step follows.

## Privacy

- A screenshot of the app you're asking about goes to Claude with your request. Nothing goes
  through our servers.
- Passwords are blacked out on your Mac first, and password managers are never read.
- Speech is recognised on your Mac. Audio is never sent or saved.
- Your API key stays on your Mac, in a file only your account can read.
- Logs hold counts and timings, never what's on screen or what you asked.

## How it works

1. A native Swift helper takes a screenshot of the app you're using and lists its controls from the
   Accessibility tree, plus text read on the Mac when the app lists few.
2. Claude decides the next step and names the control.
3. Overlay works out exactly where that control is and draws a box around it. The AI decides what,
   the system measures where.

| Folder | What's in it |
|---|---|
| `electron/` | The app: panel, settings, guidance, the Claude API (TypeScript, Electron) |
| `native/`, `Sources/` | The macOS helper (Swift). `native/PROTOCOL.md` is how the two talk |
| `Tests/` | The helper's tests |

## Build it yourself

You also need the Xcode Command Line Tools (`xcode-select --install`) and Node 24.

    git clone https://github.com/Pprathmesh24/Overlay.git
    cd Overlay/electron
    npm ci
    scripts/build-app.sh       # builds and installs ~/Applications/Overlay Electron.app

A copy you build doesn't update itself, and macOS asks for the permissions again after each build.

To run the tests: `npm run typecheck && npm test` in `electron/`, and `scripts/test.sh` for the
helper. Every pull request runs them, with a scan for leaked keys, CodeQL, and checks for packages
with known holes.

## License

[MIT](LICENSE)
