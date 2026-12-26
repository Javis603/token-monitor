import SwiftUI

/// Names the colors of a stacked chart and reads each one's value.
struct UsageLegend: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    let composition: UsageComposition
    let shares: [UsageComposition.Share]
    let format: (UsageComposition.Share, Locale?) -> String

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 0))
        let clients = composition.leaders.map(Optional.some) + (composition.hasOther ? [nil] : [])
        layout {
            ForEach(clients, id: \.self) { client in
                if client != clients.first, !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 10) }
                cell(client)
            }
            // Few tools keep to the leading edge instead of spreading out.
            if clients.count < 3 { Spacer(minLength: 0).layoutPriority(-1) }
        }
    }

    private func cell(_ client: String?) -> some View {
        let share = shares.first { $0.client == client }
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                Circle().fill(composition.color(for: client)).frame(width: 7, height: 7)
                name(of: client).font(.caption).foregroundStyle(.secondary)
            }
            Text(verbatim: share.map { format($0, nil) } ?? "—")
                .accessibilityLabel(Text(verbatim: share.map { format($0, locale) } ?? String(localized: "No data", locale: locale)))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(share == nil ? .secondary : .primary)
                .monospacedDigit()
                .contentTransition(.numericText())
        }
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
        .minimumScaleFactor(0.75)
        .accessibilityElement(children: .combine)
    }

    private func name(of client: String?) -> Text {
        client.map { Text(verbatim: ClientPresentation.displayName(for: $0)) } ?? Text("Other")
    }
}

extension UsageComposition {
    /// Vendor colors. Several brands are monochrome, so each further one is a
    /// lighter shade of the label color.
    func color(for client: String?) -> Color {
        guard let client else { return Color(uiColor: .systemGray3) }
        let color = ClientPresentation.color(for: client)
        guard color == .primary, let index = leaders.firstIndex(of: client) else { return color }
        let earlier = leaders[..<index].count { ClientPresentation.color(for: $0) == .primary }
        return color.opacity([1, 0.6, 0.4, 0.25][min(earlier, 3)])
    }
}
