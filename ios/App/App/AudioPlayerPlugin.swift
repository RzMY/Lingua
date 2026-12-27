import AVFoundation
import CryptoKit
import MediaPlayer
import Capacitor
import WebKit
import UIKit

/// Only one exact seek runs at a time. Snapshots always expose the newest requested position.
struct PlaybackSeeks {
    struct Request: Equatable {
        let id: UInt64
        let position: Double
    }
    enum Completion: Equatable {
        case stale, next(Request), landed, cancelled
    }

    private var sequence: UInt64 = 0
    private var active: Request?
    private var latest: Request?
    var target: Double? { latest?.position }

    mutating func enqueue(_ position: Double) -> Request? {
        sequence &+= 1
        let request = Request(id: sequence, position: position)
        latest = request
        guard active == nil else { return nil }
        active = request
        return request
    }

    mutating func complete(_ request: Request, finished: Bool) -> Completion {
        guard active == request, let target = latest else { return .stale }
        // A successful seek also satisfies a newer request for the exact same point.
        if target.id != request.id && (!finished || target.position != request.position) {
            active = target
            return .next(target)
        }
        active = nil
        latest = nil
        return finished ? .landed : .cancelled
    }
}

/// Each upload owns its descriptor. Only its serial queue decodes chunks,
/// advances the byte offset and closes the file, even when the page leaves.
private final class PlaybackWriter {
    private let queue = DispatchQueue(label: "Lingua.PlaybackWriter", qos: .userInitiated)
    private let expectedBytes: Int
    private var writtenBytes = 0
    private var handle: FileHandle?

    init(file: URL, size: Int) throws {
        expectedBytes = size
        handle = try FileHandle(forWritingTo: file)
    }

    func append(_ call: CAPPluginCall) {
        queue.async {
            guard let handle = self.handle, call.getInt("offset") == self.writtenBytes,
                  let encoded = call.getString("data"), encoded.utf8.count <= 700000,
                  let data = Data(base64Encoded: encoded), !data.isEmpty, data.count <= 512 * 1024,
                  data.count <= self.expectedBytes - self.writtenBytes else {
                call.reject("音频分块不完整"); return
            }
            do { try handle.write(contentsOf: data); self.writtenBytes += data.count; call.resolve() }
            catch {
                if (error as NSError).code == NSFileWriteOutOfSpaceError {
                    call.reject("本地空间不足，原媒体已保留。请腾出空间后重试", "MEDIA_CACHE_SPACE")
                } else { call.reject("媒体写入失败：\(error.localizedDescription)") }
            }
        }
    }

    func finish(_ call: CAPPluginCall, ready: @escaping () -> Void) {
        queue.async {
            guard let handle = self.handle, self.writtenBytes == self.expectedBytes else {
                call.reject("音频尚未传输完整"); return
            }
            do { try handle.close(); self.handle = nil }
            catch { call.reject("音频文件写入失败"); return }
            DispatchQueue.main.async(execute: ready)
        }
    }

    func cancel() {
        queue.async { try? self.handle?.close(); self.handle = nil }
    }
}

