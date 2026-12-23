import Foundation
import Testing
import UIKit
@testable import TokenMonitor

struct LimitsPresentationTests {
    @Test func upstreamCatalogNamesAndProviderOrder() {
        #expect(MetricFormatter.currency(680, code: "CREDITS") == "680.00")
        #expect(WidgetPresentation.currency(680, sourceCode: "CREDITS", displayCode: "HKD", locale: Locale(identifier: "en_US")) == "680.00")
        #expect(ClientPresentation.displayName(for: "mistral") == "Mistral Vibe")
        for (id, name) in [("prime-agent", "Prime Agent"), ("jcode", "Jcode"), ("opendesign", "OpenDesign")] {
            #expect(ProviderPresentation.displayName(for: id) == name)
            #expect(ClientPresentation.displayName(for: id) == name)
        }
        #expect(LimitProviderOrder.sortedIDs(["typesafe", "mistral", "minimax", "thirdparty", "opendesign", "manus"], order: []) ==
            ["minimax", "mistral", "typesafe", "manus", "opendesign", "thirdparty"])
    }

    @Test func mistralWalletHasNoQuotaAndGrantsRemainSeparate() throws {
        let value = try provider(#"{"provider":"mistral","windows":[{"kind":"billing","label":"Included API","used":5,"limit":20,"remainingPercent":75,"currency":"EUR"},{"kind":"billing","label":"Included Vibe Code","remainingPercent":50},{"kind":"billing","metric":"credits","label":"Balance","remaining":30,"currency":"EUR","showMeter":false}]}"#)
        let windows = value.displayWindows
        #expect(value.remainingPercent(for: windows[2]) == nil)
        #expect(value.lowestRemainingPercent == 50)
        #expect(value.windowDetail(for: windows[0]) == "€15.00 / €20.00")
        #expect(LimitWindowSection.make(provider: value, windows: windows)[0].rows.map(\.count) == [1, 1, 1])
    }

    @Test func geminiClientAndModelUseDistinctBundledMarks() throws {
        #expect(ClientPresentation.displayName(for: "gemini") == "Gemini CLI")
        #expect(ProviderPresentation.displayName(for: "gemini") == "Gemini")
        #expect(ClientPresentation.assetName(for: "gemini") == "vendor-gemini-cli")
        #expect(ProviderPresentation.modelAssetName(for: "gemini-3-pro") == "vendor-gemini")
        #expect(ProviderPresentation.modelVendor(for: "inkling-1") == "thinkingmachines")
        #expect(ProviderPresentation.modelAssetName(for: "inkling-1") == "vendor-thinkingmachines")
        _ = try #require(UIImage(named: "vendor-gemini-cli"))
        #expect(LimitProviderOrder.sortedIDs(["opendesign", "hark", "manus"], order: []) == ["manus", "hark", "opendesign"])
        let qoder = try provider(#"{"provider":"qoder","windows":[{"kind":"billing","label":"Personal credits","remainingPercent":80},{"kind":"billing","label":"Team credits","remainingPercent":20}]}"#)
        #expect(LimitWindowSection.make(provider: qoder, windows: qoder.displayWindows)[0].rows.map(\.count) == [1, 1])
    }

    /// Every mark in the generated catalog must resolve to a compiled resource.
    @Test(arguments: VendorCatalog.marks.keys.sorted())
    func desktopProviderArtworkLoads(providerID: String) throws {
        let asset = ProviderPresentation.assetName(for: providerID)
        #expect(asset != ProviderPresentation.fallbackAssetName)
        _ = try #require(UIImage(named: asset))
        _ = try #require(UIImage(named: ClientPresentation.assetName(for: providerID)))
    }

    /// A pattern ICU rejects would otherwise drop its vendor silently.
    @Test(arguments: VendorCatalog.modelRules)
    func modelRulesCompile(pattern: String, vendor: String) throws {
        _ = try NSRegularExpression(pattern: pattern)
        #expect(VendorCatalog.marks[vendor] != nil)
    }

    @Test func unknownProvidersUseAppArtworkAndAliasesKeepTheirBrand() throws {
        #expect(ProviderPresentation.assetName(for: nil) == "VendorTokenMonitor")
        #expect(ProviderPresentation.assetName(for: "future-provider") == "VendorTokenMonitor")
        #expect(ProviderPresentation.assetName(for: " Factory ") == ProviderPresentation.assetName(for: "droid"))
        #expect(ProviderPresentation.assetName(for: "micode") == ProviderPresentation.assetName(for: "mimo"))
        #expect(ProviderPresentation.assetName(for: "kilocode") == ProviderPresentation.assetName(for: "kilo"))
        #expect(ProviderPresentation.assetName(for: "thirdparty") != ProviderPresentation.assetName(for: "newapi"))
        #expect(ProviderPresentation.assetName(for: "sub2api") != ProviderPresentation.assetName(for: "newapi"))
        _ = try #require(UIImage(named: "VendorTokenMonitor"))
    }

    private func provider(_ json: String) throws -> LimitProvider {
        try JSONDecoder().decode(LimitProvider.self, from: Data(json.utf8))
    }

    @Test func newCatalogNamesAndEncryptedWorkBuddyHintMatchDesktop() throws {
        #expect(ProviderPresentation.displayName(for: "notion") == "Notion AI")
        #expect(ProviderPresentation.displayName(for: "catpaw") == "CatPaw")
        let encrypted = try provider(#"{"provider":"workbuddy","status":"unauthorized","actionRequired":"appSessionEncrypted"}"#)
        #expect(encrypted.statusLabelKey == "Encrypted by app")
        #expect(encrypted.planCell == .status("Encrypted by app"))
        let unrelated = try provider(#"{"provider":"codex","status":"unauthorized","actionRequired":"appSessionEncrypted"}"#)
        #expect(unrelated.statusLabelKey == "Sign in again")
    }

    @Test func newHubAllowanceAndBalanceWindowsRetainValues() throws {
        let notion = try provider(#"{"provider":"notion","windows":[{"kind":"session","label":"Rolling","usedPercent":25},{"kind":"billing","label":"Monthly","usedPercent":45}]}"#)
        #expect(notion.displayWindows.map { notion.remainingPercent(for: $0) } == [75, 55])
        #expect(LimitWindowSection.make(provider: notion, windows: notion.displayWindows)[0].rows.count == 2)
        let minimax = try provider(#"{"provider":"minimax","windows":[{"kind":"billing","metric":"credits","label":"Balance","remaining":88,"currency":"CNY"}]}"#)
        #expect(minimax.displayWindows[0].remaining == 88)
        #expect(minimax.displayWindows[0].currency == "CNY")
        #expect(minimax.displayWindows[0].isCredits)
    }

    @Test func codexPairsPrimaryAndSeparatesMonthlyAndAdditional() throws {
        let value = try provider(#"{"provider":"codex","windows":[{"kind":"billing"},{"kind":"weekly"},{"kind":"session"},{"kind":"session","additional":true,"limitId":"reserve"}]}"#)
        let rows = try #require(LimitWindowSection.make(provider: value, windows: value.displayWindows).first).rows
        #expect(rows.map(\.count) == [2, 1, 1])
        #expect(rows[0].map(\.kind) == ["session", "weekly"])
        #expect(rows[1][0].kind == "billing")
        #expect(rows[2][0].additional == true)
        let lone = try provider(#"{"provider":"codex","windows":[{"kind":"weekly"}]}"#)
        #expect(LimitWindowSection.make(provider: lone, windows: lone.displayWindows)[0].rows.map(\.count) == [1])
    }

    @Test func claudeScopedWeeklyAndSpendUseWholeRows() throws {
        let value = try provider(#"{"provider":"claude","windows":[{"kind":"session"},{"kind":"weekly","label":""},{"kind":"weekly","label":"Fable"},{"kind":"billing","metric":"spend","showMeter":false}]}"#)
        let rows = LimitWindowSection.make(provider: value, windows: value.displayWindows)[0].rows
        #expect(rows.map(\.count) == [2, 1, 1])
        #expect(rows[1][0].label == "Fable")
        #expect(rows[2][0].showMeter == false)
    }

    @Test func cursorFullWidthAndAntigravityGroupsKeepTheirOwnPairs() throws {
        let cursor = try provider(#"{"provider":"cursor","windows":[{"kind":"billing","label":"Cursor Models"},{"kind":"billing","label":"Other Models"},{"kind":"weekly","label":"Grok Bot"}]}"#)
        #expect(LimitWindowSection.make(provider: cursor, windows: cursor.displayWindows)[0].rows.map(\.count) == [1, 1, 1])
        let antigravity = try provider(#"{"provider":"antigravity","windows":[{"kind":"session","label":"Gemini 5-hour"},{"kind":"session","label":"Claude/GPT 5-hour"},{"kind":"weekly","label":"Gemini weekly"},{"kind":"weekly","label":"Claude/GPT weekly"}]}"#)
        let groups = LimitWindowSection.make(provider: antigravity, windows: antigravity.displayWindows)
        #expect(groups.map(\.title) == ["Gemini", "Claude/GPT"])
        #expect(groups.map { $0.rows.map(\.count) } == [[2], [2]])
        #expect(groups[0].rows[0].map(\.label) == ["5-hour", "Weekly"])
        let legacy = try provider(#"{"provider":"antigravity","windows":[{"kind":"weekly","label":"Gemini Pro"},{"kind":"weekly","label":"Claude"}]}"#)
        #expect(LimitWindowSection.make(provider: legacy, windows: legacy.displayWindows)[0].rows.map(\.count) == [1, 1])
    }

    @Test func unknownWindowIsKeptAndZeroIsNotUnknown() throws {
        let value = try provider(#"{"provider":"devin","windows":[{"kind":"daily","resetsAt":"2026-10-09T00:00:00Z"},{"kind":"weekly","remainingPercent":0}]}"#)
        #expect(value.displayWindows.count == 2)
        #expect(value.displayWindows[0].effectiveRemainingPercent == nil)
        #expect(value.displayWindows[1].effectiveRemainingPercent == 0)
        #expect(LimitWindowSection.make(provider: value, windows: value.displayWindows)[0].rows.map(\.count) == [2])
    }

    @Test func resetCreditsDecodeSortFallbackAndPreserveRestrictions() throws {
        let value = try provider(#"{"provider":"claude","resetCredits":{"availableCount":1,"expirations":["bad","2026-10-29T00:00:00Z","2026-10-14T00:00:00Z"],"grants":[{"resetsLeft":1,"resetsTotal":2,"clears":["five_hour","seven_day","seven_day_overage_included"],"usableNow":false,"useRequiresLimit":true,"paused":true}]}}"#)
        let credits = try #require(value.resetCredits)
        #expect(credits.visibleCount == 1)
        #expect(credits.expirationDates.count == 2)
        #expect(credits.expirationDates[0] == Date.hubTimestamp(from: "2026-10-14T00:00:00Z"))
        let grant = try #require(credits.grants?.first)
        #expect(grant.clearedWindowLabels == ["Session", "Weekly"])
        #expect(grant.usableNow == false)
        #expect(grant.useRequiresLimit == true)
        #expect(grant.paused == true)
        let fallback = try provider(#"{"resetCredits":{"availableCount":3,"expirations":["bad"],"nextExpiresAt":"2026-10-14T00:00:00Z"}}"#)
        #expect(fallback.resetCredits?.expirationDates.count == 1)
        #expect(try provider(#"{"resetCredits":{"availableCount":0}}"#).resetCredits?.visibleCount == nil)
        #expect(try provider(#"{"resetCredits":{}}"#).resetCredits?.visibleCount == nil)
        #expect(try provider(#"{}"#).resetCredits == nil)
    }

    @Test func countdownKeepsDaysHoursAndHoursMinutes() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-08T00:00:00Z"))
        let en = Locale(identifier: "en")
        #expect(MetricFormatter.limitCountdown(to: now.addingTimeInterval(5 * 86400 + 14 * 3600), now: now, locale: en) == "5d 14h")
        #expect(MetricFormatter.limitCountdown(to: now.addingTimeInterval(3 * 3600 + 34 * 60), now: now, locale: en) == "3h 34m")
        #expect(MetricFormatter.limitCountdown(to: now.addingTimeInterval(10), now: now, locale: en) == "<1m")
        #expect(MetricFormatter.limitCountdown(to: now, now: now, locale: en) == "Now")
        // A zero second unit says nothing.
        #expect(MetricFormatter.limitCountdown(to: now.addingTimeInterval(2 * 3600), now: now, locale: en) == "2h")
        #expect(MetricFormatter.limitCountdown(to: now.addingTimeInterval(14 * 86400), now: now, locale: en) == "14d")
        #expect(MetricFormatter.shortCountdown(to: now.addingTimeInterval(5 * 86400 + 14 * 3600), now: now, locale: en) == "5d")
        #expect(MetricFormatter.shortCountdown(to: now.addingTimeInterval(54 * 60), now: now, locale: en) == "54m")
        #expect(MetricFormatter.resetCount(1, locale: en) == "1 reset")
        #expect(MetricFormatter.resetCount(3, locale: Locale(identifier: "zh-Hant")) == "3 次重設")
    }

    /// Expected values from desktop's `limitWindowPaceRemainingPercent`.
    @Test func paceNeedsALengthAndAReset() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-08T00:00:00Z"))
        func pace(_ fields: String) throws -> Double? {
            let json = #"{"kind":"session","remainingPercent":80,"resetsAt":"2026-10-08T01:00:00Z","windowMinutes":300\#(fields)}"#
            return try JSONDecoder().decode(LimitWindow.self, from: Data(json.utf8)).paceRemainingPercent(now: now)
        }
        #expect(try pace("") == 20)
        #expect(try pace(#","boundaryKind":"reset""#) == 20)
        #expect(try pace(#","boundaryKind":"expiry""#) == nil)
        #expect(try pace(#","metric":"credits""#) == nil)
        #expect(try pace(#","showMeter":false"#) == nil)
        // The reset is further away than the window is long, or already past.
        #expect(try JSONDecoder().decode(LimitWindow.self, from: Data(#"{"resetsAt":"2026-10-08T06:00:00Z","windowMinutes":300}"#.utf8)).paceRemainingPercent(now: now) == nil)
        #expect(try JSONDecoder().decode(LimitWindow.self, from: Data(#"{"resetsAt":"2026-10-07T23:00:00Z","windowMinutes":300}"#.utf8)).paceRemainingPercent(now: now) == nil)
    }

    @Test func onlyOldReadingsAreCaptioned() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-08T01:00:00Z"))
        let en = Locale(identifier: "en")
        #expect(try provider(#"{"updatedAt":"2026-10-08T00:50:00Z"}"#).staleness(now: now, locale: en) == nil)
        #expect(try provider(#"{"updatedAt":"2026-10-08T00:30:00Z"}"#).staleness(now: now, locale: en)?.hasPrefix("Updated") == true)
        #expect(try provider(#"{"updatedAt":"2026-10-08T00:50:00Z","stale":true}"#).staleness(now: now, locale: en)?.hasPrefix("Stale") == true)
        #expect(try provider(#"{"updatedAt":"2026-10-08T00:30:00Z","status":"unauthorized"}"#).staleness(now: now, locale: en) == nil)
    }

    @Test func summaryKeepsTheTightestWindowsInOrder() throws {
        let windows = [90, 5, 70, 40, 60].enumerated().map { #"{"kind":"weekly","label":"w\#($0.offset)","remainingPercent":\#($0.element)}"# }
        let account = try provider(#"{"provider":"cursor","windows":[\#(windows.joined(separator: ","))]}"#)
        #expect(account.summaryWindows(limit: 5).count == 5)
        #expect(account.summaryWindows(limit: 3).map(\.label) == ["w1", "w3", "w4"])
    }

    @Test func widgetQuotaCopyStaysEnglish() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-08T00:00:00Z"))
        #expect(WidgetPresentation.remaining(82, locale: WidgetPresentation.desktopQuotaLocale) == "82% left")
        #expect(WidgetPresentation.updateDescription(for: now, relativeTo: now) == "Updated just now")
        #expect(WidgetPresentation.updateDescription(for: now.addingTimeInterval(-12 * 60), relativeTo: now) == "Updated 12m ago")
        #expect(WidgetPresentation.resetDescription(to: now.addingTimeInterval(3 * 86_400 + 15 * 3_600), now: now) == "Reset 3d 15h")
        #expect(WidgetPresentation.resetDescription(to: now.addingTimeInterval(4 * 3_600 + 11 * 60), now: now) == "Reset 4h 11m")
        #expect(WidgetPresentation.resetDescription(to: now, now: now) == "Reset Now")
    }
}
