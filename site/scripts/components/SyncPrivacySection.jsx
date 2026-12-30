import { useState } from "react";
import { useSiteLang } from "../telemetryStore.js";
import { IconMask } from "../sharedUi.jsx";

var SYNC_MODES = [
  { id: "local", labelKey: "sync.mode.local", fallback: "Local Only" },
  { id: "icloud", labelKey: "sync.mode.icloud", fallback: "iCloud Drive" },
  { id: "hub", labelKey: "sync.mode.hub", fallback: "Self-Hosted Hub" }
];

var PAYLOAD_FIELDS = [
  {
    id: "device",
    labelKey: "privacy.field.device",
    fallback: "Device Identity",
    explainKey: "privacy.explain.device",
    explainFallback: "Only hostname, OS platform, and your chosen device label — never local file paths."
  },
  {
    id: "usage",
    labelKey: "privacy.field.usage",
    fallback: "Aggregated Counts & Cost",
    explainKey: "privacy.explain.usage",
    explainFallback: "The payload includes usage per tool and model, session identifiers and usage history."
  },
  {
    id: "limits",
    labelKey: "privacy.field.limits",
    fallback: "Hashed Limit Status",
    explainKey: "privacy.explain.limits",
    explainFallback: "Account identity is a one-way SHA-256 hash; OAuth tokens and cookies stay strictly on-device."
  }
];

var WIRE_EXAMPLE = [
  { id: "device", lines: [
    "{",
    "  \"deviceId\": \"macbook-pro\",",
    "  \"hostname\": \"MacBook Pro\",",
    "  \"platform\": \"darwin-arm64\",",
    "  \"agentVersion\": \"0.105.0\",",
    "  \"updatedAt\": \"2026-07-28T10:14:20.193Z\","
  ] },
  { id: "usage", lines: [
    "  \"today\": {",
    "    \"totalTokens\": 204092066,",
    "    \"costUsd\": 208.36,",
    "    \"clients\": { \"claude\": 93882350, \"codex\": 55104857 },",
    "    \"models\": { \"claude-fable-5-2\": 83677747, \"gpt-6.2-astra\": 48145778 },",
    "    \"sessions\": { \"codex:demo\": { \"client\": \"codex\", \"sessionId\": \"demo\", \"totalTokens\": 1234 } }",
    "  },",
    "  \"history\": { \"daily\": [{ \"date\": \"2026-07-27\", \"tokens\": 17200000, \"cost\": 17.20 }] },",
    "  \"month\": { /* \u2026 totals, clients, models \u2026 */ },",
    "  \"allTime\": { /* \u2026 totals, clients, models \u2026 */ },"
  ] },
  { id: "limits", lines: [
    "  \"limits\": {",
    "    \"providers\": [{",
    "      \"provider\": \"codex\",",
    "      \"accountKey\": \"sha256:9f2c\u2026\",",
    "      \"status\": \"ok\",",
    "      \"windows\": [{ \"kind\": \"weekly\", \"usedPercent\": 39, \"resetsAt\": \"2026-08-03T00:00Z\" }]",
    "    }]",
    "  }",
    "}"
  ] },
];

