import SwiftUI

/// "just now", "3m ago". Refreshes by the minute, so a list of readings stays
/// still instead of counting seconds.
struct AgeText: View {
    @Environment(\.locale) private var locale
    let date: Date

    init(_ date: Date) { self.date = date }

    var body: some View {
        TimelineView(.periodic(from: date, by: 60)) { timeline in
            Text(verbatim: date.ageText(relativeTo: timeline.date, locale: locale))
        }
    }
}
