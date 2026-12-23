import SwiftUI

nonisolated enum ProviderPresentation {
    static func displayName(for provider: String?) -> String {
        switch normalizedID(provider) {
        case "claude": "Claude"
        case "codex": "Codex"
        case "cursor": "Cursor"
        case "antigravity": "Antigravity"
        case "junie": "Junie"
        case "opencodereview": "OpenCodeReview"
        case "opencode": "OpenCode"
        case "openrouter": "OpenRouter"
        case "deepseek": "DeepSeek"
        case "minimax": "MiniMax"
        case "mistral": "Mistral"
        case "gemini": "Gemini"
        case "hark": "Hark"
        case "thinkingmachines": "Thinking Machines"
        case "opendesign": "OpenDesign"
        case "prime-agent": "Prime Agent"
        case "jcode": "Jcode"
        case "mimo", "micode": "Xiaomi MiMo"
        case "grok": "Grok"
        case "copilot": "GitHub Copilot"
        case "kiro": "Kiro"
        case "zai": "GLM"
        case "zaiteam": "GLM Team"
        case "volcengine": "Volcengine"
        case "qoder": "Qoder"
        case "kimi": "Kimi"
        case "ollama": "Ollama"
        case "cline": "Cline"
        case "factory", "droid": "Factory Droid"
        case "zed": "Zed"
        case "commandcode": "Command Code"
        case "workbuddy": "WorkBuddy"
        case "codebuddy": "CodeBuddy"
        case "devin": "Devin"
        case "typesafe": "TypeSafe"
        case "trae": "Trae CN"
        case "alibaba": "Alibaba Cloud"
        case "stepfun": "StepFun"
        case "thirdparty": "Third-party APIs"
        case "newapi": "New API"
        case "sub2api": "Sub2API"
        case "qodercn": "Qoder CN"
        case "kilo", "kilocode": "Kilo"
        case "amp": "Amp"
        case "omp": "Oh My Pi"
        case "senpi": "OmO Native"
        case "goose": "Goose"
        case "catpaw": "CatPaw"
        case "notion": "Notion AI"
        case "manus": "Manus"
        case "muse": "Muse"
        case "zcode": "ZCode"
        case "reasonix": "Reasonix"
        case "dsh": "DeepSeek Harness"
        case "cherrystudio": "Cherry Studio"
        case "lmstudio": "LM Studio"
        case "unsloth": "Unsloth"
        case "fx": "fx"
        case "mcode": "MiniMax Code"
        default:
            provider?.capitalized ?? "Provider"
        }
    }

    static func assetName(for provider: String?) -> String {
        provider?.lowercased() == "gemini" ? "VendorGemini" : WidgetPresentation.assetName(for: provider)
    }

    /// Raw Desktop brand colors from src/shared/vendorPresentation.js.
    /// Monochrome brands use adaptive ink so meters remain visible in dark mode.
    static func color(for provider: String?) -> Color {
        switch normalizedID(provider) {
        case "claude": rgb(0xcc7c5e)
        case "codex": rgb(0x49a3b0)
        case "antigravity", "gemini": rgb(0x4285f4)
        case "openrouter": rgb(0x6566f1)
        case "deepseek", "dsh", "reasonix": rgb(0x4d6bfe)
        case "minimax", "mcode": rgb(0xf23f5d)
        case "kiro": rgb(0x9046ff)
        case "volcengine": rgb(0x006eff)
        case "junie": rgb(0x47E054)
        case "opencodereview": rgb(0x2BDE5E)
        case "qoder", "qodercn": rgb(0x2adb5c)
        case "ollama": rgb(0x888888)
        case "hermes": rgb(0xd4af37)
        case "cline": rgb(0x9d4edd)
        case "amp": rgb(0xf34e3f)
        case "openclaw": rgb(0xff4d4d)
        case "qwen", "alibaba": rgb(0x615ced)
        case "omp": rgb(0xed4abf)
        case "senpi": rgb(0x00d4ff)
        case "catpaw": rgb(0x00ffa2)
        case "zed": rgb(0x4173e7)
        case "kilo", "kilocode": rgb(0xf8f676)
        case "commandcode": rgb(0x8c4edd)
        case "muse": rgb(0x0866ff)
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
             "proma", "devin", "fx", "stepfun", "typesafe", "goose", "notion", "opendesign", "prime-agent", "jcode", "hark", "thinkingmachines": .primary
        default: rgb(0x6ab4f0)
        }
    }

    /// Use related bundled artwork where available, and meaningful SF Symbols otherwise.
    private static func normalizedID(_ provider: String?) -> String? {
        provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func rgb(_ hex: UInt32) -> Color {
        Color(
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255
        )
    }

    static func modelVendor(for model: String) -> String? {
        let name = model.lowercased()
        if name.range(of: #"^(cursor-)?auto$"#, options: .regularExpression) != nil { return "cursor" }
        if name.range(of: #"claude|anthropic|sonnet|opus|haiku"#, options: .regularExpression) != nil { return "claude" }
        if name.range(of: #"gpt|openai|codex|^o[134](?:-|$)|o[134]-(mini|pro|preview)|chatgpt"#, options: .regularExpression) != nil { return "codex" }
        if name.range(of: #"gemini|gemma|google"#, options: .regularExpression) != nil { return "gemini" }
        if name.range(of: #"grok|xai"#, options: .regularExpression) != nil { return "grok" }
        if name.range(of: #"deepseek"#, options: .regularExpression) != nil { return "deepseek" }
        if name.range(of: #"nemotron|nvidia"#, options: .regularExpression) != nil { return "nvidia" }
        if name.range(of: #"llama|meta|(?:^|[^a-z0-9])muse-(?:spark|wonder|glimmer|image|voice)(?:-|$)"#, options: .regularExpression) != nil { return "meta" }
        if name.range(of: #"mistral|mixtral|codestral"#, options: .regularExpression) != nil { return "mistral" }
        if name.range(of: #"qwen|qwq|qvq|qmodel"#, options: .regularExpression) != nil { return "qwen" }
        if name.range(of: #"kimi|moonshot|k2d6-agent|k3-agent|(?:^|[^a-z0-9])k[23](?:[^a-z0-9]|$)"#, options: .regularExpression) != nil { return "kimi" }
        if name.range(of: #"chatglm|\bglm-|\bzai\b|z\.ai|zhipu"#, options: .regularExpression) != nil { return "zai" }
        if name.range(of: #"cohere|command-r"#, options: .regularExpression) != nil { return "cohere" }
        if name.range(of: #"mimo|xiaomi"#, options: .regularExpression) != nil { return "xiaomi" }
        if name.range(of: #"minimax|\babab"#, options: .regularExpression) != nil { return "minimax" }
        if name.range(of: #"doubao|\bseed(?:-|$)"#, options: .regularExpression) != nil { return "doubao" }
        if name.range(of: #"stepfun|step-"#, options: .regularExpression) != nil { return "stepfun" }
        if name.range(of: #"hy\d|hunyuan"#, options: .regularExpression) != nil { return "hunyuan" }
        if name.range(of: #"^swe[-_]|devin|cognition"#, options: .regularExpression) != nil { return "devin" }
        if name.range(of: #"inkling|thinking[ -]?machines"#, options: .regularExpression) != nil { return "thinkingmachines" }
        if name.range(of: #"^big-pickle$"#, options: .regularExpression) != nil { return "opencode" }
        return nil
    }
}
