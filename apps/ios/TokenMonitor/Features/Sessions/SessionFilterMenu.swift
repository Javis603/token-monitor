import SwiftUI

nonisolated struct SessionFilter: Hashable, Sendable {
    var client: String?
    var sortsByTokens = false
}

struct SessionFilterMenu: View {
    @Environment(\.colorScheme) private var colorScheme
    @Binding var filter: SessionFilter
    let clients: [String]

    var body: some View {
        Menu {
            Picker("Sort by", selection: $filter.sortsByTokens) {
                Label("Recent activity", systemImage: "clock").tag(false)
                Label("Token usage", systemImage: "chart.bar").tag(true)
            }
            Picker("Tool", selection: $filter.client) {
                Text("All tools").tag(nil as String?)
                ForEach(clients, id: \.self) { client in
                    Label {
                        Text(verbatim: ClientPresentation.displayName(for: client))
                    } icon: {
                        Image(uiImage: ProviderMenuArtwork.image(for: client, colorScheme: colorScheme))
                    }
                    .tag(Optional(client))
                }
            }
        } label: {
            Label("Filter", systemImage: "line.3.horizontal.decrease")
                .symbolVariant(filter.client == nil ? .none : .circle.fill)
        }
        .pickerStyle(.inline)
    }
}
