import Foundation

/// Explicit, pure state machine for a conversation session.
/// Port of `server/conversation/stateMachine.ts`.

enum WorkState {
    case processing, generating, speaking

    var sessionState: SessionState {
        switch self {
        case .processing: .processing
        case .generating: .generating
        case .speaking: .speaking
        }
    }
}

struct MachineContext: Equatable {
    var state: SessionState = .idle
    var micActive: Bool = false
    var beforeInterrupt: SessionState?
}

enum MachineEvent {
    case micOn
    case micOff
    case turnSubmitted
    case textStarted
    case audioStarted
    case responseFinished
    case speechDetected
    case interruptionIgnored
    case pause
    case resume(target: WorkState)
    case stop
    case fail
    case retry(target: SessionState)
    case dismissError
}

struct TransitionResult {
    let ctx: MachineContext
    let changed: Bool
}

private let busyStates: Set<SessionState> = [.processing, .generating, .speaking, .paused, .interrupted]

func restingState(micActive: Bool) -> SessionState {
    micActive ? .listening : .idle
}

func transition(_ ctx: MachineContext, _ event: MachineEvent) -> TransitionResult {
    guard let next = nextState(ctx, event) else {
        return TransitionResult(ctx: ctx, changed: false)
    }
    var out = next
    if out.state != .interrupted {
        out.beforeInterrupt = nil
    }
    let changed = out.state != ctx.state || out.micActive != ctx.micActive
    let isTurnSubmitted: Bool
    if case .turnSubmitted = event { isTurnSubmitted = true } else { isTurnSubmitted = false }
    return TransitionResult(ctx: out, changed: changed || isTurnSubmitted)
}

private func nextState(_ ctx: MachineContext, _ event: MachineEvent) -> MachineContext? {
    let s = ctx.state
    func to(_ state: SessionState, micActive: Bool? = nil, beforeInterrupt: SessionState?? = nil) -> MachineContext {
        var c = ctx
        c.state = state
        if let micActive { c.micActive = micActive }
        if let beforeInterrupt { c.beforeInterrupt = beforeInterrupt }
        return c
    }

    switch event {
    case .micOn:
        if ctx.micActive { return nil }
        return to(s == .idle ? .listening : s, micActive: true)

    case .micOff:
        if busyStates.contains(s) || s == .error {
            return to(s, micActive: false)
        }
        return to(.idle, micActive: false)

    case .turnSubmitted:
        return to(.processing)

    case .textStarted:
        return s == .processing ? to(.generating) : nil

    case .audioStarted:
        return s == .generating ? to(.speaking) : nil

    case .responseFinished:
        return busyStates.contains(s) ? to(restingState(micActive: ctx.micActive)) : nil

    case .speechDetected:
        if s == .interrupted { return nil }
        if busyStates.contains(s) { return to(.interrupted, beforeInterrupt: .some(s)) }
        return nil

    case .interruptionIgnored:
        if s != .interrupted { return nil }
        return to(ctx.beforeInterrupt ?? restingState(micActive: ctx.micActive))

    case .pause:
        return busyStates.contains(s) ? to(.paused) : nil

    case let .resume(target):
        return s == .error ? nil : to(target.sessionState)

    case .stop:
        return (busyStates.contains(s) || s == .error) ? to(restingState(micActive: ctx.micActive)) : nil

    case .fail:
        return to(.error)

    case let .retry(target):
        return (s == .error && target != .error) ? to(target) : nil

    case .dismissError:
        return s == .error ? to(restingState(micActive: ctx.micActive)) : nil
    }
}