export default function SyncPrivacySection() {
  var { t } = useSiteLang();
  var [syncMode, setSyncMode] = useState("hub");
  var [hubFlavor, setHubFlavor] = useState("worker"); // widget | node | worker
  var [activeField, setActiveField] = useState("limits");

  var currentFieldInfo = PAYLOAD_FIELDS.find(function (f) { return f.id === activeField; }) || PAYLOAD_FIELDS[0];

  return (
    <div className="sync-privacy-stack">
      {/* Architecture & Sync Modes */}
      <div className="sync-arch-card" data-reveal-item="card">
        <div className="sync-arch-head">
          <div className="sync-arch-title">
            <h3>{t("sync.title", "How your devices stay in sync")}</h3>
            <p>{t("sync.lede", "Pick a mode to see where usage travels.")}</p>
          </div>
          <div className="sync-mode-tabs" role="group" aria-label={t("sync.title")}>
            {SYNC_MODES.map(function (m) {
              var active = syncMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  className={active ? "is-active" : ""}
                  onClick={function () { setSyncMode(m.id); }}
                >
                  {t(m.labelKey, m.fallback)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="sync-diagram-stage">
          {syncMode === "local" ? (
            <div className="sync-flow-row">
              <div className="sync-node">
                <IconMask src="assets/icons/views/session.svg" size={16} />
                <div><strong>{t("how.node.localLogs", "Local AI logs")}</strong><small>~/.claude, ~/.codex, SQLite</small></div>
              </div>
              <div className="sync-beam"><span className="sync-beam-pulse" /></div>
              <div className="sync-node">
                <IconMask src="assets/icons/actions/zap.svg" size={16} />
                <div><strong>tokscale</strong><small>{t("sync.local.scan", "Exact delta scan")}</small></div>
              </div>
              <div className="sync-beam"><span className="sync-beam-pulse" /></div>
              <div className="sync-node is-accent">
                <IconMask src="assets/icons/token-monitor.svg" size={16} />
                <div><strong>{t("how.node.widget", "Desktop Widget")}</strong><small>{t("sync.local.zeroNet", "Zero cloud, 100% offline")}</small></div>
              </div>
            </div>
          ) : null}

          {syncMode === "icloud" ? (
            <div className="sync-flow-row">
              <div className="sync-node-stack">
                <div className="sync-node"><IconMask src="assets/icons/devices/laptop.svg" size={15} /><strong>MacBook Pro</strong></div>
                <div className="sync-node"><IconMask src="assets/icons/devices/mini.svg" size={15} /><strong>Mac mini</strong></div>
              </div>
              <div className="sync-beam"><span className="sync-beam-pulse" /></div>
              <div className="sync-node is-accent">
                <IconMask src="assets/icons/os-apple.svg" size={16} />
                <div><strong>iCloud Drive</strong><small>{t("sync.icloud.desc", "Eventually consistent, zero server")}</small></div>
              </div>
              <div className="sync-beam"><span className="sync-beam-pulse" /></div>
              <div className="sync-node">
                <IconMask src="assets/icons/token-monitor.svg" size={16} />
                <div><strong>{t("sync.merged", "Merged Totals")}</strong><small>{t("sync.icloud.ios", "Desktop & macOS Widgets")}</small></div>
              </div>
            </div>
          ) : null}

          {syncMode === "hub" ? (
            <div className="sync-hub-wrap">
              <div className="sync-flow-row">
                <div className="sync-node-stack">
                  <div className="sync-node"><IconMask src="assets/icons/devices/laptop.svg" size={14} /><strong>{t("how.node.mac", "Mac Widget")}</strong></div>
                  <div className="sync-node"><IconMask src="assets/icons/devices/workstation.svg" size={14} /><strong>{t("how.node.windows", "Windows Widget")}</strong></div>
                  <div className="sync-node"><IconMask src="assets/icons/devices/server.svg" size={14} /><strong>{t("how.node.agent", "Headless Agent / WSL")}</strong></div>
                </div>
                <div className="sync-beam"><span className="sync-beam-pulse" /></div>
                <div className="sync-node is-accent is-hub">
                  <IconMask src="assets/icons/devices/server.svg" size={18} />
                  <div>
                    <strong>{t("how.node.hub", "Self-Hosted Hub")}</strong>
                    <small>
                      {hubFlavor === "widget"
                        ? t("how.backend.widget", "In-widget Hub")
                        : hubFlavor === "node"
                          ? t("how.backend.node", "Node CLI Hub (:17321)")
                          : t("how.backend.worker", "Cloudflare Worker + SSE")}
                    </small>
                  </div>
                </div>
                <div className="sync-beam"><span className="sync-beam-pulse" /></div>
                <div className="sync-node">
                  <IconMask src="assets/icons/token-monitor.svg" size={16} />
                  <div><strong>{t("how.node.summaryStream", "Live SSE Stream")}</strong><small>{t("sync.hub.sub3s", "3–5s multi-device updates")}</small></div>
                </div>
              </div>

              <div className="sync-backends-bar">
                <span>{t("how.backends", "Same ingest protocol across all 3 backends:")}</span>
                <div className="sync-backend-pills" role="group" aria-label={t("how.backends")}>
                  {[
                    { id: "widget", labelKey: "how.backend.widget", fallback: "In-widget hub" },
                    { id: "node", labelKey: "how.backend.node", fallback: "Node CLI hub" },
                    { id: "worker", labelKey: "how.backend.worker", fallback: "Cloudflare Worker" }
                  ].map(function (b) {
                    return (
                      <button
                        key={b.id}
                        type="button"
                        aria-pressed={hubFlavor === b.id}
                        className={hubFlavor === b.id ? "is-active" : ""}
                        onClick={function () { setHubFlavor(b.id); }}
                      >
                        {t(b.labelKey, b.fallback)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Privacy & Exact Wire Record Inspector */}
      <div className="privacy-split-grid">
        <div className="privacy-copy-card" data-reveal-item="card">
          <div className="privacy-shield-badge">
            <IconMask src="assets/icons/actions/shield-check.svg" size={16} />
            <span>{t("privacy.badge", "Verifiable wire contract")}</span>
          </div>
          <h3>{t("privacy.title", "Your code and conversations are not the product.")}</h3>
          <p>{t("privacy.body")}</p>

          <div className="privacy-never-box">
            <strong>{t("privacy.never", "Never synced or uploaded")}</strong>
            <ul>
              <li>{t("privacy.never.1", "Raw prompts or source files")}</li>
              <li>{t("privacy.never.2", "Conversation transcripts")}</li>
              <li>{t("privacy.never.3", "OAuth credentials, cookies, or provider payloads")}</li>
            </ul>
          </div>

          <div className="privacy-field-inspector">
            <div className="privacy-field-pills" role="group" aria-label={t("privacy.badge")}>
              {PAYLOAD_FIELDS.map(function (f) {
                return (
                  <button
                    key={f.id}
                    type="button"
                    aria-pressed={activeField === f.id}
                    className={activeField === f.id ? "is-active" : ""}
                    onClick={function () { setActiveField(f.id); }}
                  >
                    {t(f.labelKey, f.fallback)}
                  </button>
                );
              })}
            </div>
            <p className="privacy-field-explain" aria-live="polite">{t(currentFieldInfo.explainKey, currentFieldInfo.explainFallback)}</p>
          </div>
        </div>

        <div className="window term payload-window" data-reveal-item="card">
          <div className="window-bar">
            <div className="window-dots" aria-hidden="true"><i className="r" /><i className="a" /><i className="g" /></div>
            <span className="window-title">POST /api/ingest</span>
          </div>
          <pre className="term-body payload-body" role="region" aria-label="POST /api/ingest" tabIndex={0}><code>
            {WIRE_EXAMPLE.map(({ id, lines }) => (
              <span key={id} className={`payload-group ${activeField === id ? "is-highlighted" : ""}`}
                onClick={() => setActiveField(id)}>
                {lines.map(line => (
                  <span className="payload-line" key={line}>
                    <span className="payload-number" aria-hidden="true" />
                    <span>{line.split(/("[^"]*"(?=:))/g).map((part, index) =>
                      index % 2 ? <span className="payload-key" key={index}>{part}</span> : part)}</span>
                  </span>
                ))}
              </span>
            ))}
          </code></pre>
        </div>
      </div>
    </div>
  );
}
