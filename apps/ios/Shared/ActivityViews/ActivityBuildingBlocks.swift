import SwiftUI

struct ActivityMinimalView: View {
    let context: ActivityContext

    var body: some View {
        if context.agents.incomplete == true {
            ActivityUnknownWork()
        } else if (context.agents.waiting ?? 0) > 0 {
            Image(systemName: "bubble.left.fill")
                .font(.caption).foregroundStyle(.orange)
                .accessibilityLabel("Waiting")
        } else {
            ActivityMark(providerID: context.agents.clients.first, size: 15)
        }
    }
}

/// Preserve the full count when display labels exceed the ActivityKit byte budget.
struct ActivitySessionRows: View {
    let context: ActivityContext
    let limit: Int
    @Environment(\.isLuminanceReduced) private var dimmed
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if context.isStale {
                Label("Stale", systemImage: "clock")
            } else if context.agents.incomplete == true {
                Text("Session details unavailable")
            } else if context.agents.count == 0 {
                Text("No running sessions")
            } else if context.rows.isEmpty {
                Text("\(context.agents.running) running, \(context.agents.waiting ?? 0) waiting")
            } else {
                ForEach(Array(context.rows.prefix(limit).enumerated()), id: \.offset) { _, row in
                    session(row)
                }
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func session(_ row: ActivityState.Row) -> some View {
        let tool = ClientPresentation.displayName(for: row.client)
        return HStack(spacing: 7) {
            ActivityMark(providerID: row.client, size: 14)
            ViewThatFits(in: .horizontal) {
                if let title = row.title, let project = row.project, title != project {
                    HStack(spacing: 7) {
                        Text(verbatim: title).fontWeight(.semibold)
                        Text(verbatim: project).font(.caption).foregroundStyle(.secondary)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                Text(verbatim: row.title ?? row.project ?? tool).fontWeight(.semibold)
            }
            Spacer(minLength: 0)
            Text(row.waiting ? "Waiting" : "Running")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(dimmed ? Color.primary : row.waiting ? .orange : scheme == .dark ? .cyan : .blue)
                .fixedSize()
        }
        .lineLimit(1)
        .privacySensitive(row.title != nil || row.project != nil)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: [tool, row.title, row.project].compactMap { $0 }.joined(separator: ", ")))
        .accessibilityValue(row.waiting ? Text("Waiting") : Text("Running"))
    }
}
