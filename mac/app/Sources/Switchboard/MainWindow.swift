import AppKit
import SwiftUI
import WebKit

/// The whole of Switchboard in a window: its own pages, signed in with this Mac's device token.
@MainActor
enum MainWindow {
    private static var window: NSWindow?
    private static var pages: Pages?

    static func show() {
        guard let client = AppModel.shared.client else { return PairingWindow.show() }
        if window == nil {
            let p = Pages(client: client)
            let content = NSHostingView(rootView: MainView(pages: p, model: .shared))
            // The window keeps its own size. Letting SwiftUI resize it to its content crashes AppKit, which forbids
            // new constraints during layout.
            content.sizingOptions = []
            let w = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1040, height: 720),
                styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            w.title = "Switchboard"
            w.contentMinSize = NSSize(width: 480, height: 360)
            w.isReleasedWhenClosed = false
            w.contentView = content
            w.center()
            w.setFrameAutosaveName("main")
            window = w
            pages = p
            p.signIn(then: "/admin")
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    static func close() {
        window?.close()
        window = nil
        pages = nil
    }

    static func dataChanged() { pages?.reloadIfIdle() }
    static func cameBack() { pages?.cameBack() }
}

struct MainView: View {
    var pages: Pages
    var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                WebPane(web: pages.web)
                if let problem = pages.problem {
                    VStack(spacing: 12) {
                        Text(problem).foregroundStyle(.secondary)
                        Button("Try again") { pages.signIn(then: "/admin") }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(.background)
                }
            }
            Divider()
            HStack(spacing: 8) {
                Circle().fill(model.statusColor).frame(width: 8, height: 8)
                Text(model.signingIn.isEmpty ? model.statusText : "Finish signing in to Instagram in the Chrome window")
                    .foregroundStyle(.secondary)
                Spacer()
                if let e = model.loginItemError { Text(e).foregroundStyle(.orange) }
                Toggle("Start at login", isOn: Binding(get: { model.loginItemEnabled }, set: { model.setLoginItem($0) }))
                Button("Change pairing…") { PairingWindow.show() }
            }
            .font(.callout)
            .controlSize(.small)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
    }
}

private struct WebPane: NSViewRepresentable {
    let web: WKWebView
    func makeNSView(context: Context) -> WKWebView { web }
    func updateNSView(_ view: WKWebView, context: Context) {}
}

/// Shows only the owner's own server. Every other address opens in the default browser.
@MainActor
@Observable
final class Pages: NSObject, WKNavigationDelegate, WKUIDelegate {
    private(set) var problem: String?
    @ObservationIgnored let web: WKWebView
    @ObservationIgnored private let client: APIClient
    @ObservationIgnored private var lastSignIn = Date.distantPast
    @ObservationIgnored private var leftForBrowser = false
    @ObservationIgnored private var connecting = false

    init(client: APIClient) {
        self.client = client
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent() // the session lives only as long as the window
        // Signing out means nothing here: the Mac is paired.
        config.userContentController.addUserScript(WKUserScript(
            source: "document.head.insertAdjacentHTML('beforeend', '<style>aside form{display:none}</style>')",
            injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        web.navigationDelegate = self
        web.uiDelegate = self
    }

    func signIn(then path: String) {
        problem = nil
        lastSignIn = Date()
        Task {
            do {
                let cookie = try await client.adminSession()
                await web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
                if let url = URL(string: path, relativeTo: client.baseURL) { web.load(URLRequest(url: url)) }
            } catch APIError.unauthorized {
                problem = "This Mac is no longer paired. Click Change pairing below."
            } catch {
                problem = "Cannot reach your Switchboard server."
            }
        }
    }

    /// Reloads the page when something changed. While the owner is typing, only the waiting changes are swapped in.
    func reloadIfIdle() {
        guard let path = web.url?.path, path.hasPrefix("/admin") else { return }
        let script = """
            const typing = [...document.querySelectorAll('input')].some(i => i.type !== 'hidden' && (i.value !== i.defaultValue || i.checked !== i.defaultChecked))
              || !!document.querySelector('.secret');
            if (!typing && onAList) return true;
            const page = await (await fetch(onAList ? location.pathname : '/admin')).text();
            const fresh = new DOMParser().parseFromString(page, 'text/html').getElementById('waiting');
            const old = document.getElementById('waiting');
            if (fresh && old) old.replaceWith(fresh);
            return false;
            """
        let lists = ["/admin", "/admin/settings", "/admin/activity"]
        let onAList = lists.contains(path) || path.hasPrefix("/admin/guide/")
        web.callAsyncJavaScript(script, arguments: ["onAList": onAList], in: nil, in: .page) { [weak self] result in
            guard let self, case .success(let idle) = result, idle as? Bool == true else { return }
            self.web.load(URLRequest(url: self.client.baseURL.appendingPathComponent(path)))
        }
    }

    func cameBack() {
        guard leftForBrowser else { return }
        leftForBrowser = false
        // The name typed for a new account is still in its box, which would otherwise count as typing.
        if connecting {
            connecting = false
            web.load(URLRequest(url: client.baseURL.appendingPathComponent("/admin")))
        } else {
            reloadIfIdle()
        }
    }

    private func isOurs(_ url: URL) -> Bool {
        url.scheme == client.baseURL.scheme && url.host == client.baseURL.host && url.port == client.baseURL.port
    }

    private func openOutside(_ url: URL) {
        if url.scheme == "switchboard" { return AppModel.shared.open(link: url) }
        guard url.scheme == "https" else { return }
        leftForBrowser = true
        NSWorkspace.shared.open(url)
    }

    // MARK: WebKit

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, url.absoluteString != "about:blank" else { return decisionHandler(.allow) }
        guard isOurs(url) else {
            decisionHandler(.cancel)
            return openOutside(url)
        }
        if url.path.hasPrefix("/admin/connect/") { connecting = true }
        // The session ran out: get a new one, but never in a loop.
        if url.path == "/admin/login", Date().timeIntervalSince(lastSignIn) > 10 {
            decisionHandler(.cancel)
            let back = URLComponents(url: url, resolvingAgainstBaseURL: true)?.queryItems?.first { $0.name == "return_to" }?.value
            return signIn(then: back?.hasPrefix("/admin") == true ? back! : "/admin")
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { openOutside(url) }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { problem = nil }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let e = error as NSError
        // Cancelled on purpose: a page opened in the browser instead, or a newer load replaced this one.
        if e.code == NSURLErrorCancelled || (e.domain == "WebKitErrorDomain" && e.code == 102) { return }
        problem = "Cannot reach your Switchboard server."
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}
