import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "token-monitor-hub",
		compatibilityDate: "2025-05-01",
		entrypoint: "src/index.js",
		env: {
			STALE_AFTER_MS: bindings.text("600000"),
			TOKEN_MONITOR_SECRET: bindings.secret(),
			HUB: bindings.durableObject({
				worker: "token-monitor-hub",
				exportName: "HubDO",
			}),
		},
		exports: {
			HubDO: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