/// File-backed audio playback lives outside WKWebView, including when the web process is suspended.
@objc(AudioPlayerPlugin)
final class AudioPlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "AudioPlayerPlugin"
    let jsName = "AudioPlayer"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "capabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardMediaCache", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "libraryRecovery", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "begin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "append", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "command", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise)
    ]
    private static weak var instance: AudioPlayerPlugin?
    private(set) var player: AVPlayer?
    private var file: URL?, writer: PlaybackWriter?
    // file owns a disposable upload until the last validated byte has been published.
    private var cacheDestination: URL?
    // A cache may be replaced while AVPlayer is still reading it. Keep the
    // file alive until stopPlayback has released the player and its item.
    private var pendingCacheRemoval: URL?
    private var pendingRecovery: (home: String, expires: TimeInterval)?
    private var session = "", title = ""
    private var revision = 0, serial = 0
    private var desiredRate: Float = 1
    private var desiredPlaying = false, ended = false, interrupted = false, resumeAfterInterruption = false
    private var pendingStart: Double?
    private var startObserver: Any?
    private var seeks = PlaybackSeeks()
    private var loopStart: Double?, loopEnd: Double?, repeatAll = false
    private var readyCall: CAPPluginCall?, readyTimeout: DispatchWorkItem?
    // A suspended WebView may miss the error event. Retain the stopped clock
    // and reason until release/begin, without retaining the failed AVPlayer.
    private var failure: (code: String, message: String, position: Double, duration: Double)?
    private var lastNowPlaying: (String, Double, Float, Double)?
    private var observations: [NSKeyValueObservation] = []
    private var notifications: [NSObjectProtocol] = []
    private var remoteTargets: [(MPRemoteCommand, Any)] = []
    private var timeObserver: Any?
    private var appActive = true

    #if DEBUG
    private func traceAudio(_ event: String) {
        guard let player = player else { return }
        let pos = String(format: "%.3f", player.currentTime().seconds)
        let category = AVAudioSession.sharedInstance().category.rawValue
        let wait = player.reasonForWaitingToPlay?.rawValue ?? "-"
        let state = "rev=\(revision) serial=\(serial) desired=\(desiredPlaying) interrupted=\(interrupted) resume=\(resumeAfterInterruption)"
        let actual = "status=\(player.timeControlStatus.rawValue) rate=\(player.rate) pos=\(pos) seeking=\(seeks.target != nil)"
        NSLog("[LinguaPlayback] %@", "\(event) \(state) \(actual) wait=\(wait) category=\(category)")
    }
    #endif

    @objc func capabilities(_ call: CAPPluginCall) {
        call.resolve(["videoAudio": true, "sharedFileVersion": 1, "libraryRecovery": true])
    }

    // One user action, scoped to this WebView. WebKit can lose sessionStorage
    // together with IndexedDB, so the request must survive document navigation.
    @objc func libraryRecovery(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let home = call.getString("home"), UUID(uuidString: home) != nil else {
                call.reject("首页标识无效"); return
            }
            let now = ProcessInfo.processInfo.systemUptime
            if call.getBool("consume") == true {
                let request = self.pendingRecovery
                self.pendingRecovery = nil
                call.resolve(["reload": request?.home == home && (request?.expires ?? 0) >= now])
            } else {
                self.pendingRecovery = (home, now + 8)
                call.resolve()
            }
        }
    }

    private var cacheFolder: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("LinguaPlaybackCache", isDirectory: true)
    }
    private func cacheID(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private func pruneCache(track: String? = nil, keeping: URL? = nil) {
        let prefix = track.map { cacheID($0) + "-" }
        guard let entries = try? FileManager.default.contentsOfDirectory(at: cacheFolder,
            includingPropertiesForKeys: nil) else { return }
        for url in entries where url != keeping && url != file {
            if let prefix = prefix, !url.lastPathComponent.hasPrefix(prefix) { continue }
            try? FileManager.default.removeItem(at: url)
        }
    }
    @objc func discardMediaCache(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let track = call.getString("track"), !track.isEmpty else { call.reject("媒体标识无效"); return }
            // Keep a file currently owned by AVPlayer until release. Removing
            // an open cache immediately can turn an otherwise healthy session
            // into a decode error on iOS.
            let current = self.cacheDestination?.lastPathComponent.hasPrefix(self.cacheID(track) + "-") == true
                ? self.cacheDestination : nil
            self.pruneCache(track: track, keeping: current)
            if let current = current {
                self.pendingCacheRemoval = current
                if self.player == nil { self.cleanup() }
            }
            call.resolve()
        }
    }

    static func clock(session: String) -> (position: Double, duration: Double, rate: Double, paused: Bool)? {
        guard let audio = instance, audio.session == session,
              audio.failure != nil || audio.player?.currentItem?.status == .readyToPlay else { return nil }
        let elapsed = audio.position
        return (elapsed, audio.duration, Double(audio.desiredRate), audio.playbackPaused || audio.waiting(at: elapsed))
    }
    private var duration: Double {
        if let failure = failure { return failure.duration }
        let value = player?.currentItem?.duration.seconds ?? 0
        return value.isFinite ? max(0, value) : 0
    }
    private var position: Double {
        if let failure = failure { return failure.position }
        let value = seeks.target ?? player?.currentTime().seconds ?? 0
        return value.isFinite ? max(0, value) : 0
    }
    private func waiting(at elapsed: Double) -> Bool {
        guard let player = player else { return false }
        if player.timeControlStatus == .waitingToPlayAtSpecifiedRate { return true }
        // AVPlayer can report .playing before its clock moves after a seek.
        // Don't let WebKit extrapolate through that initial output delay.
        guard let start = pendingStart, player.timeControlStatus == .playing else { return false }
        return elapsed <= start
    }
    // AVPlayer can pause independently of a bridge command. Keep the play intent
    // for interruption recovery and in-flight seeks, but report a real stop to the UI.
    private var playbackPaused: Bool {
        guard desiredPlaying, !interrupted, !ended else { return true }
        guard seeks.target == nil, let player = player, player.currentItem?.status == .readyToPlay else { return false }
        return player.timeControlStatus == .paused && player.rate == 0
    }
    private func snapshot() -> [String: Any] {
        serial += 1
        let elapsed = position
        var state: [String: Any] = ["session": session, "serial": serial, "revision": revision,
                "position": elapsed, "duration": duration, "rate": desiredRate,
                "paused": playbackPaused, "ended": ended,
                "waiting": waiting(at: elapsed), "seeking": seeks.target != nil,
                "ready": player?.currentItem?.status == .readyToPlay]
        if let failure = failure {
            state["event"] = "error"
            state["code"] = failure.code
        }
        return state
    }
    private func publish(_ event: String = "timeupdate") {
        guard player != nil else { return }
        updateNowPlaying()
        guard appActive || event != "timeupdate" else { return }
        var state = snapshot(); state["event"] = event
        #if DEBUG
        if event != "timeupdate" {
            traceAudio("emit=\(event) paused=\(state["paused"] as? Bool ?? true)")
        }
        #endif
        notifyListeners("stateChanged", data: state)
    }
    private func matches(_ call: CAPPluginCall) -> Bool {
        guard call.getString("session") == session, !session.isEmpty else {
            call.reject("音频会话已更换", "AUDIO_STALE"); return false
        }
        return true
    }

    @objc func begin(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("session"), UUID(uuidString: id) != nil,
                  let size = call.getInt("size"), size > 0 else { call.reject("音频文件无效"); return }
            self.cleanup()
            do {
                let ext = call.getString("extension")?.lowercased() ?? "m4a"
                // Keep the original container hint. AVPlayer still decides codec support.
                let supportedExtensions = [
                    "mp3", "m4a", "m4b", "mp4", "m4v", "mov", "wav", "aac", "flac",
                    "aiff", "aif", "caf", "ogg", "opus", "webm", "wma"
                ]
                let safeExt = supportedExtensions.contains(ext) ? ext : "m4a"
                self.session = id
                self.title = call.getString("title") ?? "Lingua"
                AudioPlayerPlugin.instance = self
                let manager = FileManager.default
                let file: URL
                if let key = call.getString("cacheKey"), !key.isEmpty,
                   let track = call.getString("track"), !track.isEmpty {
                    let folder = self.cacheFolder
                    try manager.createDirectory(at: folder, withIntermediateDirectories: true)
                    let target = folder.appendingPathComponent(self.cacheID(track) + "-" + self.cacheID(key))
                        .appendingPathExtension(safeExt)
                    let hit = (try? target.resourceValues(forKeys: [.fileSizeKey]).fileSize) == size
                    self.pruneCache(keeping: hit ? target : nil)
                    self.cacheDestination = target
                    if hit {
                        self.file = target
                        call.resolve(["hit": true]); return
                    }
                    if let space = try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
                        .volumeAvailableCapacityForImportantUsage, space < Int64(size) {
                        self.cleanup()
                        call.reject("视频缓存需要约 " + String((size - 1) / 1048576 + 1) + " MiB，请腾出空间后重试",
                                    "MEDIA_CACHE_SPACE"); return
                    }
                    file = folder.appendingPathComponent(id + ".part")
                } else {
                    let folder = manager.urls(for: .cachesDirectory, in: .userDomainMask)[0]
                        .appendingPathComponent("LinguaPlayback", isDirectory: true)
                    try manager.createDirectory(at: folder, withIntermediateDirectories: true)
                    for item in try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
                        try? manager.removeItem(at: item)
                    }
                    file = folder.appendingPathComponent(id).appendingPathExtension(safeExt)
                }
                guard FileManager.default.createFile(atPath: file.path, contents: nil,
                    attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]) else {
                    self.cleanup(); call.reject("无法准备本地媒体文件"); return
                }
                self.file = file; self.writer = try PlaybackWriter(file: file, size: size)
                call.resolve(["hit": false])
            } catch { self.cleanup(); call.reject("无法准备音频：\(error.localizedDescription)") }
        }
    }
    @objc func append(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.matches(call) else { return }
            guard let writer = self.writer else { call.reject("音频分块不完整"); return }
            writer.append(call)
        }
    }
    @objc func prepare(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.matches(call) else { return }
            if let cached = self.cacheDestination, self.file == cached, self.player == nil {
                self.preparePlayer(cached, call); return
            }
            guard let writer = self.writer, let file = self.file else {
                call.reject("音频尚未传输完整"); return
            }
            writer.finish(call) {
                guard self.writer === writer else { call.reject("音频会话已更换", "AUDIO_STALE"); return }
                self.writer = nil
                if let target = self.cacheDestination {
                    do {
                        // Same directory, closed and length-checked by PlaybackWriter.
                        try FileManager.default.moveItem(at: file, to: target)
                        self.file = target
                    } catch {
                        self.cleanup()
                        call.reject("无法保存视频缓存，请检查可用空间后重试"); return
                    }
                }
                self.preparePlayer(self.cacheDestination ?? file, call)
            }
        }
    }
    private func preparePlayer(_ file: URL, _ call: CAPPluginCall) {
        let item = AVPlayerItem(url: file)
        item.allowedAudioSpatializationFormats = []
        item.audioTimePitchAlgorithm = .timeDomain
        let player = AVPlayer(playerItem: item)
        player.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        self.player = player; self.readyCall = call
        self.observations = [
            item.observe(\.status, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.readyChanged(player) }
            },
            player.observe(\.status, options: [.new]) { [weak self] player, _ in
                DispatchQueue.main.async { self?.readyChanged(player) }
            },
            player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async {
                    guard let self = self, self.player === player else { return }
                    self.publish(self.waiting(at: self.position) ? "waiting" : "state")
                }
            }
        ]
        self.timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.1, preferredTimescale: 600), queue: .main) { [weak self] _ in
            guard let self = self, self.player === player else { return }
            if let start = self.pendingStart, self.position > start { self.clearPendingStart() }
            if self.desiredPlaying, !self.interrupted, self.seeks.target == nil, let start = self.loopStart, let end = self.loopEnd,
               self.position >= end || self.position < start - 0.2 {
                self.seek(start); return
            }
            self.publish()
        }
        self.installSystemControls(item)
        let task = DispatchWorkItem { [weak self] in
            guard let self = self, self.player === player, let pending = self.readyCall else { return }
            self.readyCall = nil; pending.reject("音频准备超时"); self.cleanup()
        }
        self.readyTimeout = task
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: task)
        self.readyChanged(player)
    }
    private func readyChanged(_ expected: AVPlayer) {
        guard player === expected else { return }
        if expected.status == .failed || expected.currentItem?.status == .failed {
            let error = expected.currentItem?.error ?? expected.error
            failPlayback(error?.localizedDescription ?? "不支持此音频格式")
        } else if expected.currentItem?.status == .readyToPlay, let call = readyCall {
            // WebKit renders the frames; this player owns only the sound and clock.
            // Disable video tracks to avoid an invisible video presentation in background.
            expected.currentItem?.tracks.forEach { track in
                if track.assetTrack?.mediaType == .video { track.isEnabled = false }
            }
            readyCall = nil; readyTimeout?.cancel(); readyTimeout = nil
            var state = snapshot()
            if let url = cacheDestination { state["path"] = url.absoluteString }
            call.resolve(state); publish("loadedmetadata")
        }
    }
    private func failPlayback(_ message: String, code: String = "AUDIO_DECODE") {
        // A same-size cache can still be corrupt or unsupported. Do not let a
        // decode failure turn that bad copy into a permanent cache hit.
        if code == "AUDIO_DECODE" { cacheDestination = nil }
        if let call = readyCall {
            readyCall = nil
            cleanup()
            call.reject(message, code)
            return
        }
        // A pending seek is a requested target, not a confirmed playback position.
        seeks = PlaybackSeeks()
        failure = (code, message, position, duration)
        stopPlayback()
        notifyListeners("stateChanged", data: snapshot())
    }
    @objc func command(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.matches(call) else { return }
            if let failure = self.failure {
                call.reject(failure.message, failure.code, nil, ["state": self.snapshot()])
                return
            }
            guard self.player != nil else { call.reject("音频尚未准备好"); return }
            let revision = call.getInt("revision") ?? 0
            guard revision > self.revision else { call.resolve(self.snapshot()); return }
            self.revision = revision
            #if DEBUG
            self.traceAudio("command=\(call.getString("action") ?? "-")")
            #endif
            do {
                switch call.getString("action") {
                case "play": try self.play()
                case "pause": self.pause()
                case "seek": self.seekFromControl(call.getDouble("position") ?? self.position)
                case "rate":
                    let rate = call.getDouble("rate") ?? 1
                    guard rate.isFinite, rate >= 0.1, rate <= 4 else { call.reject("播放速度无效"); return }
                    self.desiredRate = Float(rate)
                    if !self.playbackPaused && self.seeks.target == nil { self.player?.rate = self.desiredRate }
                    self.publish("ratechange")
                case "metadata": self.title = call.getString("title") ?? self.title; self.updateNowPlaying()
                case "volume":
                    let volume = call.getDouble("volume") ?? 1
                    guard volume.isFinite else { call.reject("音量无效"); return }
                    self.player?.volume = Float(max(0, min(1, volume)))
                    self.player?.isMuted = call.getBool("muted") ?? false
                case "loop":
                    let start = call.getDouble("start"), end = call.getDouble("end")
                    if let start = start, let end = end, start.isFinite, end.isFinite, start >= 0,
                       min(end, self.duration) > start {
                        self.loopStart = start; self.loopEnd = min(end, self.duration)
                    } else { self.loopStart = nil; self.loopEnd = nil }
                    self.repeatAll = call.getBool("all") ?? false
                default: call.reject("未知播放指令"); return
                }
                call.resolve(self.snapshot())
            } catch {
                #if DEBUG
                let ns = error as NSError
                self.traceAudio("command.failed domain=\(ns.domain) code=\(ns.code)")
                #endif
                self.desiredPlaying = false; self.publish("pause"); call.reject(error.localizedDescription)
            }
        }
    }
    private func play() throws {
        try PlaybackSession.activate()
        // A successful activation supersedes an earlier interruption, even if its end is late.
        interrupted = false; resumeAfterInterruption = false
        desiredPlaying = true; ended = false
        if duration > 0 && position >= duration - 0.01 { seek(0) }
        else if seeks.target == nil, let player = player { startPlayer(player) }
        publish("play")
    }
    private func clearPendingStart() {
        if let observer = startObserver { player?.removeTimeObserver(observer) }
        startObserver = nil
        pendingStart = nil
    }
    private func startPlayer(_ player: AVPlayer) {
        if player.timeControlStatus != .playing {
            clearPendingStart()
            let start = position
            pendingStart = start
            // Publish actual clock movement before the next 100 ms progress tick.
            // A boundary follows the media clock even if output is still buffering.
            let firstTick = CMTime(seconds: start + 0.01 * Double(desiredRate), preferredTimescale: 600)
            startObserver = player.addBoundaryTimeObserver(forTimes: [NSValue(time: firstTick)], queue: .main) { [weak self, weak player] in
                guard let self = self, let player = player, self.player === player,
                      self.pendingStart == start, self.seeks.target == nil, self.position > start else { return }
                self.clearPendingStart()
                self.publish()
            }
        }
        player.playImmediately(atRate: desiredRate)
    }
    private func pause() {
        desiredPlaying = false; resumeAfterInterruption = false
        clearPendingStart()
        player?.pause(); publish("pause")
    }
    private func seekFromControl(_ value: Double) {
        // AVPlayer may have stopped without a pause command. Preserve that stop
        // for manual seeks, but leave loop restarts and interruption recovery alone.
        if !interrupted && playbackPaused { desiredPlaying = false }
        seek(value)
    }
    private func seek(_ value: Double) {
        guard value.isFinite, let player = player else { return }
        ended = false; clearPendingStart()
        if let request = seeks.enqueue(max(0, min(value, duration))) {
            // Hold audio between targets without changing the user's play/pause intent.
            player.pause()
            performSeek(request, on: player)
        }
        publish("seeking")
    }
    private func performSeek(_ request: PlaybackSeeks.Request, on player: AVPlayer) {
        let expectedSession = session
        let time = CMTime(seconds: request.position, preferredTimescale: 600)
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
            DispatchQueue.main.async {
                guard let self = self, self.session == expectedSession, self.player === player else { return }
                switch self.seeks.complete(request, finished: finished) {
                case .stale: return
                case .next(let next): self.performSeek(next, on: player)
                case .landed:
                    if self.desiredPlaying && !self.interrupted { self.startPlayer(player) }
                    self.publish("seeked")
                case .cancelled:
                    // No replacement is queued. Report the actual clock instead of a stuck target.
                    if !self.interrupted { self.desiredPlaying = false }
                    self.publish("pause")
                }
            }
        }
    }
    @objc func state(_ call: CAPPluginCall) {
        DispatchQueue.main.async { if self.matches(call) { call.resolve(self.snapshot()) } }
    }
    @objc func release(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if call.getString("session") == self.session { self.cleanup() }
            call.resolve()
        }
    }
    private func installSystemControls(_ item: AVPlayerItem) {
        let center = NotificationCenter.default
        appActive = UIApplication.shared.applicationState == .active
        notifications.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.appActive = false // AVPlayer continues; stop queueing web-only progress events.
        })
        notifications.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.appActive = true; self?.publish("state")
        })
        notifications.append(center.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            guard let self = self, self.player?.currentItem === item, self.seeks.target == nil else { return }
            if self.repeatAll || self.loopStart != nil { self.seek(self.loopStart ?? 0) }
            else { self.clearPendingStart(); self.desiredPlaying = false; self.ended = true; self.publish("ended") }
        })
        notifications.append(center.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            guard let self = self, self.player?.currentItem === item else { return }
            self.failPlayback("原生音频解码失败")
        })
        notifications.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] event in
            guard let self = self, self.player?.currentItem === item,
                  let raw = event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            let options = AVAudioSession.InterruptionOptions(rawValue: event.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            #if DEBUG
            let reason = event.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt
            self.traceAudio("interruption=\(raw) options=\(options.rawValue) reason=\(reason.map(String.init) ?? "-")")
            #endif
            switch type {
            case .began:
                self.resumeAfterInterruption = self.desiredPlaying; self.interrupted = true
                self.clearPendingStart()
                self.player?.pause(); self.publish("pause")
            case .ended:
                // An orphaned/duplicate end must never stop a newer play command.
                guard self.interrupted else { return }
                let resume = self.resumeAfterInterruption && self.desiredPlaying && options.contains(.shouldResume)
                self.interrupted = false; self.resumeAfterInterruption = false
                if resume { do { try self.play() } catch { self.pause() } } else { self.pause() }
            @unknown default: return
            }
        })
        notifications.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] event in
            guard let self = self, self.player?.currentItem === item,
                  let reason = event.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt else { return }
            #if DEBUG
            self.traceAudio("route=\(reason)")
            #endif
            if reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue { self.pause() }
        })
        notifications.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self = self, self.player?.currentItem === item else { return }
            self.failPlayback("系统音频服务已重置，请重新打开媒体后重试", code: "AUDIO_RESET")
        })
        let remote = MPRemoteCommandCenter.shared()
        func add(_ command: MPRemoteCommand, _ action: @escaping (MPRemoteCommandEvent) -> Void) {
            command.isEnabled = true
            let target = command.addTarget { [weak self] event in
                DispatchQueue.main.async {
                    // The target can be removed while this callback waits on main.
                    guard self?.player?.currentItem === item, item.status == .readyToPlay else { return }
                    #if DEBUG
                    self?.traceAudio("remote=\(String(describing: type(of: event)))")
                    #endif
                    action(event)
                }
                return .success
            }
            remoteTargets.append((command, target))
        }
        add(remote.playCommand) { [weak self] _ in do { try self?.play() } catch { self?.pause() } }
        add(remote.pauseCommand) { [weak self] _ in self?.pause() }
        add(remote.togglePlayPauseCommand) { [weak self] _ in
            guard let self = self else { return }
            if self.playbackPaused { do { try self.play() } catch { self.pause() } } else { self.pause() }
        }
        add(remote.changePlaybackPositionCommand) { [weak self] event in
            if let event = event as? MPChangePlaybackPositionCommandEvent { self?.seekFromControl(event.positionTime) }
        }
        add(remote.skipForwardCommand) { [weak self] event in
            guard let self = self else { return }; self.seekFromControl(self.position + ((event as? MPSkipIntervalCommandEvent)?.interval ?? 10))
        }
        add(remote.skipBackwardCommand) { [weak self] event in
            guard let self = self else { return }; self.seekFromControl(self.position - ((event as? MPSkipIntervalCommandEvent)?.interval ?? 10))
        }
    }
    private func updateNowPlaying() {
        guard player != nil else { return }
        let elapsed = position, length = duration
        let rate: Float = !playbackPaused && !waiting(at: elapsed) && seeks.target == nil ? desiredRate : 0
        // Coalesce normal ticks but keep sub-second paused seeks precise.
        let key = (title, rate == 0 ? elapsed : elapsed.rounded(.down), rate, length)
        if let last = lastNowPlaying, key == last { return }
        lastNowPlaying = key
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: "Lingua", MPMediaItemPropertyPlaybackDuration: length,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: elapsed,
            MPNowPlayingInfoPropertyPlaybackRate: rate]
    }
    private func stopPlayback() {
        readyTimeout?.cancel(); readyTimeout = nil
        readyCall?.reject("音频已关闭"); readyCall = nil
        observations = []; notifications.forEach { NotificationCenter.default.removeObserver($0) }; notifications = []
        remoteTargets.forEach {
            $0.0.removeTarget($0.1)
            $0.0.isEnabled = false
        }
        remoteTargets = []
        clearPendingStart()
        if let observer = timeObserver { player?.removeTimeObserver(observer) }; timeObserver = nil
        let hadPlayer = player != nil
        player?.pause(); player?.replaceCurrentItem(with: nil); player = nil
        writer?.cancel(); writer = nil
        let activeFile = file, activeCache = cacheDestination, pending = pendingCacheRemoval
        if let activeFile = activeFile, activeFile != activeCache { try? FileManager.default.removeItem(at: activeFile) }
        if let pending = pending { try? FileManager.default.removeItem(at: pending) }
        file = nil; cacheDestination = nil; pendingCacheRemoval = nil
        if hadPlayer { MPNowPlayingInfoCenter.default().nowPlayingInfo = nil }
        desiredPlaying = false; ended = false; interrupted = false; resumeAfterInterruption = false
        lastNowPlaying = nil
        seeks = PlaybackSeeks(); loopStart = nil; loopEnd = nil; repeatAll = false
    }
    private func cleanup() {
        stopPlayback()
        failure = nil
        session = ""; revision = 0; serial = 0
        desiredRate = 1
    }
    override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        if navigationAction.targetFrame?.isMainFrame == true { DispatchQueue.main.async { self.cleanup() } }
        return nil
    }
    deinit { cleanup() }
}
