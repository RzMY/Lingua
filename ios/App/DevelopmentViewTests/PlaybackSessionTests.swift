import AVFoundation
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
