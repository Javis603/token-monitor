import { useEffect, useRef, useState } from "react";
import { TOOLS_DIRECTORY, useSiteLang } from "../telemetryStore.js";
import { IconMask, prefersReducedMotion } from "../sharedUi.jsx";

function MarqueeTrack({ items, reverse = false }) {
  var marqueeRef = useRef(null);
  var trackRef = useRef(null);
  var rafRef = useRef(0);
  var rateRef = useRef(1);

  function easeRate(target, duration) {
    var marquee = marqueeRef.current;
    var track = trackRef.current;
    if (!marquee || !track || prefersReducedMotion()) return;
    if (typeof track.getAnimations !== "function") return;
    cancelAnimationFrame(rafRef.current);
    var anims = track.getAnimations();
    var anim = anims.length ? anims[0] : null;
    if (!anim) return;
    var from = rateRef.current;
    var started = performance.now();
    function step(now) {
      var p = Math.min(1, (now - started) / duration);
      var eased = 1 - Math.pow(1 - p, 4);
      rateRef.current = from + (target - from) * eased;
      if (typeof anim.updatePlaybackRate === "function") anim.updatePlaybackRate(rateRef.current);
      else anim.playbackRate = rateRef.current;
      if (p < 1) rafRef.current = requestAnimationFrame(step);
    }
    rafRef.current = requestAnimationFrame(step);
  }

  useEffect(function cleanupRaf() {
    return function () { cancelAnimationFrame(rafRef.current); };
  }, []);

  return (
    <div
      className={`tool-marquee ${reverse ? "is-reverse" : ""}`}
      ref={marqueeRef}
      onPointerEnter={function () { easeRate(0.22, 420); }}
      onPointerLeave={function () { easeRate(1, 680); }}
    >
      <div className="tool-track" ref={trackRef}>
        {items.map(function (tool) {
          return (
            <span className="tool-chip" key={`a-${tool.name}`}>
              <span className="tool-mark" aria-hidden="true">
                <img src={`assets/icons/${tool.icon}.svg`} alt="" loading="lazy" />
              </span>
              <span>{tool.name}</span>
            </span>
          );
        })}
        {items.map(function (tool) {
          return (
            <span className="tool-chip" key={`b-${tool.name}`} aria-hidden="true">
              <span className="tool-mark">
                <img src={`assets/icons/${tool.icon}.svg`} alt="" loading="lazy" />
              </span>
              <span>{tool.name}</span>
            </span>
          );
        })}
      </div>
    </div>
  );
}

export default function ToolsDirectory() {
  var { t } = useSiteLang();
  var [modalOpen, setModalOpen] = useState(false);
  var [query, setQuery] = useState("");
  var [capFilter, setCapFilter] = useState("all");
  var triggerRef = useRef(null);
  var dialogRef = useRef(null);
  var searchRef = useRef(null);

  var half = Math.ceil(TOOLS_DIRECTORY.length / 2);
  var rowA = TOOLS_DIRECTORY.slice(0, half);
  var rowB = TOOLS_DIRECTORY.slice(half);

  useEffect(function manageModalFocus() {
    if (!modalOpen || !dialogRef.current) return undefined;
    if (!dialogRef.current.open) dialogRef.current.showModal();
    var timer = window.setTimeout(function () {
      if (searchRef.current) searchRef.current.focus();
    }, 30);
    return function cleanup() { window.clearTimeout(timer); };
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
  var filtered = TOOLS_DIRECTORY.filter(function (tool) {
    if (capFilter === "usage" && !tool.usage) return false;
    if (capFilter === "limits" && !tool.limits) return false;
    if (capFilter === "sessions" && !tool.sessions) return false;
    if (!needle) return true;
    return tool.name.toLowerCase().includes(needle) || tool.path.toLowerCase().includes(needle);
  });

  var usageCount = TOOLS_DIRECTORY.filter(function (item) { return item.usage; }).length;
  var limitsCount = TOOLS_DIRECTORY.filter(function (item) { return item.limits; }).length;
  var sessionsCount = TOOLS_DIRECTORY.filter(function (item) { return item.sessions; }).length;

  return (
    <div className="tools-directory-band">
      <div className="tools-band-head">
        <div className="tools-band-summary">
          <p><strong>56+</strong>{" "}{t("tools.eyebrow", "tools and providers, in one place")}</p>
        </div>
        <button
          ref={triggerRef}
          type="button"
          className="tools-browse-btn"
          onClick={function () { setModalOpen(true); }}
        >
          <IconMask src="assets/icons/actions/search.svg" size={14} />
          <span>{t("tools.browse", "Browse all")}</span>
        </button>
      </div>

      <div className="tools-marquee-stack" aria-label={t("tools.aria", "Supported AI coding tools and providers")}>
        <MarqueeTrack items={rowA} />
        <MarqueeTrack items={rowB} reverse />
      </div>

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
                  value={query}
                  onChange={function (e) { setQuery(e.target.value); }}
                  placeholder={t("tools.searchPlaceholder", "Search tool, provider, or path...")}
                />
              </div>
              <div className="tools-filter-pills" role="group" aria-label={t("tools.filter.label")}>
                <button type="button" aria-pressed={capFilter === "all"} className={capFilter === "all" ? "is-active" : ""} onClick={function () { setCapFilter("all"); }}>
                  {t("tools.filter.all", "All")} ({TOOLS_DIRECTORY.length})
                </button>
                <button type="button" aria-pressed={capFilter === "usage"} className={capFilter === "usage" ? "is-active" : ""} onClick={function () { setCapFilter("usage"); }}>
                  {t("tools.filter.usage", "Token Usage")} ({usageCount})
                </button>
                <button type="button" aria-pressed={capFilter === "limits"} className={capFilter === "limits" ? "is-active" : ""} onClick={function () { setCapFilter("limits"); }}>
                  {t("tools.filter.limits", "AI Tool Limits")} ({limitsCount})
                </button>
                <button type="button" aria-pressed={capFilter === "sessions"} className={capFilter === "sessions" ? "is-active" : ""} onClick={function () { setCapFilter("sessions"); }}>
                  {t("tools.filter.sessions", "Session Details")} ({sessionsCount})
                </button>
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
                            <span className="tool-mark"><img src={`assets/icons/${item.icon}.svg`} alt="" /></span>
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
