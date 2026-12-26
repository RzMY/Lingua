import AVFoundation
import Capacitor
import MediaPlayer
import XCTest
@testable import App

final class PlaybackSessionTests: XCTestCase {
    func testSeekBurstSkipsIntermediateTargetsAndIgnoresLateCompletion() throws {
        var seeks = PlaybackSeeks()
        let first = try XCTUnwrap(seeks.enqueue(32))
        XCTAssertNil(seeks.enqueue(45))
        XCTAssertNil(seeks.enqueue(60))
        XCTAssertEqual(seeks.target, 60)
        guard case .next(let last) = seeks.complete(first, finished: true) else {
            return XCTFail("Expected a single follow-up seek")
        }
        XCTAssertEqual(last.position, 60)
        XCTAssertEqual(seeks.complete(first, finished: true), .stale)
        XCTAssertEqual(seeks.target, 60)
        XCTAssertEqual(seeks.complete(last, finished: true), .landed)
        XCTAssertNil(seeks.target)
    }

    func testReturningToInFlightPositionDoesNotReplayIt() throws {
        var seeks = PlaybackSeeks()
        let first = try XCTUnwrap(seeks.enqueue(60))
        XCTAssertNil(seeks.enqueue(50))
        XCTAssertNil(seeks.enqueue(60))
        XCTAssertEqual(seeks.complete(first, finished: true), .landed)
        XCTAssertNil(seeks.target)
        let another = try XCTUnwrap(seeks.enqueue(60))
        XCTAssertEqual(seeks.complete(first, finished: true), .stale)
        XCTAssertEqual(seeks.complete(another, finished: true), .landed)
    }

    func testCancelledSeekRunsPendingTargetOrClearsSeeking() throws {
        var seeks = PlaybackSeeks()
        let first = try XCTUnwrap(seeks.enqueue(15))
        XCTAssertNil(seeks.enqueue(15))
        guard case .next(let retry) = seeks.complete(first, finished: false) else {
            return XCTFail("The repeated target still needs to be reached")
        }
        XCTAssertNotEqual(retry.id, first.id)
        XCTAssertEqual(seeks.complete(retry, finished: false), .cancelled)
        XCTAssertNil(seeks.target)
        XCTAssertNotNil(seeks.enqueue(20))
    }

    @MainActor
    func testPlaybackRemovesDuckingAndMixingEvenWhenCategoryAndModeAlreadyMatch() throws {
        let audio = AVAudioSession.sharedInstance()
        defer { try? audio.setCategory(.playback, mode: .default, options: []) }
        let residualOptions: [AVAudioSession.CategoryOptions] = [.mixWithOthers, .duckOthers, [.mixWithOthers, .duckOthers]]
        for options in residualOptions {
            try audio.setCategory(.playback, mode: .default, options: options)
            XCTAssertEqual(audio.category, .playback)
            XCTAssertEqual(audio.mode, .default)
            XCTAssertFalse(audio.categoryOptions.isEmpty)
            try PlaybackSession.configure()
            XCTAssertTrue(audio.categoryOptions.isEmpty, "Residual options change the volume without changing category or mode")
        }
    }

    @MainActor
    func testRepeatedSpeechRenderingUsesTheApplicationPlaybackSession() throws {
        let audio = AVAudioSession.sharedInstance()
        defer { try? audio.setActive(false); try? audio.setCategory(.playback, mode: .default, options: []) }
        for _ in 0..<3 {
            // Represent the media category inherited after another output finishes.
            try audio.setCategory(.ambient, mode: .default, options: [])
            let synth = try SpeechAudioPlugin.makeSynthesizer()
            XCTAssertTrue(synth.usesApplicationAudioSession, "System-managed speech creates an independent ducking session")
            XCTAssertEqual(audio.category, .playback)
            XCTAssertEqual(audio.mode, .default)
            XCTAssertTrue(audio.categoryOptions.isEmpty)
            // PCM playback must retain the exact same category and options.
            try PlaybackSession.activate()
            XCTAssertEqual(audio.category, .playback)
            XCTAssertTrue(audio.categoryOptions.isEmpty)
        }
    }
}

