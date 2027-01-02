import SwiftUI

nonisolated struct SessionFilter: Hashable, Sendable {
    var query = ""
    var client: String?
    var sortsByTokens = false
}

struct SessionSortMenu: View {
    @Binding var sortsByTokens: Bool

    var body: some View {
        Menu {
            Picker("Sort by", selection: $sortsByTokens) {
                Label("Recent activity", systemImage: "clock").tag(false)
                Label("Token usage", systemImage: "chart.bar").tag(true)
            }
            .pickerStyle(.inline)
        } label: {
            Label("Sort by", systemImage: sortsByTokens ? "chart.bar" : "arrow.up.arrow.down")
        }
        .accessibilityValue(sortsByTokens ? Text("Token usage") : Text("Recent activity"))
    }
}

struct SessionToolPicker: View {
    @Binding var selection: String?
    let clients: [String]

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 2) {
                option(nil) { Text("All tools").padding(.horizontal, 10) }
                ForEach(clients, id: \.self) { client in
                    option(client) {
                        let name = ClientPresentation.displayName(for: client)
                        if ClientPresentation.assetName(for: client) == ProviderPresentation.fallbackAssetName {
                            Text(verbatim: name).padding(.horizontal, 10)
                        } else {
                            BrandMark(asset: ClientPresentation.assetName(for: client))
                                .frame(width: 19, height: 19)
                                .accessibilityLabel(name)
                        }
                    }
                }
            }
        }
        .scrollIndicators(.hidden)
        .font(.subheadline.weight(.medium))
        .sensoryFeedback(.selection, trigger: selection)
    }

    private func option(_ client: String?, @ViewBuilder label: () -> some View) -> some View {
        let selected = selection == client
        return Button {
            selection = selected ? nil : client
        } label: {
            label()
                .frame(minWidth: DesignTokens.controlHeight, minHeight: DesignTokens.controlHeight)
                .foregroundStyle(selected ? DesignTokens.accent : Color.primary)
                .background(selected ? DesignTokens.accent.opacity(0.12) : Color.clear, in: Capsule())
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
