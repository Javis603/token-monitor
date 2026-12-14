import WidgetKit

// Called by the containing app so WidgetKit sees its identity and the request
// can outlive this function without losing the client process.
@_cdecl("token_monitor_reload_widget_timelines")
public func reloadWidgetTimelines(_ widgetKind: UnsafePointer<CChar>) {
    let kind = String(cString: widgetKind)
    let kinds = [kind, "\(kind).summary", "\(kind).activity", "\(kind).breakdown", "\(kind).quota"]
    for kind in kinds {
        WidgetCenter.shared.reloadTimelines(ofKind: kind)
    }
}
