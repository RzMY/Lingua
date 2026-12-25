import AVFoundation
import Capacitor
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
                    continuation.resume(throwing: NSError(domain: "PlaybackTests", code: 1,
                        userInfo: [NSLocalizedDescriptionKey: message]))
                }))
        }
    }

    private func prepare() async throws {
        let wav = try SpeechPCM.wav(Array(repeating: 0, count: 80_000), sampleRate: 8000, channels: 1, gain: 1)
        try await call(audio.begin, ["size": wav.count, "extension": "wav"])
        addTeardownBlock { @MainActor [self] in try await call(audio.release) }
        try await call(audio.append, ["offset": 0, "data": wav.base64EncodedString()])
        try await call(audio.prepare)
    }

    private func command(_ action: String) async throws {
        revision += 1
        try await call(audio.command, ["action": action, "revision": revision])
    }

    private func checkPaused(_ expected: Bool, line: UInt = #line) async throws {
        let state = try await call(audio.state)
        XCTAssertEqual(state["paused"] as? Bool, expected, line: line)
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
        revision += 1
        let state = try await call(audio.command, ["action": "seek", "position": 4.0, "revision": revision])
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
        try await command("play")
        try await checkPaused(false)
    }

    func testSpeechIgnoresInterruptionEndButStopsOnBegin() async {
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
            interrupt(.began)
            XCTAssertEqual(result, "SPEECH_CANCELLED")
        }
    }
}
