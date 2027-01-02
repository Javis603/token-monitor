import SwiftUI

/// Fixed tints for the widget meters and the Dynamic Island waveform.
enum ActivityPalette {
    static func quotaTint(_ provider: String?) -> Color {
        switch provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude": rgb(0xcc7c5e)
        case "codex": rgb(0x49a3b0)
        case "antigravity", "gemini": rgb(0x4285f4)
        case "openrouter": rgb(0x6566f1)
        case "deepseek", "dsh", "reasonix": rgb(0x4d6bfe)
        case "minimax", "mcode": rgb(0xf23f5d)
        case "kiro": rgb(0x9046ff)
        case "volcengine": rgb(0x006eff)
        case "qoder", "qodercn": rgb(0x2adb5c)
        case "ollama": rgb(0x888888)
        case "hermes": rgb(0xd4af37)
        case "cline": rgb(0x9d4edd)
        case "amp": rgb(0xf34e3f)
        case "openclaw": rgb(0xff4d4d)
        case "qwen", "alibaba": rgb(0x615ced)
        case "omp": rgb(0xed4abf)
        case "zed": rgb(0x4173e7)
        case "kilo", "kilocode": rgb(0xf8f676)
        case "commandcode": rgb(0x8c4edd)
        case "muse": rgb(0x0866ff)
        case "senpi": rgb(0x00d4ff)
        case "codebuddy": rgb(0x6c4dff)
        case "workbuddy": rgb(0x0dc8a5)
        case "cherrystudio": rgb(0xea5e5d)
        case "lmstudio": rgb(0x6c5ce7)
        case "unsloth": rgb(0x40b85a)
        case "meta": rgb(0x1d65c1)
        case "mistral": rgb(0xfa520f)
        case "cohere": rgb(0x39594d)
        case "doubao": rgb(0x1e37fc)
        case "hunyuan": rgb(0x0053e0)
        case "trae": rgb(0x32f08c)
        case "nvidia": rgb(0x74b71b)
        case "thirdparty": rgb(0x8090a6)
        case "opencode", "cursor", "factory", "droid", "kimi", "moonshot", "grok", "xai",
             "copilot", "pi", "mimo", "micode", "xiaomi", "zai", "zaiteam", "zcode",
             "proma", "devin", "fx", "stepfun", "typesafe", "opendesign", "prime-agent", "jcode", "hark", "thinkingmachines": .primary
        default: rgb(0x6ab4f0)
        }
    }

    static func rgb(_ hex: UInt32) -> Color {
        Color(
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255
        )
    }
}
