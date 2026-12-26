import { memo, useEffect, useRef, useState } from "react";
import { TOOLS_DIRECTORY, useSiteLang } from "../telemetryStore.js";
import { IconMask, useMediaQuery } from "../sharedUi.jsx";

var rows = [0, 1].map(row => TOOLS_DIRECTORY.filter((_, i) => i % 2 === row));
var capabilities = ["all", "usage", "limits", "sessions"].map(key => ({
  key,
  count: key === "all" ? TOOLS_DIRECTORY.length : TOOLS_DIRECTORY.filter(tool => tool[key]).length
}));

function ToolGroup({ items, duplicate }) {
  return (
    <div className="tool-group" aria-hidden={duplicate}>
      {items.map(tool => (
        <span className="tool-chip" key={tool.name}>
          <img className="tool-mark" src={`assets/icons/${tool.icon}.svg`} alt="" loading="lazy" decoding="async" />
          {tool.name}
        </span>
      ))}
    </div>
  );
}

const MarqueeRow = memo(function MarqueeRow({ items, repeat }) {
  var frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), [repeat]);

  // CSS drives both loops. Only adjust playback during a mouse transition,
  // without restarting the animation or slowing it on a touchscreen tap.
  function easeRate(event, target, duration) {
    if (event.pointerType !== "mouse" || !repeat) return;
    var animation = event.currentTarget.firstElementChild.getAnimations?.()[0];
    if (!animation) return;
    cancelAnimationFrame(frame.current);
    var from = animation.playbackRate;
    var start = performance.now();
    function step(now) {
      var progress = Math.min(1, Math.max(0, (now - start) / duration));
      var rate = target + (from - target) * (1 - progress) ** 4;
      if (animation.updatePlaybackRate) animation.updatePlaybackRate(rate);
      else animation.playbackRate = rate;
      if (progress < 1) frame.current = requestAnimationFrame(step);
    }
    frame.current = requestAnimationFrame(step);
  }

  return (
    <div className="tool-marquee" tabIndex={repeat ? undefined : 0}
      onPointerEnter={event => easeRate(event, 0.22, 420)}
      onPointerLeave={event => easeRate(event, 1, 680)}>
      <div className="tool-track">
        <ToolGroup items={items} />
        {repeat > 0 && <ToolGroup items={items.slice(0, repeat)} duplicate />}
      </div>
    </div>
  );
});

const ToolsPreview = memo(function ToolsPreview({ label, animate, paused }) {
  var compact = useMediaQuery("(max-width: 640px)");
  // Repeat only enough chips to cover the shell as each row wraps. At
  // 90px minimum plus its gap, a chip covers 98px on mobile or 100px desktop.
  var repeat = animate ? (compact ? 7 : 12) : 0;
  return (
    <div className="tools-marquee-stack" role="group" aria-label={label} data-animated={animate || undefined} data-paused={paused || undefined}>
      {rows.map((items, index) => <MarqueeRow key={index} items={items} repeat={repeat} />)}
    </div>
  );
});

