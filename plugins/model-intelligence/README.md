# Model Intelligence

![Model Intelligence page in Dashboard](assets/dashboard.png)

Interface example. Scores and prices update with the published feed.

## Installation and compatibility

Import the `.tmplugin` package or this entire directory in Token Monitor under Settings → Plugins and enable it. Open Model Intelligence in Dashboard. Requires Token Monitor newer than 0.109.0 with Dashboard pages, the Plugin UI Kit with model icons and all seven usage periods. Browsing the benchmarks requires no account, personal API key or usage data.

## Using the rankings

Turn on My models in the rankings to show matching models with positive recorded token usage for the selected Dashboard device and period across all seven Dashboard periods. Yesterday, This week, Last 7 days and Last 30 days require a current range snapshot for the selected device or every device in the aggregate. The plugin matches model IDs, release slugs and unambiguous names locally. Unknown models and entries without a score in the selected index are omitted. Usage is shown for context and never sent to the feed. The chart highlights matching points while retaining the full frontier and global ranks.

The initial comparison pairs the highest-scoring model with the next cheaper model on the frontier. Select a point or a model name to change the first model. Use the comparison dropdown to choose B and the swap button to exchange A and B. Hover over a point to see its rank, score and blended price. Focus the chart and use the arrow keys to move between price points, then press Enter to select. Click a shared point repeatedly to cycle through models with identical scores and prices. Differences are the first model minus the second, with price relative to the second. Rankings and the frontier use all scored models. Search and frontier filters narrow the list. Select a provider in the legend or dropdown to filter the list and highlight its points without changing the frontier. Ranking ties share the same position. Identical score and price pairs share one frontier point. The price axis is logarithmic.

The table compares Intelligence, Engineering and UI Design Elo side by side. Each column highlights the highest score among models with a score for the active chart metric, including ties. Turn on Heatmap to shade scores by rank within each metric. Filtering the table preserves those ranks. Sort by a metric to see its ranks. Missing scores appear as a dash and sort last. Click **+ B** on a row to compare it with A.

**Compare** keeps A and B alongside up to three additional models in the active ranking. **Alternatives** looks for a lower cost at or above A’s score minus three points (30 for UI Elo). It keeps choices that improve on cheaper candidates. The threshold is a browsing aid, not a statement of equivalent quality.

With My models enabled, estimates and alternatives use the same volume across all matched models in the selected period and device scope, before table filters. Recorded output, cache reads and cache writes are separated from ordinary input. Unclassified tokens and remaining non-cache tokens when output detail is missing use a 3:1 input/output blend. Missing cache rates use the input rate. This assumes identical tokens and cache activity across providers and excludes tiered pricing and other charges. It cannot predict actual bills, task success or future token counts.

**History** shows the selected A model's score and blended base price using the current input share. The plugin keeps the last observed publication per UTC day for up to 90 publication days on this device. It does not merge different releases, backfill missed days or retain usage in this archive. A new installation needs two distinct publication days for a trend.

The price is the input/output weighted average in USD per million tokens at the base rate. It excludes discounts, context tiers, cache, extra tools and other charges. This is neither a subscription cost nor the cost of completing a task.

## Data updates

Open the page to see bundled scores immediately. The plugin backend reads its last validated local snapshot and, while the page is visible, checks GitHub for a newer [JSON feed](https://raw.githubusercontent.com/Javis603/token-monitor/model-data/v1.json) once an hour. Expand Sources & method below the rankings to see update times and refresh manually. Refresh now bypasses that interval and checks the published feed. The plugin sends no keys, selections or usage records. GitHub receives the usual network request metadata. Failed downloads leave the current scores in place and retry after 15 minutes while visible.

Published and Last checked show the feed publication time and the last successful check in local time. Source dates below the chart and under Sources can be earlier. An unchanged upstream release can keep the same scores through many checks.

## Sources

- Source: Artificial Analysis (artificialanalysis.ai) via OpenRouter (openrouter.ai/rankings).
- Source: Design Arena (www.designarena.ai) via OpenRouter (openrouter.ai/rankings).
- [OpenRouter Data API](https://openrouter.ai/docs/cookbook/administration/data-api) results are licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Data has been filtered, joined, ranked and visualized. Intelligence and Engineering are separate indices, not coding accuracy. Each index may use a different best configuration. UI Design uses the highest UI Components Elo per model across available variants. Elo and AA indices are on different scales. Missing scores or unmatched prices are excluded, never zero-filled.
- [Models.dev](https://models.dev/api.json) OpenRouter catalog names and base prices, Copyright (c) 2025 models.dev, MIT (see LICENSE). Catalog prices may differ from a specific endpoint.
- Snapshot dates are shown under Sources. The plugin code is MIT licensed. Benchmark data retains its own license.

## Maintainers

Set the repository Actions secret `OPENROUTER_API_KEY`. The **Update Model Intelligence** workflow runs at 00:17, 06:17, 12:17 and 18:17 UTC. To request an earlier publication, use **Actions → Update Model Intelligence → Run workflow** on `main`. After a successful run, use **Refresh now** in the plugin. Only the workflow needs upstream credentials.

The workflow publishes changed data as `v1.json` on the dedicated `model-data` branch. A malformed feed, regressing source date or loss of more than half the models in any category blocks publication. A failed run leaves the previous file available. No plugin release is required for data changes.

For a local build, run `node scripts/update-model-intelligence.mjs` with the environment variable above, or pass a directory containing `artificial-analysis.json`, `design-arena.json` and `catalog.json`, followed by the pricing date (YYYY-MM-DD). The output defaults to `v1.json` in the current directory. Set `MODEL_FEED_OUTPUT` to change the path. The bundled offline baseline is separate.
