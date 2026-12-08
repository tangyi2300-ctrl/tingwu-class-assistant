// Independent microphone recorder. Node restarts never stop this process.
import Cocoa
import AVFoundation
import CoreAudio
import Darwin

let fm = FileManager.default
let helperVersion = "0.21.0"
let capabilities = ["preflight", "structuredErrors", "stopReasons", "identityGuard"]
let arguments = CommandLine.arguments
let base = arguments.count > 1 && !arguments[1].hasPrefix("--") ? URL(fileURLWithPath: arguments[1]) : fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/TingwuClassAssistant/data/local")
let recordings = base.appendingPathComponent("Recordings")
func now() -> Double { Date().timeIntervalSince1970 * 1000 }
func writeJSON(_ value: [String: Any], _ url: URL) throws {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]).write(to: url, options: .atomic)
    try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}
func readJSON(_ url: URL) -> [String: Any]? {
    guard let data = try? Data(contentsOf: url) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}
func permission() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .audio) { case .authorized: return "authorized"; case .notDetermined: return "notDetermined"; default: return "denied" }
}
func freeDiskBytes() throws -> Int64 {
    var existing = base
    while !fm.fileExists(atPath: existing.path) && existing.path != "/" { existing.deleteLastPathComponent() }
    return (try fm.attributesOfFileSystem(forPath: existing.path)[.systemFreeSize] as? NSNumber)?.int64Value ?? 0
}
// These property queries neither open an audio stream nor select/change input.
func inputDeviceSnapshot() -> [String: Any] {
    var result: [String: Any] = ["checkedAt": now()]
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var device = AudioDeviceID(0), size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let query = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
    result["defaultInputQueryStatus"] = query
    guard query == noErr else { return result }
    result["defaultDeviceId"] = device
    guard device != kAudioObjectUnknown else { return result }
    for (key, selector) in [("isAlive", kAudioDevicePropertyDeviceIsAlive), ("isRunningSomewhere", kAudioDevicePropertyDeviceIsRunningSomewhere)] {
        var value: UInt32 = 0; address.mSelector = selector; size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value)
        result[key + "QueryStatus"] = status
        if status == noErr { result[key] = value != 0 }
    }
    address.mSelector = kAudioObjectPropertyName
    var name: CFString?; size = UInt32(MemoryLayout<CFString?>.size)
    let nameStatus = withUnsafeMutablePointer(to: &name) { pointer in AudioObjectGetPropertyData(device, &address, 0, nil, &size, UnsafeMutableRawPointer(pointer)) }
    result["nameQueryStatus"] = nameStatus
    if nameStatus == noErr, let name = name { result["name"] = name as String }
    address.mSelector = kAudioDevicePropertyNominalSampleRate
    var rate: Float64 = 0; size = UInt32(MemoryLayout<Float64>.size)
    let rateStatus = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &rate)
    result["sampleRateQueryStatus"] = rateStatus
    if rateStatus == noErr { result["nominalSampleRate"] = rate }
    address.mSelector = kAudioDevicePropertyStreamConfiguration; address.mScope = kAudioDevicePropertyScopeInput
    let channelStatus = AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size)
    result["channelsQueryStatus"] = channelStatus
    if channelStatus == noErr && size >= MemoryLayout<AudioBufferList>.size {
        let storage = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { storage.deallocate() }
        let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, storage)
        result["channelsQueryStatus"] = status
        if status == noErr { result["inputChannels"] = UnsafeMutableAudioBufferListPointer(storage.assumingMemoryBound(to: AudioBufferList.self)).reduce(0) { $0 + Int($1.mNumberChannels) } }
    }
    return result
}
func preflightSnapshot() throws -> [String: Any] {
    let device = inputDeviceSnapshot(), access = permission(), free = try freeDiskBytes()
    let missing = (device["defaultInputQueryStatus"] as? Int32) == noErr && (device["defaultDeviceId"] as? UInt32) == kAudioObjectUnknown
    let unavailable = (device["isAlive"] as? Bool) == false || (device["inputChannels"] as? Int) == 0
    return ["permission": access, "freeDiskBytes": free, "inputDevice": device, "checkedAt": now(), "canAttemptRecording": access == "authorized" && free > 800_000_000 && !missing && !unavailable]
}
func validatePreflight(_ snapshot: [String: Any]) throws {
    guard snapshot["permission"] as? String == "authorized" else { throw RecorderLifecycleError(code: "RECORDER_PERMISSION_DENIED", stage: "preflight", nativeCode: 1, message: "请先在听课搭子授权麦克风。") }
    guard (snapshot["freeDiskBytes"] as? Int64 ?? 0) > 800_000_000 else { throw RecorderLifecycleError(code: "RECORDER_LOW_DISK", stage: "preflight", nativeCode: 3, message: "磁盘可用空间不足 800 MB，请腾出空间后再录音。") }
    let device = snapshot["inputDevice"] as? [String: Any] ?? [:]
    if (device["defaultInputQueryStatus"] as? Int32) == noErr && (device["defaultDeviceId"] as? UInt32) == kAudioObjectUnknown { throw RecorderLifecycleError(code: "RECORDER_NO_INPUT_DEVICE", stage: "preflight", nativeCode: 7, message: "系统当前没有默认输入设备，请检查声音输入设置，稍后会重试。") }
    if (device["isAlive"] as? Bool) == false || (device["inputChannels"] as? Int) == 0 { throw RecorderLifecycleError(code: "RECORDER_INPUT_UNAVAILABLE", stage: "preflight", nativeCode: 8, message: "系统默认输入设备当前不可用，请检查连接，稍后会重试。") }
}
func errorDetails(_ failure: Error, stage: String, recordId: String? = nil, device: [String: Any]? = nil, retryAfterAt: Double? = nil) -> [String: Any] {
    let ns = failure as NSError, typed = failure as? RecorderLifecycleError
    let fallback = stage == "recording" ? "RECORDER_ENCODING_ERROR" : stage == "initializing" ? "RECORDER_INITIALIZE_FAILED" : "RECORDER_METADATA_FAILED"
    var value: [String: Any] = ["code": typed?.code ?? fallback, "stage": typed?.stage ?? stage, "domain": typed == nil ? ns.domain : "Recorder", "nativeCode": typed?.nativeCode ?? ns.code, "message": failure.localizedDescription, "occurredAt": now()]
    if let id = recordId { value["recordId"] = id }; if let d = device { value["inputDevice"] = d }; if let t = retryAfterAt { value["retryAfterAt"] = t }
    if let e = ns.userInfo[NSUnderlyingErrorKey] as? NSError { value["underlying"] = ["domain": e.domain, "nativeCode": e.code, "message": e.localizedDescription] }
    return value
}

