import SwiftUI

/// Pickers for what an appearance reads: which tool, account, window or period.
/// Shared by the page's own card and the preview's Edit sheet.
struct LiveActivitySourceFields: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    @Binding var source: ActivitySource
    let needs: LiveActivitySourceNeeds

    var body: some View {
        if needs.quota || needs.provider {
            LabeledContent("AI tool") {
                Picker("AI tool", selection: tool) {
                    Text("Automatic · lowest remaining").tag("auto:lowest")
                    Text("Automatic · most recently used").tag("auto:recent")
                    Divider()
                    ForEach(quotaProviderIDs, id: \.self) { providerID in
                        Label {
                            Text(verbatim: ProviderPresentation.displayName(for: providerID))
                        } icon: {
                            Image(uiImage: ProviderMenuArtwork.image(for: providerID, colorScheme: colorScheme))
                        }
                        .tag("provider:\(providerID)")
                    }
                }
                .labelsHidden()
            }
            .frame(minHeight: 44)
            if needs.quota, let providerID = source.providerID,
               accounts(for: providerID).count > 1 {
                LabeledContent("Account") {
                    Picker("Account", selection: $source.accountKey) {
                        Text("Lowest remaining").tag(String?.none)
                        if let key = source.accountKey, providerID == "alibaba",
                           accounts(for: providerID).contains(where: { $0.rawKey == key }) {
                            Text(verbatim: key).tag(Optional(key))
                        }
                        ForEach(accounts(for: providerID), id: \.id) { account in
                            Text(verbatim: account.title).tag(Optional(account.id))
                        }
                    }
                    .labelsHidden()
                }
                .frame(minHeight: 44)
            }
        }
        if needs.quota {
            LabeledContent("Quota window") {
                Picker("Quota window", selection: $source.window) {
                    ForEach(ActivitySource.Window.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .labelsHidden()
            }
            .frame(minHeight: 44)
            LabeledContent("Display") {
                Picker("Display", selection: $source.value) {
                    ForEach(ActivitySource.Value.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .labelsHidden()
            }
            .frame(minHeight: 44)
        }
        if needs.usage {
            LabeledContent("Tools") {
                Picker("Tools", selection: $source.scope) {
                    ForEach(ActivitySource.Scope.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .labelsHidden()
            }
            .frame(minHeight: 44)
        }
        if needs.period {
            LabeledContent("Period") {
                Picker("Period", selection: $source.period) {
                    ForEach(ActivitySource.Period.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .labelsHidden()
            }
            .frame(minHeight: 44)
        }
    }

    /// One picker for the provider choice: automatic by condition, or a named tool.
    private var tool: Binding<String> {
        Binding(
            get: {
                let value = source
                if let providerID = value.providerID { return "provider:\(providerID)" }
                return "auto:\(value.automatic.rawValue)"
            },
            set: { tag in
                var value = source
                if tag.hasPrefix("provider:") {
                    let providerID = String(tag.dropFirst("provider:".count))
                    if value.providerID != providerID { value.accountKey = nil }
                    value.providerID = providerID
                } else {
                    value.providerID = nil
                    value.accountKey = nil
                    value.automatic = ActivitySource.Automatic(rawValue: String(tag.dropFirst("auto:".count))) ?? .lowest
                }
                source = value
            }
        )
    }

    /// A provider's accounts as Limits shows them, honouring email masking.
    private func accounts(for providerID: String) -> [(id: String, rawKey: String, title: String)] {
        ((store.stats ?? .sample).limits?.providers ?? [])
            .filter { $0.normalizedProviderID == providerID }
            .compactMap { provider in
                guard let key = provider.accountKey?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !key.isEmpty else { return nil }
                let title = provider.accountTitle(maskingEmails: preferences.masksAccountEmails)
                if providerID == "alibaba" {
                    let region = provider.region ?? "cn"
                    return (provider.selectionKey, key, "\(title) · \(region.uppercased())")
                }
                return (key, key, title)
            }
    }

    /// Providers present in the Hub data, in the user's AI Limits order.
    private var quotaProviderIDs: [String] {
        let ids = ((store.stats ?? .sample).limits?.providers ?? [])
            .map(\.normalizedProviderID)
            .filter { !preferences.hiddenLimitProviders.contains($0) }
        return LimitProviderOrder.sortedIDs(ids, order: preferences.limitProviderOrder)
    }
}
