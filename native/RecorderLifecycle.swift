import Foundation

struct RecorderLifecycleError: LocalizedError {
    let code: String
    let stage: String
    let nativeCode: Int
    let message: String
    var errorDescription: String? { message }
}

// The real recorder and the no-microphone tests share this ownership policy.
// A failed candidate is cleaned up by identity, never through the current slot.
final class RecorderLifecycle<Handle: AnyObject> {
    private(set) var current: Handle?
    private(set) var pending: Handle?

    func owns(_ candidate: Handle) -> Bool { current === candidate }

    func begin(_ candidate: Handle,
               prepare: (Handle) -> Bool,
               start: (Handle) -> Bool,
               cleanup: (Handle) -> Void,
               onStage: (String) throws -> Void = { _ in }) throws {
        guard current == nil && pending == nil else {
            if current !== candidate && pending !== candidate { cleanup(candidate) }
            throw RecorderLifecycleError(code: "RECORDER_BUSY", stage: "preflight", nativeCode: 6,
                                         message: "已有录音正在启动或录制，已保护当前录音。")
        }
        pending = candidate
        do {
            try onStage("preparing")
            guard prepare(candidate) else {
                throw RecorderLifecycleError(code: "RECORDER_PREPARE_FAILED", stage: "preparing", nativeCode: 4,
                                             message: "麦克风尚未准备好，本次未开始录音，稍后会重试。")
            }
            try onStage("starting")
            guard start(candidate) else {
                throw RecorderLifecycleError(code: "RECORDER_START_FAILED", stage: "starting", nativeCode: 5,
                                             message: "麦克风启动失败，本次未确认录音，稍后会重试。")
            }
            pending = nil
            current = candidate
        } catch {
            if pending === candidate { pending = nil }
            cleanup(candidate)
            throw error
        }
    }

    @discardableResult
    func release(_ candidate: Handle) -> Bool {
        guard current === candidate else { return false }
        current = nil
        return true
    }
}

struct RecorderStartBackoff {
    private(set) var consecutiveFailures = 0
    private(set) var retryAfterAt: Double?

    mutating func failed(at timestamp: Double) {
        consecutiveFailures += 1
        let delay = min(4_000.0, 500.0 * pow(2.0, Double(min(consecutiveFailures - 1, 3))))
        retryAfterAt = timestamp + delay
    }

    mutating func succeeded() {
        consecutiveFailures = 0
        retryAfterAt = nil
    }

    func remaining(at timestamp: Double) -> Double { max(0, (retryAfterAt ?? 0) - timestamp) }
}

func isRecoverableRecorderStop(status: String, reason: String) -> Bool {
    status == "interrupted" && ["encoding_error", "unexpected_finish", "unexpected_stop"].contains(reason)
}

func recorderStartupFailureMetadata(_ previous: [String: Any], failure: [String: Any], endedAt: Double, duration: Double) -> [String: Any] {
    var item = previous
    item["status"] = "failed"; item["phase"] = "failed"; item["failurePhase"] = failure["stage"] ?? "preflight"
    item["error"] = failure["message"] ?? "录音启动失败，原文件已保留。"; item["failure"] = failure
    item["endedAt"] = endedAt; item["durationSeconds"] = max(0, duration)
    item["stopReason"] = "startup_failed"; item["recoverable"] = false
    return item
}

func recorderRequestedStopMetadata(_ previous: [String: Any], requestedAt: Double) -> [String: Any] {
    guard previous["status"] as? String == "interrupted" else { return previous }
    var item = previous
    item["previousStopReason"] = item["stopReason"]; item["stopReason"] = "requested_stop"
    item["recoverable"] = false; item["stopRequestedAt"] = requestedAt
    return item
}
