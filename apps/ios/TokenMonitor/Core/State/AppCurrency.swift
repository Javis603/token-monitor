import Foundation

nonisolated enum AppCurrency: String, CaseIterable, Identifiable, Sendable {
    case usd = "USD"
    case aud = "AUD"
    case brl = "BRL"
    case cad = "CAD"
    case chf = "CHF"
    case cny = "CNY"
    case eur = "EUR"
    case gbp = "GBP"
    case hkd = "HKD"
    case inr = "INR"
    case jpy = "JPY"
    case krw = "KRW"
    case sgd = "SGD"
    case twd = "TWD"

    var id: String { rawValue }

    var symbol: String {
        switch self {
        case .usd: "$"
        case .aud: "A$"
        case .brl: "R$"
        case .cad: "CA$"
        case .chf: "CHF "
        case .cny: "¥"
        case .eur: "€"
        case .gbp: "£"
        case .hkd: "HK$"
        case .inr: "₹"
        case .jpy: "JP¥"
        case .krw: "₩"
        case .sgd: "S$"
        case .twd: "NT$"
        }
    }

    var rateFromUSD: Double {
        switch self {
        case .usd: 1
        case .aud: 1.44
        case .brl: 5.51
        case .cad: 1.41
        case .chf: 0.82
        case .cny: 6.8
        case .eur: 0.89
        case .gbp: 0.74
        case .hkd: 7.8
        case .inr: 93.62
        case .jpy: 158
        case .krw: 1380
        case .sgd: 1.28
        case .twd: 31.5
        }
    }

    func displayName(locale: Locale) -> String {
        let identifier = locale.identifier.lowercased()
        let language: String
        if identifier.hasPrefix("zh") {
            language = identifier.contains("hant")
                || identifier.contains("tw")
                || identifier.contains("hk")
                ? "zh-Hant"
                : "zh-Hans"
        } else if identifier.hasPrefix("ja") {
            language = "ja"
        } else if identifier.hasPrefix("ko") {
            language = "ko"
        } else {
            language = "en"
        }

        let name: String = switch (self, language) {
        case (.usd, "zh-Hant"): "美元"
        case (.twd, "zh-Hant"): "新台幣"
        case (.hkd, "zh-Hant"): "港幣"
        case (.cny, "zh-Hant"): "人民幣"
        case (.usd, "zh-Hans"): "美元"
        case (.twd, "zh-Hans"): "新台币"
        case (.hkd, "zh-Hans"): "港币"
        case (.cny, "zh-Hans"): "人民币"
        case (.usd, "ja"): "米ドル"
        case (.twd, "ja"): "ニュー台湾ドル"
        case (.hkd, "ja"): "香港ドル"
        case (.cny, "ja"): "人民元"
        case (.usd, "ko"): "미국 달러"
        case (.twd, "ko"): "신 타이완 달러"
        case (.hkd, "ko"): "홍콩 달러"
        case (.cny, "ko"): "중국 위안"
        case (.usd, _): "US Dollar"
        case (.twd, _): "New Taiwan Dollar"
        case (.hkd, _): "Hong Kong Dollar"
        case (.cny, _): "Chinese Yuan"
        default: locale.localizedString(forCurrencyCode: rawValue) ?? rawValue
        }
        return "\(rawValue) — \(name)"
    }
}
