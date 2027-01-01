// swift-tools-version:6.2
import PackageDescription

let package = Package(
    name: "Overlay",
    // macOS 26 is required for Liquid Glass.
    platforms: [.macOS(.v26)],
    dependencies: [
        // On-device speech for spoken steps (Paradee, an 8M-parameter Kokoro distill). Apache-2.0,
        // no GPL in its English front end. Only the TTS part is built.
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.4", traits: ["TTS"]),
    ],
    targets: [
        // Pure logic: no AppKit, no system permissions, fully unit-testable.
        .target(name: "OverlayCore"),
        // macOS integrations: Accessibility, ScreenCaptureKit, Keychain.
        .target(name: "OverlayPlatform", dependencies: ["OverlayCore", .product(name: "FluidAudio", package: "FluidAudio")]),
        // The Electron app's native helper for macOS: JSON lines over stdio (native/PROTOCOL.md).
        // A bare executable, so its Info.plist (version, usage descriptions) is linked into it.
        .executableTarget(
            name: "OverlayHelper", dependencies: ["OverlayCore", "OverlayPlatform"], path: "native/macos/OverlayHelper",
            exclude: ["Info.plist"],
            linkerSettings: [.unsafeFlags([
                "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist",
                "-Xlinker", Context.packageDirectory + "/native/macos/OverlayHelper/Info.plist",
            ])]
        ),
        .testTarget(name: "OverlayCoreTests", dependencies: ["OverlayCore"]),
    ]
)