final class Recorder: NSObject, AVAudioRecorderDelegate {
    let lifecycle = RecorderLifecycle<AVAudioRecorder>()
    var audio: AVAudioRecorder? { lifecycle.current }
    var active: [String: Any]?, lastFailure: [String: Any]?
    var error = "", lastCommand = ""
    var backoff = RecorderStartBackoff()
    var activity: NSObjectProtocol?, timer: Timer?
    var signals: [DispatchSourceSignal] = []
    func file(_ id: String) -> URL { recordings.appendingPathComponent(id + ".wav") }
    func meta(_ id: String) -> URL { recordings.appendingPathComponent(id + ".json") }
    func saveActive() throws { if let item = active, let id = item["id"] as? String { try writeJSON(item, meta(id)) } }
    func diagnostic(_ event: String, _ details: [String: Any] = [:]) {
        let url = base.appendingPathComponent("recorder-diagnostics.ndjson")
        var value = details; value["event"] = event; value["at"] = now(); value["pid"] = ProcessInfo.processInfo.processIdentifier; value["helperVersion"] = helperVersion
        do {
            let size = (try? fm.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
            if size > 524_288 { let old = url.appendingPathExtension("1"); if fm.fileExists(atPath: old.path) { try fm.removeItem(at: old) }; try fm.moveItem(at: url, to: old) }
            if !fm.fileExists(atPath: url.path) { fm.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
            let handle = try FileHandle(forWritingTo: url); defer { try? handle.close() }; try handle.seekToEnd()
            var data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]); data.append(10); try handle.write(contentsOf: data)
        } catch { /* A diagnostic write never stops recording. */ }
    }
    func recover() {
        for url in (try? fm.contentsOfDirectory(at: recordings, includingPropertiesForKeys: nil)) ?? [] where url.pathExtension == "json" {
            guard var item = readJSON(url), ["recording", "starting"].contains(item["status"] as? String ?? "") else { continue }
            item["phaseBeforeRecovery"] = item["phase"]; item["status"] = "interrupted"; item["phase"] = "interrupted"; item["stopReason"] = "process_recovered"; item["recoverable"] = false; item["recoveredAt"] = now(); item["error"] = "录音进程曾意外退出，已保留写入的音频，请检查完整性。"
            if item["endedAt"] == nil, let id = item["id"] as? String, let modified = (try? fm.attributesOfItem(atPath: file(id).path)[.modificationDate]) as? Date { item["endedAt"] = modified.timeIntervalSince1970 * 1000; item["endedAtSource"] = "audioFileModificationTime" }
            try? writeJSON(item, url); diagnostic("recovered_after_process_exit", ["recordId": item["id"] ?? "unknown"])
        }
    }
    func snapshot() {
        if let audio = audio, audio.isRecording { audio.updateMeters(); active?["durationSeconds"] = audio.currentTime }
        var value: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier, "updatedAt": now(), "permission": permission(), "recording": audio?.isRecording ?? false, "error": error, "protocolVersion": 2, "helperVersion": helperVersion, "recorderVersion": helperVersion, "capabilities": capabilities, "consecutiveStartFailures": backoff.consecutiveFailures]
        value["bundleIdentifier"] = Bundle.main.bundleIdentifier ?? "unknown"
        if let item = active { value["active"] = item }; if let e = lastFailure { value["lastFailure"] = e }; if let t = backoff.retryAfterAt { value["retryAfterAt"] = t }; if let audio = audio { value["level"] = audio.averagePower(forChannel: 0) }
        try? writeJSON(value, base.appendingPathComponent("status.json"))
    }
    func reply(_ id: String, _ message: String, _ failed: Bool = false, details: [String: Any]? = nil, preflight: [String: Any]? = nil) {
        snapshot(); var value: [String: Any] = ["id": id, "ok": !failed, "message": message, "protocolVersion": 2]
        if let d = details { value["error"] = d }; if let p = preflight { value["preflight"] = p }; try? writeJSON(value, base.appendingPathComponent("reply.json"))
    }
    func start(_ id: String, attemptId: String? = nil, recoveryOf: String? = nil) throws {
        guard lifecycle.pending == nil else { throw RecorderLifecycleError(code: "RECORDER_BUSY", stage: "preflight", nativeCode: 6, message: "已有录音正在启动，已保护这次启动，请稍后核对状态。") }
        if audio?.isRecording == true { return }
        if let old = audio { error = "上次录音已停止，已保存原音频后重新准备。"; finish(true, reason: "unexpected_stop", expected: old) }
        guard id.range(of: "^[a-zA-Z0-9-]{1,80}$", options: .regularExpression) != nil, !fm.fileExists(atPath: file(id).path), !fm.fileExists(atPath: meta(id).path) else { throw RecorderLifecycleError(code: "RECORDER_INVALID_ID", stage: "preflight", nativeCode: 2, message: "录音编号无效或记录已存在，已保护原音频和记录。") }
        var stage = "preflight"; var candidate: AVAudioRecorder?
        let device = inputDeviceSnapshot(); let requested = now()
        active = ["id": id, "requestedAt": requested, "startedAt": requested, "status": "starting", "phase": stage, "durationSeconds": 0, "inputDeviceAtStart": device, "recoverable": false]
        if let value = attemptId, value.count <= 120, value.rangeOfCharacter(from: .controlCharacters) == nil { active?["attemptId"] = value }
        if let value = recoveryOf, value.range(of: "^[a-zA-Z0-9-]{1,80}$", options: .regularExpression) != nil { active?["recoveryOf"] = value }
        diagnostic("start_requested", ["recordId": id, "inputDevice": device, "permission": permission()])
        do {
            try saveActive(); let remaining = backoff.remaining(at: now())
            if remaining > 0 { throw RecorderLifecycleError(code: "RECORDER_COOLDOWN", stage: "preflight", nativeCode: 9, message: "麦克风正在释放上次启动资源，请在 \(Int(ceil(remaining / 1000))) 秒后重试。") }
            try validatePreflight(try preflightSnapshot()); stage = "initializing"; active?["phase"] = stage; try saveActive()
            let recorder = try AVAudioRecorder(url: file(id), settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false])
            candidate = recorder; recorder.delegate = self; recorder.isMeteringEnabled = true
            try lifecycle.begin(recorder, prepare: { $0.prepareToRecord() }, start: { $0.record() && $0.isRecording }, cleanup: { value in value.delegate = nil; value.stop() }, onStage: { value in stage = value; self.active?["phase"] = value; try self.saveActive() })
            let started = now() - max(0, recorder.currentTime) * 1000
            active?["startedAt"] = started; active?["recordingStartedAt"] = started; active?["status"] = "recording"; active?["phase"] = "recording"; error = ""; lastFailure = nil; backoff.succeeded()
            do { try saveActive() } catch { self.error = "音频正在录制，但记录保存失败：" + error.localizedDescription }
            activity = ProcessInfo.processInfo.beginActivity(options: [.idleSystemSleepDisabled], reason: "课堂本地录音"); try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file(id).path)
            diagnostic("start_confirmed", ["recordId": id, "startedAt": started, "inputDevice": device])
        } catch {
            if (error as? RecorderLifecycleError)?.code != "RECORDER_COOLDOWN" { backoff.failed(at: now()) }
            let details = errorDetails(error, stage: stage, recordId: id, device: device, retryAfterAt: backoff.retryAfterAt); self.error = error.localizedDescription; lastFailure = details
            active = recorderStartupFailureMetadata(active ?? ["id": id], failure: details, endedAt: now(), duration: candidate?.currentTime ?? 0)
            try? saveActive(); diagnostic("start_failed", details); throw error
        }
    }
    func finish(_ interrupted: Bool = false, reason: String = "requested_stop", expected: AVAudioRecorder? = nil) {
        guard let recorder = audio, expected == nil || expected === recorder, lifecycle.release(recorder) else { return }
        let duration = max(0, recorder.currentTime)
        // Detach and release ownership before stop can enqueue an old callback.
        recorder.delegate = nil; recorder.stop(); if let a = activity { ProcessInfo.processInfo.endActivity(a); activity = nil }
        let status = interrupted ? "interrupted" : "saved"
        active?["durationSeconds"] = duration; active?["endedAt"] = now(); active?["endedAtSource"] = "recorderStop"; active?["status"] = status; active?["phase"] = status; active?["stopReason"] = reason; active?["recoverable"] = isRecoverableRecorderStop(status: status, reason: reason)
        if interrupted { active?["error"] = error.isEmpty ? "录音异常中断，已保留音频。" : error; if let failure = lastFailure, failure["recordId"] as? String == active?["id"] as? String { active?["failure"] = failure; active?["failurePhase"] = "recording" } }
        do { try saveActive() } catch { self.error = "音频已保留，但记录保存失败：" + error.localizedDescription }
        diagnostic(interrupted ? "recording_interrupted" : "recording_saved", ["recordId": active?["id"] ?? "unknown", "stopReason": reason, "durationSeconds": duration]); snapshot()
    }
    func requestedStop(_ id: String) throws {
        guard id == active?["id"] as? String else { throw RecorderLifecycleError(code: "RECORDER_WRONG_ACTIVE", stage: "stopping", nativeCode: 11, message: "当前录音已变化，请重新查看后结束。") }
        if audio != nil { finish(); return }
        if active?["status"] as? String == "interrupted" {
            active = recorderRequestedStopMetadata(active ?? [:], requestedAt: now()); try saveActive(); diagnostic("requested_stop_after_interruption", ["recordId": id]); snapshot()
        }
    }
    func onMain(_ work: @escaping () -> Void) { if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) } }
    func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        onMain { [weak self] in
            guard let self = self else { return }
            guard self.lifecycle.owns(recorder) else { self.diagnostic("ignored_stale_encoding_callback", ["recordId": recorder.url.deletingPathExtension().lastPathComponent, "message": error?.localizedDescription ?? "no underlying error supplied"]); return }
            self.error = error?.localizedDescription ?? "录音编码异常，已保留音频。"
            self.lastFailure = errorDetails(error ?? RecorderLifecycleError(code: "RECORDER_ENCODING_ERROR", stage: "recording", nativeCode: 10, message: self.error), stage: "recording", recordId: self.active?["id"] as? String, device: inputDeviceSnapshot()); self.finish(true, reason: "encoding_error", expected: recorder)
        }
    }
    func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        onMain { [weak self] in
            guard let self = self else { return }
            guard self.lifecycle.owns(recorder) else { self.diagnostic("ignored_stale_finish_callback", ["recordId": recorder.url.deletingPathExtension().lastPathComponent, "successfully": flag]); return }
            self.error = "麦克风录制意外结束，请检查音频。"; self.lastFailure = errorDetails(RecorderLifecycleError(code: "RECORDER_UNEXPECTED_FINISH", stage: "recording", nativeCode: 12, message: self.error), stage: "recording", recordId: self.active?["id"] as? String, device: inputDeviceSnapshot()); self.finish(true, reason: "unexpected_finish", expected: recorder)
        }
    }
    func tick() {
        if let recorder = audio, !recorder.isRecording { error = "麦克风录制已中断，请检查输入设备。"; lastFailure = errorDetails(RecorderLifecycleError(code: "RECORDER_UNEXPECTED_STOP", stage: "recording", nativeCode: 13, message: error), stage: "recording", recordId: active?["id"] as? String, device: inputDeviceSnapshot()); finish(true, reason: "unexpected_stop", expected: recorder) }
        if let command = readJSON(base.appendingPathComponent("command.json")), let id = command["id"] as? String, id != lastCommand {
            lastCommand = id
            if (command["expiresAt"] as? Double ?? 0) < now() { reply(id, "操作已过期，请重试。", true); return }
            switch command["action"] as? String {
            case "permission": AVCaptureDevice.requestAccess(for: .audio) { allowed in DispatchQueue.main.async { self.reply(id, allowed ? "麦克风已授权" : "麦克风未授权，请在系统设置允许听课搭子录音。", !allowed) } }
            case "preflight":
                do { let checks = try preflightSnapshot(); try validatePreflight(checks); reply(id, "录音准备检查通过，尚未启动录音", preflight: checks) } catch { let d = errorDetails(error, stage: "preflight", device: inputDeviceSnapshot()); diagnostic("preflight_failed", d); reply(id, error.localizedDescription, true, details: d) }
            case "start":
                do { try start(command["recordId"] as? String ?? "", attemptId: command["attemptId"] as? String, recoveryOf: command["recoveryOf"] as? String); reply(id, "本地录音已开始") } catch { self.error = error.localizedDescription; let d = lastFailure?["message"] as? String == self.error ? lastFailure! : errorDetails(error, stage: "preflight"); reply(id, self.error, true, details: d) }
            case "stop": do { try requestedStop(command["recordId"] as? String ?? ""); reply(id, "本地录音已保存") } catch { reply(id, error.localizedDescription, true, details: errorDetails(error, stage: "stopping")) }
            default: reply(id, "未知操作", true)
            }
        }
        snapshot()
    }
    func run() {
        recover(); snapshot(); timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in self.tick() }
        for code in [SIGTERM, SIGINT] { signal(code, SIG_IGN); let source = DispatchSource.makeSignalSource(signal: code, queue: .main); source.setEventHandler { self.error = "录音进程退出，已保存音频。"; self.finish(true, reason: "process_exit"); exit(0) }; source.resume(); signals.append(source) }
    }
}
func probeReport(_ mode: String) -> [String: Any] {
    var value: [String: Any] = ["mode": mode, "checkedAt": now(), "permission": permission(), "helperVersion": helperVersion, "recorderVersion": helperVersion, "protocolVersion": 2, "capabilities": capabilities, "pid": ProcessInfo.processInfo.processIdentifier, "bundleIdentifier": Bundle.main.bundleIdentifier ?? "unknown", "bundleVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") ?? "unknown", "bundlePath": Bundle.main.bundlePath, "inputDevice": inputDeviceSnapshot(), "audioRecorderCreated": false, "recordingStarted": false]
    if let checks = try? preflightSnapshot() { value["preflight"] = checks }; return value
}
@main struct LocalRecorderApplication {
    static func main() throws {
        // Identity/TCC probes exit BEFORE mkdir, flock, recover, or recorder init.
        if arguments.count > 1 && ["--probe", "--request-permission"].contains(arguments[1]) {
            guard arguments.count == 3 else { exit(64) }
            let mode = arguments[1], output = URL(fileURLWithPath: arguments[2]); let app = NSApplication.shared; app.setActivationPolicy(.accessory)
            if mode == "--probe" { try writeJSON(probeReport(mode), output); return }
            AVCaptureDevice.requestAccess(for: .audio) { _ in DispatchQueue.main.async { do { try writeJSON(probeReport(mode), output); exit(0) } catch { exit(1) } } }; app.run(); return
        }
        try fm.createDirectory(at: recordings, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let lockFD = Darwin.open(base.appendingPathComponent("recorder.lock").path, O_CREAT | O_RDWR, 0o600)
        guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { exit(0) }
        let app = NSApplication.shared; app.setActivationPolicy(.accessory); let recorder = Recorder(); recorder.run(); app.run()
    }
}