@MainActor
final class PlaybackInterruptionTests: XCTestCase {
    private let audio = AudioPlayerPlugin()
    private let session = UUID().uuidString
    private var revision = 0

    private func interrupt(_ type: AVAudioSession.InterruptionType, options: AVAudioSession.InterruptionOptions = []) {
        NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: type.rawValue, AVAudioSessionInterruptionOptionKey: options.rawValue])
    }

    @discardableResult
    private func call(_ method: (CAPPluginCall) -> Void, _ options: [String: Any] = [:]) async throws -> [String: Any] {
        var arguments = options
        arguments["session"] = session
        return try await withCheckedThrowingContinuation { continuation in
            method(CAPPluginCall(callbackId: UUID().uuidString, methodName: "test", options: arguments,
                success: { result, _ in continuation.resume(returning: result?.data ?? [:]) },
                error: { error in
                    let message = error?.message ?? "Plugin call failed"
                    continuation.resume(throwing: NSError(domain: error?.code ?? "PlaybackTests", code: 1,
                        userInfo: [NSLocalizedDescriptionKey: message]))
                }))
        }
    }

    private func upload() async throws {
        let wav = try SpeechPCM.wav(Array(repeating: 0, count: 80_000), sampleRate: 8000, channels: 1, gain: 1)
        try await call(audio.begin, ["size": wav.count, "extension": "wav"])
        addTeardownBlock { @MainActor [self] in try await call(audio.release) }
        try await call(audio.append, ["offset": 0, "data": wav.base64EncodedString()])
    }

    private func prepare() async throws {
        try await upload()
        try await call(audio.prepare)
    }

    func testOrderedChunksRejectGapsAndIncompleteFilesWithoutAdvancing() async throws {
        let wav = try SpeechPCM.wav(Array(repeating: 0, count: 220_000), sampleRate: 8000, channels: 1, gain: 1)
        try await call(audio.begin, ["size": wav.count, "extension": "wav"])
        addTeardownBlock { @MainActor [self] in try await call(audio.release) }
        let split = 384 * 1024
        let first = wav.prefix(split).base64EncodedString()
        let last = wav.dropFirst(split).base64EncodedString()
        do {
            try await call(audio.append, ["offset": split, "data": last])
            XCTFail("A missing prefix must be rejected")
        } catch { XCTAssertNil(audio.player) }
        try await call(audio.append, ["offset": 0, "data": first])
        do {
            try await call(audio.prepare)
            XCTFail("An incomplete transfer cannot start playback")
        } catch { XCTAssertNil(audio.player) }
        try await call(audio.append, ["offset": split, "data": last])
        let state = try await call(audio.prepare)
        XCTAssertEqual(state["ready"] as? Bool, true)
        let url = try XCTUnwrap((audio.player?.currentItem?.asset as? AVURLAsset)?.url)
        XCTAssertEqual(try Data(contentsOf: url), wav)
        try await call(audio.release)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testReleaseWhileFinishingUploadCannotPrepareRetiredFile() async throws {
        try await upload()
        do {
            try await call({ pending in
                audio.prepare(pending)
                // Both operations are on main before the writer can return to it.
                audio.release(CAPPluginCall(callbackId: "release", methodName: "release",
                    options: ["session": session], success: { _, _ in }, error: { _ in XCTFail("Release failed") }))
            })
            XCTFail("The pending prepare call must fail")
        } catch { XCTAssertEqual((error as NSError).domain, "AUDIO_STALE") }
        XCTAssertNil(audio.player)
        try await prepare()
        try await checkPaused(true)
    }

    @discardableResult
    private func command(_ action: String, _ fields: [String: Any] = [:]) async throws -> [String: Any] {
        revision += 1
        return try await call(audio.command, fields.merging(["action": action, "revision": revision]) { _, new in new })
    }

    private func checkPaused(_ expected: Bool, line: UInt = #line) async throws {
        let state = try await call(audio.state)
        XCTAssertEqual(state["paused"] as? Bool, expected, line: line)
    }

    func testPlayingClockWaitsForActualProgress() async throws {
        try await prepare()
        var state = try await command("play")
        let deadline = ProcessInfo.processInfo.systemUptime + 5
        while (state["position"] as? Double) == 0 {
            XCTAssertEqual(state["paused"] as? Bool, false)
            XCTAssertEqual(state["waiting"] as? Bool, true)
            guard ProcessInfo.processInfo.systemUptime < deadline else { return XCTFail("Clock did not start") }
            try await Task.sleep(nanoseconds: 20_000_000)
            state = try await call(audio.state)
        }
        XCTAssertGreaterThan(try XCTUnwrap(state["position"] as? Double), 0)
        XCTAssertEqual(state["waiting"] as? Bool, false)
    }

    func testPausedSeeksWithinOneSecondUpdateNowPlaying() async throws {
        try await prepare()
        for target in [2.1, 2.8] {
            try await command("seek", ["position": target])
            let info = try XCTUnwrap(MPNowPlayingInfoCenter.default().nowPlayingInfo)
            let elapsed = try XCTUnwrap(info[MPNowPlayingInfoPropertyElapsedPlaybackTime] as? Double)
            XCTAssertEqual(elapsed, target, accuracy: 0.01)
        }
    }

    func testPauseAndReplaceSeekDuringStartupKeepTheLastTarget() async throws {
        try await prepare()
        try await command("play")
        try await command("seek", ["position": 4.0])
        try await command("pause")
        try await command("seek", ["position": 2.25])
        let deadline = ProcessInfo.processInfo.systemUptime + 5
        var state = try await call(audio.state)
        while state["seeking"] as? Bool == true {
            guard ProcessInfo.processInfo.systemUptime < deadline else { return XCTFail("Seek did not settle") }
            try await Task.sleep(nanoseconds: 20_000_000)
            state = try await call(audio.state)
        }
        XCTAssertEqual(try XCTUnwrap(state["position"] as? Double), 2.25, accuracy: 0.01)
        try await command("play")
        interrupt(.began)
        interrupt(.ended)
        try await Task.sleep(nanoseconds: 200_000_000)
        state = try await call(audio.state)
        XCTAssertEqual(state["paused"] as? Bool, true)
        XCTAssertEqual(state["waiting"] as? Bool, false)
        XCTAssertEqual(audio.player?.rate, 0)
        XCTAssertEqual(try XCTUnwrap(state["position"] as? Double), 2.25, accuracy: 0.1)
    }

    func testLateAndDuplicateEndsCannotPauseNewPlayback() async throws {
        try await prepare()
        interrupt(.began) // The word card has already paused the lesson.
        try await command("play")
        interrupt(.ended)
        try await checkPaused(false)
        interrupt(.began)
        try await checkPaused(true)
        interrupt(.ended, options: .shouldResume)
        try await checkPaused(false)
        interrupt(.ended)
        try await checkPaused(false)
    }

    func testResumeRequiresSystemHintAndNoManualPauseOrDisconnection() async throws {
        try await prepare()
        interrupt(.began)
        interrupt(.ended, options: .shouldResume)
        try await checkPaused(true)

        try await command("play")
        interrupt(.began)
        interrupt(.ended)
        try await checkPaused(true)

        try await command("play")
        interrupt(.began)
        try await command("pause")
        interrupt(.ended, options: .shouldResume)
        try await checkPaused(true)

        try await command("play")
        interrupt(.began)
        NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
        interrupt(.ended, options: .shouldResume)
        try await checkPaused(true)
    }

    func testInFlightSeekDoesNotReportAnUnexpectedPause() async throws {
        try await prepare()
        try await command("play")
        let state = try await command("seek", ["position": 4.0])
        XCTAssertEqual(state["seeking"] as? Bool, true)
        XCTAssertEqual(state["paused"] as? Bool, false)
    }

    func testUnexpectedPlayerPauseIsVisibleToWebAndCaptionClocks() async throws {
        try await prepare()
        try await command("play")
        try await checkPaused(false)
        let player = try XCTUnwrap(audio.player)
        player.pause() // Simulate a stop without a bridge command.
        try await checkPaused(true)
        XCTAssertEqual(AudioPlayerPlugin.clock(session: session)?.paused, true)
        try await command("rate", ["rate": 1.5])
        try await checkPaused(true)
        XCTAssertEqual(player.rate, 0)
        try await command("play")
        try await checkPaused(false)
        XCTAssertEqual(player.rate, 1.5)
        player.pause()
        let seeking = try await command("seek", ["position": 3.0])
        XCTAssertEqual(seeking["paused"] as? Bool, true)
    }

    func testMediaServicesResetRetiresPlayerAndSurvivesMissedBridgeEvent() async throws {
        try await prepare()
        try await command("play")
        let oldItem = try XCTUnwrap(audio.player?.currentItem)
        try await command("seek", ["position": 4.0])
        NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification,
                                        object: AVAudioSession.sharedInstance())
        let state = try await call(audio.state)
        XCTAssertEqual(state["paused"] as? Bool, true)
        XCTAssertEqual(state["ready"] as? Bool, false)
        XCTAssertEqual(state["seeking"] as? Bool, false)
        XCTAssertEqual(state["event"] as? String, "error")
        XCTAssertEqual(state["code"] as? String, "AUDIO_RESET")
        XCTAssertNil(audio.player)
        XCTAssertEqual(AudioPlayerPlugin.clock(session: session)?.paused, true)
        XCTAssertFalse(MPRemoteCommandCenter.shared().playCommand.isEnabled)
        do {
            try await command("play")
            XCTFail("A reset player cannot be reused")
        } catch { XCTAssertEqual((error as NSError).domain, "AUDIO_RESET") }

        try await prepare()
        try await command("play")
        NotificationCenter.default.post(name: .AVPlayerItemFailedToPlayToEndTime, object: oldItem)
        try await checkPaused(false)
        XCTAssertTrue(MPRemoteCommandCenter.shared().playCommand.isEnabled)
    }

    func testPlaybackFailureCannotBeResumedByAnInterruptionEnd() async throws {
        try await prepare()
        try await command("play")
        let item = try XCTUnwrap(audio.player?.currentItem)
        interrupt(.began)
        NotificationCenter.default.post(name: .AVPlayerItemFailedToPlayToEndTime, object: item)
        interrupt(.ended, options: .shouldResume)
        let state = try await call(audio.state)
        XCTAssertEqual(state["code"] as? String, "AUDIO_DECODE")
        XCTAssertEqual(state["paused"] as? Bool, true)
        XCTAssertEqual(state["ready"] as? Bool, false)
        XCTAssertNil(audio.player)
    }

    func testMediaServicesResetCompletesPendingSpeech() async {
        await checkSpeechCancellation {
            NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification,
                                            object: AVAudioSession.sharedInstance())
        }
    }

    func testSpeechIgnoresInterruptionEndButStopsOnBegin() async {
        await checkSpeechCancellation { interrupt(.began) }
    }

    private func checkSpeechCancellation(_ cancel: () -> Void) async {
        let speech = SpeechAudioPlugin()
        speech.load()
        var result: String?
        let options: [String: Any] = ["id": UUID().uuidString, "sampleRate": 8000,
                                     "pcm": Data(count: 32_000).base64EncodedString()]
        speech.playPCM(CAPPluginCall(callbackId: "speech", methodName: "playPCM", options: options,
            success: { _, _ in result = "completed" }, error: { error in result = error?.code }))
        // playPCM enqueues its setup on the main queue. Deliver both events after it starts.
        await withCheckedContinuation { ready in
            DispatchQueue.main.async { ready.resume() }
        }
        withExtendedLifetime(speech) {
            interrupt(.ended)
            XCTAssertNil(result)
            cancel()
            XCTAssertEqual(result, "SPEECH_CANCELLED")
        }
    }
}
