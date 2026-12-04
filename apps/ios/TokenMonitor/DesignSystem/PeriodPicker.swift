import SwiftUI
import UIKit

struct PeriodPicker<MoreOptions: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var selection: UsagePeriodKey
    var compact = false
    var periods = UsagePeriodKey.allCases
    let moreOptions: MoreOptions

    init(selection: Binding<UsagePeriodKey>, compact: Bool = false,
         periods: [UsagePeriodKey] = UsagePeriodKey.allCases,
         @ViewBuilder moreOptions: () -> MoreOptions = { EmptyView() }) {
        _selection = selection
        self.compact = compact
        self.periods = periods
        self.moreOptions = moreOptions()
    }
    @ScaledMetric(relativeTo: .caption) private var segmentWidth = 68

    private var shortcuts: [UsagePeriodKey] {
        periods.filter { [.today, .month, .allTime].contains($0) }
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            if !dynamicTypeSize.isAccessibilitySize {
                HStack(spacing: 4) {
                    PeriodSegments(options: shortcuts, selection: $selection)
                        .frame(width: segmentWidth * Double(shortcuts.count), height: DesignTokens.controlHeight)
                    calendarMenu(showTitle: !shortcuts.contains(selection))
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            calendarMenu(showTitle: true)
        }
        .frame(maxWidth: compact ? nil : .infinity)
        .sensoryFeedback(.selection, trigger: selection)
    }

    private func calendarMenu(showTitle: Bool) -> some View {
        Menu {
            Picker("Period", selection: $selection) {
                ForEach(periods) { period in
                    Text(LocalizedStringKey(period.title)).tag(period)
                }
            }
            .pickerStyle(.inline)
            moreOptions
        } label: {
            Group {
                if showTitle {
                    HStack(spacing: 3) {
                        Text(LocalizedStringKey(selection.shortLabel))
                        Image(systemName: "chevron.down").font(.caption2)
                    }
                } else {
                    Image(systemName: "calendar")
                }
            }
            .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel(Text("Period"))
        .accessibilityValue(Text(LocalizedStringKey(selection.title)))
    }
}

// An additional calendar range leaves both shortcuts unselected.
private struct PeriodSegments: UIViewRepresentable {
    @Environment(\.locale) private var locale
    let options: [UsagePeriodKey]
    @Binding var selection: UsagePeriodKey

    func makeUIView(context: Context) -> UISegmentedControl {
        let control = UISegmentedControl(items: options.map(\.shortLabel))
        control.addAction(UIAction { action in
            guard let sender = action.sender as? UISegmentedControl,
                  options.indices.contains(sender.selectedSegmentIndex) else { return }
            selection = options[sender.selectedSegmentIndex]
        }, for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UISegmentedControl, context: Context) {
        for (index, period) in options.enumerated() {
            control.setTitle(String(localized: String.LocalizationValue(period.shortLabel), locale: locale),
                             forSegmentAt: index)
        }
        control.selectedSegmentIndex = options.firstIndex(of: selection) ?? UISegmentedControl.noSegment
    }
}
