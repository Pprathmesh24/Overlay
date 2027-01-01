import Foundation
import os
import OverlayCore

/// Writes protocol lines to the app in order, one whole line at a time, off the main thread:
/// a capture is a few megabytes, and the pipe takes it only as fast as the app reads.
final class HelperOutput: Sendable {
    private let fd: Int32
    private let queue = DispatchQueue(label: "com.overlay.guide.helper.output", qos: .userInitiated)
    private let closed = OSAllocatedUnfairLock(initialState: false)
    private let onClosed: @Sendable () -> Void

    private init(fd: Int32, onClosed: @escaping @Sendable () -> Void) {
        self.fd = fd
        self.onClosed = onClosed
    }

    /// Keeps the real stdout for protocol lines and points the process's stdout at /dev/null, so
    /// nothing a framework prints can break a line. `onClosed` runs once if the app stops reading.
    static func claimStandardOutput(onClosed: @escaping @Sendable () -> Void) -> HelperOutput {
        let protocolFD = dup(STDOUT_FILENO)
        _ = fcntl(protocolFD, F_SETFD, FD_CLOEXEC)
        let null = open("/dev/null", O_WRONLY)
        if null >= 0 {
            dup2(null, STDOUT_FILENO)
            close(null)
        }
        return HelperOutput(fd: protocolFD, onClosed: onClosed)
    }

    func send(_ line: Data) {
        queue.async { [self] in
            guard !closed.withLock({ $0 }) else { return }
            guard writeAll(line) else {
                closed.withLock { $0 = true }
                onClosed()
                return
            }
        }
    }

    /// Waits until everything sent so far is written, before the helper exits.
    func flush() {
        queue.sync {}
    }

    private func writeAll(_ data: Data) -> Bool {
        data.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return true }
            var offset = 0
            while offset < raw.count {
                let written = write(fd, base + offset, raw.count - offset)
                if written > 0 {
                    offset += written
                } else if written < 0, errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
    }
}

/// Reads the app's requests on a thread of its own, so a waiting read never holds up the main
/// thread. Each line comes with when it arrived, for `capture`'s `totalMs`.
enum HelperInput {
    static func start(
        onLine: @escaping @Sendable (HelperLineReader.Line, ContinuousClock.Instant) -> Void, onEnd: @escaping @Sendable () -> Void
    ) {
        let thread = Thread {
            var reader = HelperLineReader()
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            while true {
                let count = buffer.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
                if count > 0 {
                    let arrived = ContinuousClock.now
                    for line in reader.append(Data(buffer[0 ..< count])) { onLine(line, arrived) }
                } else if count < 0, errno == EINTR {
                    continue
                } else {
                    break // 0: the app closed stdin (it quit or crashed). Below 0: it can't be read.
                }
            }
            for line in reader.finish() { onLine(line, .now) }
            onEnd()
        }
        thread.name = "OverlayHelper stdin"
        thread.qualityOfService = .userInitiated
        thread.start()
    }
}
