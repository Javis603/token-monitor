import SwiftUI

/// Shared metrics and semantic colours. See apps/ios/DESIGN.md for the rules.
enum DesignTokens {
    static let screenPadding = 16.0
    static let sectionSpacing = 28.0
    static let headerSpacing = 10.0
    static let cardPadding = 16.0
    static let cardRadius = 24.0
    static let rowPadding = 12.0
    /// Width that keeps a single column readable on iPad and in landscape.
    static let readableWidth = 700.0
    /// Minimum hit target.
    static let controlHeight = 44.0

    static let canvas = adaptive(light: UIColor(red: 0.949, green: 0.953, blue: 0.965, alpha: 1),
                                 dark: UIColor(red: 0.027, green: 0.031, blue: 0.039, alpha: 1))
    static let surface = adaptive(light: .white, dark: UIColor(red: 0.078, green: 0.086, blue: 0.102, alpha: 1))
    /// The edge that separates a dark card from a dark canvas.
    static let hairline = adaptive(light: UIColor(white: 0, alpha: 0.05), dark: UIColor(white: 1, alpha: 0.09))
    /// The unlit side of a drawn solid.
    static let shade = adaptive(light: UIColor(red: 0.07, green: 0.24, blue: 0.45, alpha: 1), dark: .black)
    /// Light falling on the top of a page, from the app icon's blue.
    static let glow = adaptive(light: UIColor(red: 0.36, green: 0.58, blue: 0.98, alpha: 0.16),
                               dark: UIColor(red: 0.20, green: 0.40, blue: 0.86, alpha: 0.34))
    static let accent = Color.blue
    static let running = Color.mint
    static let warning = Color.orange
    static let critical = Color.red

    static let rowTitle = Font.subheadline.weight(.semibold)
    static let rowValue = Font.subheadline.weight(.medium)

    /// Total usage without a brand of its own, in the desktop's trend blue.
    static let usage = adaptive(light: UIColor(red: 0.22, green: 0.55, blue: 0.81, alpha: 1),
                                dark: UIColor(red: 0.45, green: 0.74, blue: 0.96, alpha: 1))
    /// Context window filling up, then nearly full.
    static let contextCaution = adaptive(light: UIColor(red: 0.47, green: 0.34, blue: 0.04, alpha: 1),
                                         dark: UIColor(red: 0.95, green: 0.85, blue: 0.45, alpha: 1))
    static let contextLow = adaptive(light: UIColor(red: 0.58, green: 0.24, blue: 0.08, alpha: 1),
                                     dark: UIColor(red: 0.96, green: 0.63, blue: 0.45, alpha: 1))

    private static func adaptive(light: UIColor, dark: UIColor) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : light })
    }
}
