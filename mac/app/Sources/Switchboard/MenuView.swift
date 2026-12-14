import SwiftUI

struct MenuView: View {
    var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            if model.isPaired {
                modePicker
                if !model.approvals.isEmpty { approvals }
                if !model.browserAccounts.isEmpty { browserAccounts }
            }
            Divider()
            footer
        }
        .padding(14)
        .frame(width: 360)
        .onAppear {
            model.menuOpen = true
            Task { await model.refresh() }
        }
        .onDisappear { model.menuOpen = false }
    }

    // MARK: Pieces

    private var header: some View {
        HStack(spacing: 8) {
            Circle().fill(statusColor).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 1) {
                Text("Switchboard").font(.headline)
                Text(statusText).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if !model.isPaired {
                Button("Pair…") { PairingWindow.show() }
            }
        }
    }

    private var modePicker: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Writes").font(.caption).foregroundStyle(.secondary)
            Picker("Mode", selection: Binding(get: { model.mode }, set: { model.setMode($0) })) {
                Text("Ask in the chat").tag("chat")
                Text("Ask in Switchboard").tag("ask")
                Text("Auto").tag("auto")
                Text("Read-only").tag("read_only")
            }
            .pickerStyle(.menu)
            .labelsHidden()
        }
    }

    private var approvals: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Waiting for you (\(model.approvals.count))").font(.caption).foregroundStyle(.secondary)
            ScrollView {
                VStack(spacing: 8) {
                    ForEach(model.approvals) { a in ApprovalCard(approval: a, model: model) }
                }
            }
            .frame(maxHeight: 320)
        }
    }

    private var browserAccounts: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Run by this Mac").font(.caption).foregroundStyle(.secondary)
            ForEach(model.browserAccounts) { a in
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(a.app ?? "") · \(a.label ?? a.name ?? a.id)")
                        Text(accountLine(a)).font(.caption).foregroundStyle(statusIsGood(a) ? Color.secondary : Color.orange)
                    }
                    Spacer()
                    if model.signingIn.contains(a.id) {
                        ProgressView().controlSize(.small)
                    } else {
                        Button(statusIsGood(a) ? "Sign in again" : "Sign in") { model.signIn(a) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
            }
        }
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button("Open Switchboard") { MainWindow.show() }.disabled(!model.isPaired)
            Toggle("Start at login", isOn: Binding(get: { model.loginItemEnabled }, set: { model.setLoginItem($0) }))
            if let e = model.loginItemError { Text(e).font(.caption).foregroundStyle(.orange) }
            HStack {
                if model.isPaired { Button("Change pairing…") { PairingWindow.show() } }
                Spacer()
                Button("Quit") { model.quit() }.keyboardShortcut("q")
            }
        }
        .buttonStyle(.plain)
    }

    // MARK: Text

    private var statusColor: Color { model.statusColor }
    private var statusText: String { model.statusText }

    private func statusIsGood(_ a: Account) -> Bool { a.status == "active" }

    private func accountLine(_ a: Account) -> String {
        let who = a.name ?? a.username.map { "@\($0)" } ?? ""
        let status: String
        switch a.status {
        case "active": status = "signed in"
        case "needs_login": status = "needs sign-in"
        case "needs_reauth": status = "needs sign-in again"
        default: status = a.status ?? "unknown"
        }
        return who.isEmpty ? status : "\(who) · \(status)"
    }
}

struct ApprovalCard: View {
    let approval: Approval
    var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(approval.action ?? "Action").font(.subheadline.weight(.semibold))
            Text(who).font(.caption).foregroundStyle(.secondary)
            if let s = approval.summary, !s.isEmpty { Text(s).font(.callout) }
            if let d = approval.details, !d.isEmpty {
                Text(d).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
            HStack {
                if let e = approval.expiry {
                    Text("expires \(e, style: .relative)").font(.caption2).foregroundStyle(.tertiary)
                }
                Spacer()
                if model.busyApprovals.contains(approval.id) {
                    ProgressView().controlSize(.small)
                } else {
                    Button("Deny") { model.decide(approval, approve: false) }
                    Button("Approve") { model.decide(approval, approve: true) }.buttonStyle(.borderedProminent)
                }
            }
            .controlSize(.small)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
    }

    private var who: String {
        [approval.app, approval.account, approval.account_name].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

extension AppModel {
    var statusColor: Color {
        switch connection {
        case .connected: agentStatus == .running ? .green : .yellow
        case .connecting: .yellow
        case .notPaired: .gray
        case .offline, .unauthorized: .red
        }
    }

    var statusText: String {
        switch connection {
        case .notPaired: return "Not paired. Open the admin page, Pair a Mac."
        case .connecting: return "Connecting…"
        case .offline: return "Cannot reach the server"
        case .unauthorized: return "Token rejected. Pair this Mac again."
        case .connected:
            switch agentStatus {
            case .running, .stopped: return "Connected"
            case .restarting: return "Connected; browser helper restarting"
            case .nodeMissing: return "Connected; Node.js not found, Instagram and LinkedIn are off"
            case .agentMissing: return "Connected; browser helper missing from the app"
            }
        }
    }
}
