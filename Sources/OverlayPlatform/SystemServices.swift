import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import os
import OverlayCore
import Security
import Speech

public enum Permissions {
    public static var hasAccessibility: Bool { AXIsProcessTrusted() }
    public static var hasScreenRecording: Bool { CGPreflightScreenCaptureAccess() }

    // macOS shows each system prompt only once per app identity and ignores later
    // requests, so each button also opens the matching System Settings page.
    public static func requestAccessibility() {
        // The literal avoids a non-concurrency-safe imported global.
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        openPrivacySettings("Privacy_Accessibility")
    }

    public static func requestScreenRecording() {
        _ = CGRequestScreenCaptureAccess()
        openPrivacySettings("Privacy_ScreenCapture")
    }

    public static var microphone: PermissionState {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: .granted
        case .notDetermined: .notDetermined
        default: .denied
        }
    }

    public static var speechRecognition: PermissionState {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: .granted
        case .notDetermined: .notDetermined
        default: .denied
        }
    }

    /// Everything Overlay needs, as the helper reports it (`permissions.status`).
    public static var status: HelperPermissions {
        HelperPermissions(
            accessibility: hasAccessibility, screenRecording: hasScreenRecording,
            microphone: microphone, speechRecognition: speechRecognition
        )
    }

    /// The system asks only while undecided; after that, only System Settings can change it.
    public static func requestMicrophone() {
        guard microphone == .notDetermined else { return openPrivacySettings("Privacy_Microphone") }
        AVCaptureDevice.requestAccess(for: .audio) { @Sendable _ in }
    }

    public static func requestSpeechRecognition() {
        guard speechRecognition == .notDetermined else { return openPrivacySettings("Privacy_SpeechRecognition") }
        SFSpeechRecognizer.requestAuthorization { @Sendable _ in }
    }

    private static func openPrivacySettings(_ anchor: String) {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
            NSWorkspace.shared.open(url)
        }
    }
}

/// Settings come from UserDefaults, so IT can enforce them through an MDM
/// configuration profile for this bundle id.
public enum AppConfiguration {

    public static var policy: AppPolicy {
        AppPolicy(additionalBlocked: UserDefaults.standard.stringArray(forKey: "BlockedBundleIDs") ?? [])
    }
}
