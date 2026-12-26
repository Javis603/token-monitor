import SwiftUI

/// Day / Week / Month / Total, in desktop's short labels so four fit beside a
/// title. Each segment names the variant last used in its scope;
/// `PeriodVariantMenu` switches it.
struct PeriodPicker: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var selection: UsagePeriodKey
    var scopes = UsagePeriodScope.allCases

    @AppStorage("periodVariant.day") private var day = UsagePeriodKey.today
    @AppStorage("periodVariant.week") private var week = UsagePeriodKey.week
    @AppStorage("periodVariant.month") private var month = UsagePeriodKey.month

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                // Segments ignore Dynamic Type; a menu does not.
                picker.pickerStyle(.menu)
            } else {
                // A toolbar gives the control its ideal width, which cuts names short.
                picker.pickerStyle(.segmented).frame(minWidth: Double(scopes.count) * 52, idealWidth: Double(scopes.count) * 62)
            }
        }
        .onChange(of: selection, initial: true) { remember(selection) }
        .sensoryFeedback(.selection, trigger: selection)
    }

    private var picker: some View {
        Picker("Period", selection: scope) {
            ForEach(scopes) { Text(variant(for: $0).shortTitle).accessibilityLabel(Text(variant(for: $0).title)).tag($0) }
        }
    }

    private var scope: Binding<UsagePeriodScope> {
        Binding { selection.scope } set: { selection = variant(for: $0) }
    }

    private func variant(for scope: UsagePeriodScope) -> UsagePeriodKey {
        let saved: UsagePeriodKey = switch scope {
        case .day: day
        case .week: week
        case .month: month
        case .total: .allTime
        }
        return scope.variants.contains(saved) ? saved : scope.variants[0]
    }

    private func remember(_ period: UsagePeriodKey) {
        switch period.scope {
        case .day: day = period
        case .week: week = period
        case .month: month = period
        case .total: break
        }
    }
}

/// The dates being shown. Scopes with a second reading, such as This week and
/// Last 7 days, offer it from a menu here.
struct PeriodVariantMenu: View {
    @Environment(\.locale) private var locale
    @Binding var selection: UsagePeriodKey

    var body: some View {
        if selection.scope.variants.count > 1 {
            Menu {
                Picker("Period", selection: $selection) {
                    ForEach(selection.scope.variants) { Text($0.title).tag($0) }
                }
            } label: {
                HStack(spacing: 4) {
                    dates
                    Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect.inset(by: -12))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Period")
            .accessibilityValue(Text(selection.title))
        } else {
            dates
        }
    }

    private var dates: Text {
        selection.dateLabel(now: .now, locale: locale).map { Text(verbatim: $0) } ?? Text(selection.title)
    }
}

extension View {
    /// The picker under a pushed page's title, which leaves no room beside it.
    func periodBar(selection: Binding<UsagePeriodKey>) -> some View {
        safeAreaBar(edge: .top) {
            PeriodPicker(selection: selection)
                .frame(maxWidth: DesignTokens.readableWidth)
                .padding(.horizontal, DesignTokens.screenPadding)
                .padding(.vertical, 6)
        }
    }
}
