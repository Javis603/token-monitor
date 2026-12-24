import Foundation

/// Debug launch arguments for screenshots and UI checks. Release builds never
/// read the command line, so every flag is absent there.
///
///     --sample-data                 bundled fixtures instead of a Hub
///     --sample-loading              hold the initial Hub loading state
///     --sample-tab=<tab>            overview, limits, sessions, insights, settings
///     --sample-route=<route>        push a page: tools, models, devices, projects,
///                                   hub, live-activity, widgets
///     --sample-period=<period>      a UsagePeriodKey, e.g. last7
///     --sample-scroll=<id>          scroll a page to a section
///     --sample-limit-layout         the dense quota fixture
///     --sample-empty-sessions       no session summaries
///     --sample-many-sessions=<n>    n generated sessions, for scrolling checks
///     --sample-no-projects          sessions without project names
///     --sample-live-speed           a device generating output
///     --sample-limits-editor        open the provider order sheet
///     --sample-live-activity        start a Live Activity; --sample-live-single and
///                                   --sample-live-{leading,trailing,minimal,expanded,lock}=
///                                   override its layout
///     --sample-customizer-page=<p>  compact, minimal, expanded, lock
///     --sample-widget-preview=<f>   small, medium, large
///     --reload-widgets-only         refresh timelines and stop
nonisolated enum LaunchOptions {
    #if DEBUG
    private static let arguments = ProcessInfo.processInfo.arguments
    #else
    private static let arguments: [String] = []
    #endif

    static var usesSampleData: Bool { has("sample-data") }

    static func has(_ name: String) -> Bool { arguments.contains("--\(name)") }

    static func value(_ name: String) -> String? {
        let prefix = "--\(name)="
        return arguments.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
    }
}
