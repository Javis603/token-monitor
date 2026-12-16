# 模型評測

在儀表板比較模型評分與 API 價格，或查看所選裝置和期間用過的模型。支援離線瀏覽和手動更新。

![Dashboard 中的模型評測頁面](assets/dashboard.png)

介面示例；評分與價格會隨公開資料來源更新。

## 安裝與相容性

請使用高於 0.109.0 的 Token Monitor 桌面版，需支援儀表板插件分頁、模型圖示及七種用量週期。在「設定 → 插件」匯入 `.tmplugin` 檔案或完整插件資料夾。

在「設定 → 插件」啟用後，從儀表板開啟「模型評測」。選取圖上的點或模型名稱可設定模型 A。要指定模型 B，請按排行榜該列的 **+ B**，或使用比較面板的下拉選單。「我的模型」只在本機比對用量，不會上傳紀錄。缺少評分或無法辨識的模型不會列出。

## 如何閱讀排行榜

各欄最高分以主題色標示，並列同分也會顯示。開啟「熱圖」可依各欄排名查看深淺，破折號代表未評分。歷史走勢保留本機最近 90 個有發布資料的 UTC 日期，至少需要兩個日期才會繪圖，不補回安裝前的資料。

混合價按輸入與輸出比例計算，單位為每百萬 Token 的美元價格，不含訂閱、快取及折扣。頁面開啟時每小時檢查一次 GitHub 的資料，展開排名下方的資料來源即可手動更新。無需 API 金鑰。

並排比較最多五個模型、尋找較便宜的替代方案，並查看本機累積的評分及價格走勢。「我的模型」按已記錄的輸出及快取用量試算 API 費用，缺少快取價格時按輸入價計算。

---

Artificial Analysis · Design Arena via [OpenRouter](https://openrouter.ai/rankings) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · [models.dev](https://models.dev/api.json) (MIT) · [Methodology & attribution](README.md#sources)
