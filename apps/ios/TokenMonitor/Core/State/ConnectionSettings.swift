import Foundation
import Observation

@MainActor
@Observable
final class ConnectionSettings {
    var hubURL: String
    var secret: String
    private(set) var savedURLs: [String]
    private(set) var activeURL: String
    var validationMessage: String?

    @ObservationIgnored
    private let defaults: UserDefaults

    @ObservationIgnored
    private let keychain: any HubSecretStore

    init(
        defaults: UserDefaults = .standard,
        keychain: any HubSecretStore = KeychainStore(
            service: "com.javis.tokenmonitor.ios",
            account: "hub-secret"
        )
    ) {
        self.defaults = defaults
        self.keychain = keychain
        let stored = defaults.string(forKey: "hubURL") ?? ""
        let legacy = defaults.array(forKey: "savedHubURLs") == nil
        let previous = legacy ? (HubConfiguration.make(urlText: stored, secret: "")?.baseURL.absoluteString ?? stored) : stored
        activeURL = previous
        hubURL = previous
        savedURLs = defaults.stringArray(forKey: "savedHubURLs") ?? (previous.isEmpty ? [] : [previous])
        let scoped = keychain.scoped(to: previous)
        if defaults.array(forKey: "savedHubURLs") == nil {
            secret = (try? keychain.load()) ?? ""
        } else {
            secret = (try? scoped.load()) ?? ""
        }
    }

    var configuration: HubConfiguration? {
        guard !activeURL.isEmpty else { return nil }
        let legacy = defaults.array(forKey: "savedHubURLs") == nil
        let entry = legacy ? keychain : keychain.scoped(to: activeURL)
        guard let value = try? (entry.load() ?? "") else { return nil }
        return HubConfiguration.make(urlText: activeURL, secret: value)
    }

    func addHub() {
        hubURL = ""
        secret = ""
        validationMessage = nil
    }

    func editURL(_ value: String) {
        if HubConfiguration.make(urlText: value, secret: "")?.baseURL != HubConfiguration.make(urlText: hubURL, secret: "")?.baseURL {
            secret = ""
        }
        hubURL = value
    }

    func select(_ url: String) -> HubConfiguration? {
        guard savedURLs.contains(url) else { return nil }
        do {
            let entry = defaults.array(forKey: "savedHubURLs") == nil ? keychain : keychain.scoped(to: url)
            let value = try entry.load() ?? ""
            guard let next = HubConfiguration.make(urlText: url, secret: value) else { return nil }
            hubURL = url
            secret = value
            activeURL = url
            defaults.set(url, forKey: "hubURL")
            validationMessage = nil
            return next
        } catch {
            validationMessage = error.localizedDescription
            return nil
        }
    }

    func save() -> HubConfiguration? {
        guard let next = HubConfiguration.make(urlText: hubURL, secret: secret) else {
            validationMessage = String(localized: "Enter a valid HTTP or HTTPS Hub URL.")
            return nil
        }
        do {
            let url = next.baseURL.absoluteString
            if defaults.array(forKey: "savedHubURLs") == nil, !activeURL.isEmpty, activeURL != url,
               let previous = try keychain.load() {
                try keychain.scoped(to: activeURL).save(previous)
            }
            let entry = keychain.scoped(to: url)
            if next.secret.isEmpty { try entry.delete() } else { try entry.save(next.secret) }
            if !savedURLs.contains(url) { savedURLs.append(url) }
            defaults.set(savedURLs, forKey: "savedHubURLs")
            defaults.set(url, forKey: "hubURL")
            try? keychain.delete()
            activeURL = url
            hubURL = url
            validationMessage = nil
            return next
        } catch {
            validationMessage = error.localizedDescription
            return nil
        }
    }
}

extension ConnectionSettings {
    static var preview: ConnectionSettings {
        let defaults = UserDefaults(suiteName: "TokenMonitorPreview") ?? .standard
        let settings = ConnectionSettings(
            defaults: defaults,
            keychain: KeychainStore(
                service: "com.javis.tokenmonitor.ios.preview",
                account: "hub-secret"
            )
        )
        settings.hubURL = "https://hub.example.com"
        settings.activeURL = settings.hubURL
        settings.savedURLs = [settings.hubURL]
        settings.secret = "preview-secret"
        return settings
    }
}
