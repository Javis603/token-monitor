import SwiftUI

/// The live-rendered appearance choices for the surface on stage.
struct LiveActivityGallery: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let context: ActivityContext
    @Binding var layout: LiveActivityLayout
    let surface: LiveActivitySurface
    let slot: LiveActivitySlot
    let onEdit: () -> Void

    private var stageAnimation: Animation? { reduceMotion ? nil : .snappy }
    private var canEdit: Bool { layout.sourceNeeds(for: surface, slot: slot).any }

    var body: some View {
        SurfaceCard {
            VStack(spacing: 16) {
                HStack(spacing: 8) {
                    Image(systemName: surface.systemImage)
                    Text(surface.title)
                    if surface != .compact {
                        Spacer(minLength: 8)
                        Button("Edit") { onEdit() }
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 16)
                            .padding(.vertical, 7)
                            .background(Color.primary.opacity(0.06), in: Capsule())
                            .buttonStyle(.plain)
                            .disabled(!canEdit)
                            .opacity(canEdit ? 1 : 0.4)
                    }
                }
                .font(.headline)
                .frame(maxWidth: .infinity, alignment: surface == .compact ? .center : .leading)
                Divider()
                switch surface {
                case .compact: compactGallery
                case .minimal: minimalGallery
                case .expanded: expandedGallery
                case .lockScreen: lockScreenGallery
                }
            }
        }
        .animation(stageAnimation, value: surface)
    }

    private var tileColumns: [GridItem] {
        Array(repeating: GridItem(.flexible(), spacing: 14), count: 4)
    }

    private var compactGallery: some View {
        LazyVGrid(columns: tileColumns, spacing: 18) {
            ForEach(LiveActivityLayout.CompactStyle.allCases.filter { $0 != .none }, id: \.self) { style in
                let badges = (layout.compactLeading.style == style ? ["L"] : [])
                    + (layout.compactTrailing.style == style ? ["R"] : [])
                squareTile(style.title, badges: badges) {
                    ActivityCompactItemView(context: context, slot: .init(style: style, source: layout[slot].source))
                } action: {
                    layout[slot].style = style
                }
            }
        }
    }

    private var minimalGallery: some View {
        LazyVGrid(columns: tileColumns, spacing: 18) {
            ForEach(LiveActivityLayout.MinimalStyle.allCases, id: \.self) { style in
                squareTile(style.title, badges: layout.minimal == style ? ["M"] : []) {
                    ActivityMinimalView(context: context.with { $0.minimal = style })
                } action: {
                    layout.minimal = style
                }
            }
        }
    }

    private var expandedGallery: some View {
        VStack(spacing: 22) {
            ForEach(LiveActivityLayout.ExpandedTemplate.allCases, id: \.self) { template in
                wideTile(template.title, badge: layout.expanded == template ? "E" : nil) {
                    SystemSurfaceFittedPreview(width: 380) {
                        ActivityExpandedPreview(context: context.with { $0.expanded = template })
                            .foregroundStyle(.white)
                            .background(.black, in: .rect(cornerRadius: 44, style: .continuous))
                            .environment(\.colorScheme, .dark)
                    }
                } action: {
                    layout.expanded = template
                }
            }
        }
    }

    private var lockScreenGallery: some View {
        VStack(spacing: 22) {
            ForEach(LiveActivityLayout.LockScreenTemplate.allCases, id: \.self) { template in
                wideTile(template.title, badge: layout.lockScreen == template ? "L" : nil) {
                    SystemSurfaceFittedPreview(width: 390) {
                        ActivityLockScreenView(context: context.with { $0.lockScreen = template })
                            .modifier(LockScreenGlass())
                            .padding(10)
                            .background(
                                LinearGradient(colors: [Color(red: 0.42, green: 0.47, blue: 0.62),
                                                        Color(red: 0.28, green: 0.29, blue: 0.4)],
                                               startPoint: .topLeading, endPoint: .bottomTrailing),
                                in: .rect(cornerRadius: 34, style: .continuous)
                            )
                            .environment(\.colorScheme, .dark)
                    }
                } action: {
                    layout.lockScreen = template
                }
            }
        }
    }

    /// A black squircle holding the live-rendered option, with a quiet shadow
    /// and its caption below; tiles in use carry letter badges.
    private func squareTile(
        _ caption: LocalizedStringKey,
        badges: [String],
        @ViewBuilder content: () -> some View,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(.black)
                    .aspectRatio(1, contentMode: .fit)
                    .overlay {
                        content()
                            .foregroundStyle(.white)
                            .environment(\.colorScheme, .dark)
                            .padding(5)
                    }
                    .shadow(color: .black.opacity(0.16), radius: 8, y: 5)
                TileCaption(caption: caption, badges: badges)
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(caption))
        .accessibilityAddTraits(badges.isEmpty ? .isButton : [.isButton, .isSelected])
    }

    /// A full-width live-rendered template with its caption below.
    private func wideTile(
        _ caption: LocalizedStringKey,
        badge: String?,
        @ViewBuilder content: () -> some View,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 10) {
                content()
                    .accessibilityHidden(true)
                    .shadow(color: .black.opacity(0.16), radius: 10, y: 6)
                TileCaption(caption: caption, badges: badge.map { [$0] } ?? [])
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .overlay {
            Color.clear
                .contentShape(.rect)
                .onTapGesture(perform: action)
                .accessibilityHidden(true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(caption))
        .accessibilityAddTraits(badge == nil ? .isButton : [.isButton, .isSelected])
    }
}

/// The caption under a tile, led by letter badges for where it is in use.
private struct TileCaption: View {
    let caption: LocalizedStringKey
    let badges: [String]

    var body: some View {
        HStack(spacing: 5) {
            ForEach(badges, id: \.self) { badge in
                Text(verbatim: badge)
                    .font(.system(size: 10, weight: .bold, design: .rounded))
                    .foregroundStyle(Color(uiColor: .systemBackground))
                    .frame(width: 17, height: 17)
                    .background(Color(uiColor: .label), in: Circle())
            }
            Text(caption)
                .font(.subheadline.weight(badges.isEmpty ? .regular : .semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
    }
}
