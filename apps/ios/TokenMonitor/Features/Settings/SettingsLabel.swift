import SwiftUI

/// A settings row: icon, title with an optional line under it, current value.
struct SettingsLabel<Value: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: LocalizedStringKey
    var detail: Text?
    let systemImage: String
    let tint: Color
    @ViewBuilder let value: Value

    var body: some View {
        HStack(spacing: 12) {
            SettingsIcon(systemImage: systemImage, tint: tint)
            let stacked = dynamicTypeSize.isAccessibilitySize
            let layout = stacked
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(spacing: 8))
            layout {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                    if let detail { detail.font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                .layoutPriority(1)
                if !stacked { Spacer(minLength: 8) }
                value.foregroundStyle(.secondary).lineLimit(stacked ? nil : 1)
            }
        }
    }
}

extension SettingsLabel where Value == EmptyView {
    init(_ title: LocalizedStringKey, systemImage: String, tint: Color) {
        self.init(title: title, systemImage: systemImage, tint: tint) { EmptyView() }
    }
}

/// iOS-Settings-style colored rounded-square icon.
struct SettingsIcon: View {
    let systemImage: String
    let tint: Color

    @ScaledMetric(relativeTo: .subheadline) private var size = 30.0

    var body: some View {
        Image(systemName: systemImage)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(tint, in: .rect(cornerRadius: 8, style: .continuous))
            .accessibilityHidden(true)
    }
}
