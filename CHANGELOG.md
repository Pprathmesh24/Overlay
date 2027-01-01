# Changelog

## Overlay Electron 0.31.0 (2027-01-01)
- Passwords an app doesn't mark as password fields are hidden too. A field labelled "Password" is
  blacked out even when the password is shown. While macOS says a password is being typed and
  Overlay can't find the field, it takes no screenshot and asks you to finish first. Where
  Overlay reads text from the picture, text next to a password label is blacked out.
- Overlay updates itself. A new version downloads quietly, and the menu-bar menu offers
  "Restart to Update".
- Error reports, off until you say yes: the kind of error, where in Overlay's code it happened,
  and the app and macOS versions. Never the screen, requests or the API key. Settings → Privacy.
  They need a place to be sent to, which this build doesn't have yet.
- Builds signed with an Apple Developer ID keep the API key encrypted through the Keychain. Other
  builds keep the private file: without an Apple signature, macOS would ask for your password
  after every update.
- Anyone can build Overlay from its code: without our certificate the app is signed without one.
  A copy built that way doesn't update itself. The code is under the MIT license.
- With no API key, or one Claude refuses, Overlay says where to add it: Settings → API Key.
