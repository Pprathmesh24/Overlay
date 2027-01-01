// Packages and signs the Electron app with @electron/packager. Called by scripts/build-app.sh,
// which passes everything through the environment (see there for what each value is).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const electronDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const required = (name) => {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set (run scripts/build-app.sh)`);
  return value;
};

const pkg = JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8"));
const electronVersion = JSON.parse(readFileSync(join(electronDir, "node_modules", "electron", "package.json"), "utf8")).version;
const helper = env.OVERLAY_HELPER_BINARY || "";
const glass = env.OVERLAY_GLASS_ADDON || "";
const identity = required("OVERLAY_IDENTITY");

const [appPath] = await packager({
  dir: electronDir,
  out: required("OVERLAY_STAGE"),
  platform: "darwin",
  arch: process.arch === "arm64" ? "arm64" : "x64",
  name: pkg.productName,
  appBundleId: "com.overlay.electron",
  helperBundleId: "com.overlay.electron.helper",
  appVersion: pkg.version,
  buildVersion: required("OVERLAY_BUILD"),
  electronVersion,
  asar: true,
  prune: true,
  overwrite: true,
  // Only the compiled app and its production dependencies go in.
  ignore: [
    /^\/(src|test|fake-helper|scripts|coverage|out)(\/|$)/,
    /^\/tsconfig[^/]*\.json$/,
    /^\/vitest\.config\.[cm]?ts$/,
    /^\/\.gitignore$/,
    /^\/README\.md$/,
  ],
  // The helper and the Liquid Glass add-on, next to the app (signed with it).
  extraResource: [helper, glass].filter(Boolean),
  extendInfo: {
    // A menu-bar app: no Dock icon.
    LSUIElement: true,
    // Copied from Resources/Info.plist: the helper runs as part of this app, so macOS shows
    // this app's reasons when it asks for the microphone and speech recognition.
    NSMicrophoneUsageDescription: required("OVERLAY_MIC_TEXT"),
    NSSpeechRecognitionUsageDescription: required("OVERLAY_SPEECH_TEXT"),
    OverlayCommit: required("OVERLAY_COMMIT"),
  },
  osxSign: {
    identity,
    // The local certificate is self-signed, so macOS lists it as "not trusted" and the
    // packager's identity check (valid identities only) wouldn't find it. codesign signs with
    // it all the same.
    identityValidation: false,
    continueOnError: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    // No hardened runtime and no timestamp: see the comment in build-app.sh.
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
  },
});

process.stdout.write(`${appPath}\n`);
