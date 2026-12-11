import AppKit
import SwiftUI

struct PairingView: View {
    var model: AppModel
    var close: () -> Void
    @State private var url = Keychain.get("base_url") ?? ""
    @State private var token = ""
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Pair this Mac with Switchboard").font(.title3.weight(.semibold))
            Text("On your Switchboard admin page, click Pair a Mac. Paste the web address and the device token it shows.")
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 4) {
                Text("Web address").font(.caption).foregroundStyle(.secondary)
                TextField("https://switchboard.example.workers.dev", text: $url).textFieldStyle(.roundedBorder)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text("Device token").font(.caption).foregroundStyle(.secondary)
                SecureField("sbd_…", text: $token).textFieldStyle(.roundedBorder)
            }
            if let error { Text(error).font(.callout).foregroundStyle(.red) }
            HStack {
                if model.isPaired {
                    Button("Unpair", role: .destructive) { model.unpair(); close() }
                }
                Spacer()
                Button("Cancel") { close() }.keyboardShortcut(.cancelAction)
                Button("Pair") {
                    if let e = model.pair(url: url, token: token) { error = e } else { close() }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(url.isEmpty || token.isEmpty)
            }
        }
        .padding(22)
        .frame(width: 440)
    }
}

@MainActor
enum PairingWindow {
    private static var window: NSWindow?

    static func show() {
        if let w = window {
            NSApp.activate(ignoringOtherApps: true)
            w.makeKeyAndOrderFront(nil)
            return
        }
        let w = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        w.title = "Switchboard"
        w.isReleasedWhenClosed = false
        w.contentView = NSHostingView(rootView: PairingView(model: .shared) { close() })
        w.center()
        window = w
        NSApp.activate(ignoringOtherApps: true)
        w.makeKeyAndOrderFront(nil)
    }

    static func close() {
        window?.close()
        window = nil
    }
}
