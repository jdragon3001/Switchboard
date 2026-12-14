import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        MainActor.assumeIsolated {
            AppModel.shared.start()
            // Opened by hand it shows its window; started at login, it stays quietly in the Dock and menu bar.
            let event = NSAppleEventManager.shared().currentAppleEvent
            let atLogin = event?.eventID == kAEOpenApplication
                && event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
            if !AppModel.shared.isPaired { PairingWindow.show() } else if !atLogin { MainWindow.show() }
        }
    }

    // A click on the Dock icon.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        MainActor.assumeIsolated {
            if AppModel.shared.isPaired { MainWindow.show() } else { PairingWindow.show() }
        }
        return false
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        MainActor.assumeIsolated { urls.forEach { AppModel.shared.open(link: $0) } }
    }

    // Coming back from signing in to Google or Slack in the browser.
    func applicationDidBecomeActive(_ notification: Notification) {
        MainActor.assumeIsolated { MainWindow.cameBack() }
    }

    // Closing the window leaves the app running: the Mac does the Instagram and LinkedIn work.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated { AppModel.shared.quitCleanup() }
    }
}

@main
struct SwitchboardApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    private let model = AppModel.shared

    var body: some Scene {
        MenuBarExtra {
            MenuView(model: model)
        } label: {
            Image(systemName: model.approvals.isEmpty ? "switch.2" : "bell.badge")
        }
        .menuBarExtraStyle(.window)
    }
}
