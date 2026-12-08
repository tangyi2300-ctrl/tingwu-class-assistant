import Foundation

final class FakeRecorder {
    let id: String
    var prepares = 0, starts = 0, stops = 0
    init(_ id: String) { self.id = id }
}
struct TestFailure: Error { let message: String }
@main struct RecorderLifecycleTests {
    static var checks = 0
    static func check(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        checks += 1; if !condition() { throw TestFailure(message: message) }
    }
    static func begin(_ lifecycle: RecorderLifecycle<FakeRecorder>, _ candidate: FakeRecorder,
                      prepare: Bool = true, start: Bool = true,
                      onStage: (String) throws -> Void = { _ in }) throws {
        try lifecycle.begin(candidate, prepare: { $0.prepares += 1; return prepare },
                            start: { $0.starts += 1; return start },
                            cleanup: { $0.stops += 1 }, onStage: onStage)
    }
    static func main() throws {
        let owner = RecorderLifecycle<FakeRecorder>(), first = FakeRecorder("first")
        try begin(owner, first)
        try check(owner.owns(first), "successful candidate must own the recording")
        try check(first.prepares == 1 && first.starts == 1 && first.stops == 0, "success may not clean up active audio")
        let unused = FakeRecorder("unused")
        do { try begin(owner, unused); throw TestFailure(message: "overlapping start was accepted") }
        catch let error as RecorderLifecycleError { try check(error.code == "RECORDER_BUSY", "busy error must remain explicit") }
        try check(owner.owns(first) && first.stops == 0 && unused.stops == 1, "rejected candidate cleanup may not stop the active object")
        do { try begin(owner, first); throw TestFailure(message: "same active object was accepted twice") }
        catch is RecorderLifecycleError {}
        try check(first.stops == 0, "busy guard must not stop its current or pending object")
        try check(owner.release(first), "current owner must be releasable")
        try check(!owner.release(first), "completion must be idempotent")

        let failed = FakeRecorder("failed")
        do { try begin(owner, failed, start: false); throw TestFailure(message: "record false was accepted") }
        catch let error as RecorderLifecycleError { try check(error.code == "RECORDER_START_FAILED" && error.stage == "starting", "record false must retain its phase") }
        try check(failed.prepares == 1 && failed.starts == 1 && failed.stops == 1 && owner.pending == nil && owner.current == nil, "failed start must close only its candidate and clear ownership")
        let next = FakeRecorder("next"); try begin(owner, next)
        try check(!owner.owns(failed) && !owner.release(failed) && owner.owns(next), "late failed-recorder callbacks may not finish the next recording")
        try check(next.stops == 0, "stale callback may not mutate new audio")
        _ = owner.release(next)

        let unprepared = FakeRecorder("unprepared")
        do { try begin(owner, unprepared, prepare: false); throw TestFailure(message: "prepare false was accepted") }
        catch let error as RecorderLifecycleError { try check(error.stage == "preparing" && error.nativeCode == 4, "prepare failure must be distinguishable") }
        try check(unprepared.starts == 0 && unprepared.stops == 1, "prepare failure must close the file without starting")
        let metadataFailure = FakeRecorder("metadata")
        do { try begin(owner, metadataFailure, onStage: { _ in throw TestFailure(message: "synthetic metadata failure") }); throw TestFailure(message: "metadata failure was ignored") }
        catch is TestFailure {}
        try check(metadataFailure.starts == 0 && metadataFailure.stops == 1 && owner.current == nil, "a failed pre-start metadata write must clean its candidate")

        let during = FakeRecorder("during"), overlapping = FakeRecorder("overlapping")
        try begin(owner, during, onStage: { stage in
            if stage == "preparing" {
                do { try begin(owner, overlapping); throw TestFailure(message: "reentrant start was accepted") }
                catch is RecorderLifecycleError {}
                try check(owner.pending === during && during.stops == 0, "reentrant cleanup must preserve the pending owner")
            }
        })
        try check(owner.owns(during) && overlapping.starts == 0 && overlapping.stops == 1, "only one pending start may reach record")

        var backoff = RecorderStartBackoff()
        for expected in [500.0, 1000.0, 2000.0, 4000.0, 4000.0] {
            backoff.failed(at: 10_000); try check(backoff.remaining(at: 10_000) == expected, "startup cooldown must be bounded")
        }
        try check(backoff.remaining(at: 14_001) == 0, "retries must resume after bounded cooldown")
        backoff.succeeded(); try check(backoff.consecutiveFailures == 0 && backoff.retryAfterAt == nil, "successful recording must reset backoff")
        for reason in ["encoding_error", "unexpected_finish", "unexpected_stop"] {
            try check(isRecoverableRecorderStop(status: "interrupted", reason: reason), "explicit interrupted reason must be recoverable")
            try check(!isRecoverableRecorderStop(status: "saved", reason: reason), "saved audio may not authorize restarting")
        }
        for reason in ["manual", "requested_stop", "process_exit", "process_recovered", "startup_failed", "unknown"] {
            try check(!isRecoverableRecorderStop(status: "interrupted", reason: reason), "user intent and unknown exits may not authorize restarting")
        }
        let original: [String: Any] = ["id": "same-id", "startedAt": 1000.0, "attemptId": "lesson", "recoveryOf": "old-id"]
        let failure: [String: Any] = ["stage": "starting", "message": "record rejected", "code": "RECORDER_START_FAILED"]
        let failedMetadata = recorderStartupFailureMetadata(original, failure: failure, endedAt: 1200, duration: -1)
        try check(failedMetadata["failurePhase"] as? String == "starting" && failedMetadata["endedAt"] as? Double == 1200 && failedMetadata["durationSeconds"] as? Double == 0, "failed metadata must retain error stage and end timestamp")
        try check(failedMetadata["attemptId"] as? String == "lesson" && failedMetadata["recoveryOf"] as? String == "old-id", "diagnostics must preserve the explicit recovery chain")
        let interrupted: [String: Any] = ["id": "same-id", "status": "interrupted", "stopReason": "encoding_error", "recoverable": true, "endedAt": 4321.0, "durationSeconds": 222.0]
        let stopped = recorderRequestedStopMetadata(interrupted, requestedAt: 5000)
        try check(stopped["stopReason"] as? String == "requested_stop" && stopped["recoverable"] as? Bool == false, "explicit stop must revoke recovery authorization")
        try check(stopped["endedAt"] as? Double == 4321 && stopped["durationSeconds"] as? Double == 222 && stopped["status"] as? String == "interrupted", "explicit stop after interruption must preserve the actual audio timing")
        let output: [String: Any] = ["passed": true, "checks": checks, "noAudioAPIUsed": true]
        print(String(data: try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]), encoding: .utf8)!)
    }
}
