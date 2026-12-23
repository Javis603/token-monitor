import SwiftUI

/// Monochrome mark and provider name.
struct ActivityProviderName: View {
    let providerID: String?
    var font: Font = .subheadline.weight(.semibold)
    var markSize: CGFloat = 15

    var body: some View {
        HStack(spacing: 6) {
            ActivityMark(providerID: providerID, size: markSize)
            Text(verbatim: providerID.map { ClientPresentation.displayName(for: $0) } ?? "Token Monitor")
                .font(font)
                .lineLimit(1)
        }
    }
}

/// One quota window as the desktop draws it: label and "99% left", the
/// meter, then "Reset 1h 52m".
struct ActivityWindowColumn: View {
    let context: ActivityContext
    let quota: ActivityState.Quota
    let window: ActivityState.Window
    let value: ActivitySource.Value

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: window.label)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 4)
                Text(verbatim: context.valueText(window, value))
                    .fontWeight(.semibold)
            }
            .font(.caption.monospacedDigit())
            .lineLimit(1)
            ActivityMeter(fraction: context.fraction(window, value), tint: ActivityPalette.quotaTint(quota.providerID))
            Text(verbatim: context.resetText(window).map(context.resetLabel) ?? " ")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}

/// The resolved window and the record's next one, side by side.
struct ActivityWindowColumns: View {
    let context: ActivityContext
    let reading: ActivityContext.Reading?

    var body: some View {
        if let reading {
            HStack(alignment: .top, spacing: 16) {
                ForEach(Array(context.windows(for: reading).prefix(2).enumerated()), id: \.offset) { _, window in
                    ActivityWindowColumn(context: context, quota: reading.quota, window: window, value: reading.value)
                }
            }
        } else {
            ActivityNoQuota()
        }
    }
}

struct ActivityNoQuota: View {
    var body: some View {
        Text("No quota windows available")
            .font(.caption)
            .foregroundStyle(.secondary)
    }
}

/// A small uppercase label, the desktop's "TOTAL TOKENS".
struct ActivityCaption: View {
    let title: LocalizedStringKey

    var body: some View {
        Text(title)
            .font(.caption2.weight(.medium))
            .textCase(.uppercase)
            .kerning(0.5)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }
}

/// The stale chip, or a self-updating "1 minute ago".
struct ActivityFreshness: View {
    let context: ActivityContext
    var source: ActivitySource? = nil

    private var dataDate: Date {
        source.flatMap { context.reading($0)?.quota.updatedAt } ?? context.state.updatedAt
    }

    var body: some View {
        if context.sourceIsStale(source) {
            Text("Stale")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(Color.secondary.opacity(0.18), in: Capsule())
                .fixedSize()
        } else if dataDate > .distantPast {
            Text(.currentDate, format: .reference(
                to: dataDate, allowedFields: [.minute, .hour, .day], maxFieldCount: 1
            ).locale(context.locale))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .accessibilityLabel(Text("Updated"))
        }
    }
}

/// The same work indicator in expanded and Lock Screen headers, with no
/// extra status sentence that can truncate beside a quota or currency value.
struct ActivityRunningLabel: View {
    let agents: ActivityState.Agents
    let updatedAt: Date
    let isStale: Bool

    var body: some View {
        if agents.incomplete == true || agents.running > 0 || (agents.waiting ?? 0) > 0 {
            ActivityWorkStatus(agents: agents, updatedAt: updatedAt, isStale: isStale)
        }
    }
}