export default function ToolsDirectory() {
  var { t } = useSiteLang();
  var animate = useMediaQuery("(prefers-reduced-motion: no-preference)");
  var [autoScroll, setAutoScroll] = useState(true);
  var [modalOpen, setModalOpen] = useState(false);
  var [query, setQuery] = useState("");
  var [capFilter, setCapFilter] = useState("all");
  var triggerRef = useRef(null);
  var dialogRef = useRef(null);
  var searchRef = useRef(null);

  useEffect(function manageModalFocus() {
    if (!modalOpen || !dialogRef.current) return undefined;
    if (!dialogRef.current.open) dialogRef.current.showModal();
    // Leave the keyboard closed on touch devices until the visitor taps search.
    if (window.matchMedia("(pointer: fine)").matches) searchRef.current.focus();
  }, [modalOpen]);

  function closeModal() {
    if (dialogRef.current && dialogRef.current.open) dialogRef.current.close();
    else {
      setModalOpen(false);
      if (triggerRef.current) triggerRef.current.focus();
    }
  }

  function modalClosed() {
    setModalOpen(false);
    if (triggerRef.current) triggerRef.current.focus();
  }

  var needle = query.trim().toLowerCase();
  var filtered = modalOpen && TOOLS_DIRECTORY.filter(function (tool) {
    if (capFilter !== "all" && !tool[capFilter]) return false;
    return !needle || tool.name.toLowerCase().includes(needle) || tool.path.toLowerCase().includes(needle);
  });

  return (
    <div className="tools-directory-band">
      <div className="tools-band-head">
        <div className="tools-band-summary">
          <p><strong>{TOOLS_DIRECTORY.length}+</strong>{" "}{t("tools.eyebrow", "tools and providers, in one place")}</p>
        </div>
        <button
          ref={triggerRef}
          type="button"
          className="tools-browse-btn"
          aria-haspopup="dialog"
          onClick={function () { setModalOpen(true); }}
        >
          <IconMask src="assets/icons/actions/search.svg" size={14} />
          <span>{t("tools.browse", "Browse all")}</span>
        </button>
      </div>

      <ToolsPreview label={t("tools.aria")} animate={animate} paused={!autoScroll || modalOpen} />

      {modalOpen ? (
        <dialog
          ref={dialogRef}
          className="tools-modal-backdrop"
          aria-labelledby="tools-modal-title"
          onClose={modalClosed}
          onClick={function (e) {
            if (e.target === e.currentTarget) closeModal();
          }}
        >
          <div className="tools-modal-panel">
            <header className="tools-modal-head">
              <div>
                <h3 id="tools-modal-title">{t("tools.modalTitle", "Supported Tools & Providers")}</h3>
                <p>{t("tools.modalSub", "Token usage, AI Tool Limits, and per-session detail tracked separately from local data.")}</p>
              </div>
              {animate && (
                <label className="tools-auto-scroll">
                  <span>{t("tools.autoScroll")}</span>
                  <input type="checkbox" role="switch" checked={autoScroll} onChange={e => setAutoScroll(e.target.checked)} />
                </label>
              )}
              <button
                type="button"
                className="tools-modal-close"
                aria-label={t("tools.close")}
                onClick={closeModal}
              >×</button>
            </header>

            <div className="tools-modal-toolbar">
              <div className="tools-search-box">
                <IconMask src="assets/icons/actions/search.svg" size={14} />
                <input
                  ref={searchRef}
                  type="search"
                  aria-label={t("tools.searchPlaceholder")}
                  value={query}
                  onChange={function (e) { setQuery(e.target.value); }}
                  placeholder={t("tools.searchPlaceholder", "Search tool, provider, or path...")}
                />
              </div>
              <div className="tools-filter-pills" role="group" aria-label={t("tools.filter.label")}>
                {capabilities.map(({ key, count }) => (
                  <button key={key} type="button" aria-pressed={capFilter === key} onClick={() => setCapFilter(key)}>
                    {t(`tools.filter.${key}`)} <span>{count}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="tools-matrix-scroll">
              <table className="tools-matrix-table">
                <thead>
                  <tr>
                    <th>{t("tools.col.tool", "Tool")}</th>
                    <th className="tools-matrix-path">{t("tools.col.path", "Source")}</th>
                    <th>{t("tools.col.usage", "Usage")}</th>
                    <th>{t("tools.col.limits", "Limits")}</th>
                    <th>{t("tools.col.sessions", "Sessions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(function (item) {
                    return (
                      <tr key={item.name}>
                        <td>
                          <span className="tools-matrix-name">
                            <img className="tool-mark" src={`assets/icons/${item.icon}.svg`} alt="" loading="lazy" decoding="async" />
                            <strong>{item.name}</strong>
                          </span>
                        </td>
                        <td className="tools-matrix-path"><code>{item.path}</code></td>
                        <td><span className={`cap-dot ${item.usage ? "is-yes" : "is-no"}`}>{item.usage ? "✓" : "—"}</span></td>
                        <td><span className={`cap-dot ${item.limits ? "is-yes" : "is-no"}`}>{item.limits ? "✓" : "—"}</span></td>
                        <td><span className={`cap-dot ${item.sessions ? "is-yes" : "is-no"}`}>{item.sessions ? "✓" : "—"}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {filtered.length === 0 ? (
                <div className="tools-matrix-empty">{t("tools.empty", "No matching tools or providers.")}</div>
              ) : null}
            </div>
          </div>
        </dialog>
      ) : null}
    </div>
  );
}
