import AppKit
import Foundation
import ServiceManagement
import SwiftUI
import UserNotifications

enum Connection: Equatable {
    case notPaired
    case connecting
    case connected
    case offline
    case unauthorized
}

@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    var connection: Connection = .notPaired
    var mode = "auto"
    var accounts: [Account] = []
    var approvals: [Approval] = []
    var adminURL: String?
    var menuOpen = false
    var loginItemEnabled = false
    var loginItemError: String?
    var agentStatus: AgentSupervisor.Status = .stopped
    var signingIn: Set<String> = []
    var busyApprovals: Set<String> = []

    @ObservationIgnored private(set) var client: APIClient?
    @ObservationIgnored private let supervisor = AgentSupervisor()
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var notified: Set<String> = []

    var isPaired: Bool { client != nil }
    /// The accounts this Mac runs in Chrome.
    var browserAccounts: [Account] { accounts.filter { ["instagram", "linkedin"].contains($0.provider ?? "") } }

    init() {
        supervisor.onChange = { [weak self] in
            guard let self else { return }
            self.agentStatus = self.supervisor.status
            self.signingIn = Set(self.browserAccounts.map(\.id).filter { self.supervisor.isSigningIn($0) })
        }
        supervisor.onLoginFinished = { [weak self] _ in Task { await self?.refresh() } }
        refreshLoginItem()
    }

    // MARK: Pairing

    func start() {
        Notifications.setUp()
        // Development only: both variables set skips the Keychain (used to try the app against a fake server).
        let env = ProcessInfo.processInfo.environment
        if let url = env["SWITCHBOARD_URL"], let token = env["SWITCHBOARD_TOKEN"] {
            connect(url: url, token: token)
        } else if let url = Keychain.get("base_url"), let token = Keychain.get("token") {
            connect(url: url, token: token)
        } else {
            connection = .notPaired
        }
    }

    /// Returns an error message, or nil when the values were saved.
    func pair(url: String, token: String) -> String? {
        guard let c = APIClient(baseURL: url, token: token) else { return "That does not look like a web address (https://…)." }
        guard c.token.hasPrefix("sbd_") else { return "A device token starts with sbd_. Copy it from the admin page, Pair a Mac." }
        guard Keychain.set(c.baseURL.absoluteString, for: "base_url"), Keychain.set(c.token, for: "token") else {
            return "Could not save to the Keychain."
        }
        connect(url: c.baseURL.absoluteString, token: c.token)
        MainWindow.close() // it may show another server's pages
        MainWindow.show()
        return nil
    }

    func unpair() {
        pollTask?.cancel()
        supervisor.stop()
        Keychain.delete("base_url")
        Keychain.delete("token")
        client = nil
        accounts = []
        approvals = []
        notified = []
        connection = .notPaired
        MainWindow.close()
    }

    private func connect(url: String, token: String) {
        client = APIClient(baseURL: url, token: token)
        connection = .connecting
        supervisor.start(url: url, token: token)
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh()
                let seconds: Double = self.menuOpen ? 1.5 : 5
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            }
        }
    }

    // MARK: Polling

    func refresh() async {
        guard let client else { return }
        do {
            let s = try await client.state()
            connection = .connected
            apply(s)
        } catch APIError.unauthorized {
            connection = .unauthorized
        } catch {
            connection = .offline
        }
    }

    private func apply(_ s: AgentState) {
        mode = s.mode
        adminURL = s.admin_url
        let changed = accounts != s.accounts || approvals != s.approvals
        if accounts != s.accounts { accounts = s.accounts }
        if approvals != s.approvals { approvals = s.approvals }
        if changed { MainWindow.dataChanged() }
        NSApp.dockTile.badgeLabel = approvals.isEmpty ? nil : String(approvals.count)
        let pending = Set(s.approvals.map(\.id))
        for a in s.approvals where !notified.contains(a.id) {
            notified.insert(a.id)
            Notifications.post(a)
        }
        notified.formIntersection(pending)
        Notifications.clear(except: pending)
    }

    // MARK: Actions

    func setMode(_ newMode: String) {
        guard let client, newMode != mode else { return }
        let old = mode
        mode = newMode
        Task {
            do { try await client.setMode(newMode) } catch { mode = old }
            await refresh()
        }
    }

    func decide(_ approval: Approval, approve: Bool) {
        guard let client, !busyApprovals.contains(approval.id) else { return }
        busyApprovals.insert(approval.id)
        Task {
            try? await client.decide(approval.id, approve: approve)
            busyApprovals.remove(approval.id)
            await refresh()
        }
    }

    func decide(approvalID: String, approve: Bool) {
        if let a = approvals.first(where: { $0.id == approvalID }) {
            decide(a, approve: approve)
        } else if let client {
            Task { try? await client.decide(approvalID, approve: approve); await refresh() }
        }
    }

    func signIn(_ account: Account) {
        supervisor.signIn(accountID: account.id, username: account.username, site: account.provider ?? "instagram")
    }

    /// switchboard://signin/<account id>. Any web page could open such a link, so it only ever opens the sign-in
    /// window of an account the owner added.
    func open(link url: URL) {
        guard url.scheme == "switchboard", url.host == "signin" else { return }
        let id = url.lastPathComponent
        Task {
            if !browserAccounts.contains(where: { $0.id == id }) { await refresh() }
            if let a = browserAccounts.first(where: { $0.id == id }) { signIn(a) }
        }
    }

    func quit() {
        NSApp.terminate(nil)
    }

    func quitCleanup() {
        pollTask?.cancel()
        supervisor.stop()
    }

    // MARK: Start at login

    func refreshLoginItem() {
        loginItemEnabled = SMAppService.mainApp.status == .enabled
    }

    func setLoginItem(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            loginItemError = nil
        } catch {
            loginItemError = "Could not change this: move Switchboard.app to Applications first."
        }
        refreshLoginItem()
    }
}

