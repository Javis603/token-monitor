// The Edge Dock / Notch page's bridge: the shared bridge plus the main-process
// notch builders (src/electron/notch/data.js and panel.js), which run in the
// App's main process and are pure JavaScript.
import "./bridge.js";
import notchData from "../../src/electron/notch/data.js";
import notchPanel from "../../src/electron/notch/panel.js";

window.__TM_NOTCH__ = { buildNotchData: notchData.buildNotchData, notchPanelItems: notchPanel.notchPanelItems };
