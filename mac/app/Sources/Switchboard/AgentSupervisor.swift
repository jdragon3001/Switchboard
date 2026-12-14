import Foundation

/// Launches the Node agent as a child process and restarts it if it exits.
/// The URL and token are passed by environment only, never on the command line.
@MainActor
final class AgentSupervisor {
    enum Status: Equatable {
        case stopped
        case running
        case restarting
        case nodeMissing
        case agentMissing
    }

    private(set) var status: Status = .stopped { didSet { if oldValue != status { onChange?() } } }
    var onChange: (() -> Void)?

    private var process: Process?
    private var credentials: (url: String, token: String)?
    private var wantRunning = false
    private var failures = 0
    private var startedAt = Date()
    private var loginProcesses: [String: Process] = [:]
    var onLoginFinished: ((String) -> Void)?

    // MARK: Locating things

    static func findNode() -> String? {
        let fm = FileManager.default
        var candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        for dir in (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":") {
            candidates.append("\(dir)/node")
        }
        if let found = candidates.first(where: { fm.isExecutableFile(atPath: $0) }) { return found }
        // Apps started from the Dock have a short PATH; ask a login shell, which sees nvm, fnm and the like.
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "command -v node"]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return nil }
        p.waitUntilExit()
        let path = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
            .split(separator: "\n").last.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        return fm.isExecutableFile(atPath: path) ? path : nil
    }

    /// The agent ships inside the app bundle; SWITCHBOARD_AGENT_DIR overrides it for development.
    static func agentEntry() -> String? {
        var dirs: [String] = []
        if let d = ProcessInfo.processInfo.environment["SWITCHBOARD_AGENT_DIR"] { dirs.append(d) }
        if let r = Bundle.main.resourceURL?.appendingPathComponent("agent").path { dirs.append(r) }
        return dirs.map { "\($0)/src/main.ts" }.first { FileManager.default.fileExists(atPath: $0) }
    }

    private static func logHandle() -> FileHandle? {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Switchboard")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("agent.log")
        if !FileManager.default.fileExists(atPath: file.path) { FileManager.default.createFile(atPath: file.path, contents: nil) }
        let h = try? FileHandle(forWritingTo: file)
        _ = try? h?.seekToEnd()
        return h
    }

    private func makeProcess(args: [String]) -> Process? {
        guard let creds = credentials else { return nil }
        guard let node = Self.findNode() else { status = .nodeMissing; return nil }
        guard let entry = Self.agentEntry() else { status = .agentMissing; return nil }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [entry] + args
        p.currentDirectoryURL = URL(fileURLWithPath: entry).deletingLastPathComponent().deletingLastPathComponent()
        var env = ProcessInfo.processInfo.environment
        env["SWITCHBOARD_URL"] = creds.url
        env["SWITCHBOARD_TOKEN"] = creds.token
        env["SWITCHBOARD_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        p.environment = env
        p.standardInput = FileHandle.nullDevice
        if let log = Self.logHandle() {
            p.standardOutput = log
            p.standardError = log
        }
        return p
    }

    // MARK: Agent lifecycle

    func start(url: String, token: String) {
        credentials = (url, token)
        wantRunning = true
        failures = 0
        stopProcess()
        launch()
    }

    func stop() {
        wantRunning = false
        stopProcess()
        for (_, p) in loginProcesses { p.terminate() }
        status = .stopped
    }

    private func stopProcess() {
        guard let p = process else { return }
        process = nil
        p.terminationHandler = nil
        if p.isRunning {
            p.terminate()
            // Give the agent a moment to close Chrome cleanly, then make sure it is gone.
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) { if p.isRunning { kill(p.processIdentifier, SIGKILL) } }
        }
    }

    private func launch() {
        guard wantRunning, process == nil, let p = makeProcess(args: []) else { return }
        p.terminationHandler = { [weak self] proc in
            Task { @MainActor in self?.exited(proc) }
        }
        do {
            try p.run()
            process = p
            startedAt = Date()
            status = .running
        } catch {
            scheduleRestart()
        }
    }

    private func exited(_ proc: Process) {
        guard process === proc else { return }
        process = nil
        if Date().timeIntervalSince(startedAt) > 60 { failures = 0 }
        scheduleRestart()
    }

    private func scheduleRestart() {
        guard wantRunning else { return }
        failures += 1
        status = .restarting
        let delay = min(pow(2.0, Double(failures)), 30)
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            self?.launch()
        }
    }

    // MARK: Signing an account in

    func isSigningIn(_ accountID: String) -> Bool { loginProcesses[accountID] != nil }

    /// Runs `login <account_id> <username> <site>` in the agent, which opens a visible Chrome on that account's profile.
    func signIn(accountID: String, username: String?, site: String) {
        let args = ["login", accountID, username ?? "", site]
        guard loginProcesses[accountID] == nil, let p = makeProcess(args: args) else { return }
        p.terminationHandler = { [weak self] _ in
            Task { @MainActor in
                self?.loginProcesses[accountID] = nil
                self?.onLoginFinished?(accountID)
                self?.onChange?()
            }
        }
        do {
            try p.run()
            loginProcesses[accountID] = p
            onChange?()
        } catch {}
    }
}
