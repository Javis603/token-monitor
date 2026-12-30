/* Navigation and footer strings shared by all pages. */
var translations = {
  en: {
    "nav.skip": "Skip to content",
    "nav.primary": "Primary",
    "nav.home": "Token Monitor home",
    "nav.language": "Language",
    "nav.github": "GitHub",
    "nav.star": "Star",
    "nav.githubStar": "Star Token Monitor on GitHub",
    "nav.download": "Download",
    "nav.docs": "Docs",
    "nav.leaderboard": "Leaderboard",
    "footer.docs": "Guides",
    "footer.api": "API docs",
    "footer.worker": "Worker docs",
    "footer.license": "License",
    "footer.privacy": "Privacy",
    "footer.releases": "Releases",
    "footer.report": "Report an issue",
  },
  "zh-TW": {
    "nav.skip": "跳到內容",
    "nav.primary": "主要導覽",
    "nav.home": "Token Monitor 首頁",
    "nav.language": "語言",
    "nav.github": "GitHub",
    "nav.star": "Star",
    "nav.githubStar": "在 GitHub 上為 Token Monitor 加星",
    "nav.download": "下載",
    "nav.docs": "文件",
    "nav.leaderboard": "排行榜",
    "footer.docs": "使用指南",
    "footer.api": "API 文件",
    "footer.worker": "Worker 文件",
    "footer.license": "授權",
    "footer.privacy": "隱私權",
    "footer.releases": "版本發佈",
    "footer.report": "回報問題",
  },
  "zh-CN": {
    "nav.skip": "跳到内容",
    "nav.primary": "主要导航",
    "nav.home": "Token Monitor 首页",
    "nav.language": "语言",
    "nav.github": "GitHub",
    "nav.star": "Star",
    "nav.githubStar": "在 GitHub 上为 Token Monitor 加星",
    "nav.download": "下载",
    "nav.docs": "文档",
    "nav.leaderboard": "排行榜",
    "footer.docs": "使用指南",
    "footer.api": "API 文档",
    "footer.worker": "Worker 文档",
    "footer.license": "许可证",
    "footer.privacy": "隐私",
    "footer.releases": "版本发布",
    "footer.report": "报告问题",
  },
  ko: {
    "nav.skip": "본문으로 건너뛰기",
    "nav.primary": "기본 탐색",
    "nav.home": "Token Monitor 홈",
    "nav.language": "언어",
    "nav.github": "GitHub",
    "nav.star": "Star",
    "nav.githubStar": "GitHub에서 Token Monitor에 별표",
    "nav.download": "다운로드",
    "nav.docs": "문서",
    "nav.leaderboard": "순위표",
    "footer.docs": "가이드",
    "footer.api": "API 문서",
    "footer.worker": "Worker 문서",
    "footer.license": "라이선스",
    "footer.privacy": "개인정보",
    "footer.releases": "릴리스",
    "footer.report": "문제 신고",
  },
  ja: {
    "nav.skip": "コンテンツへスキップ",
    "nav.primary": "メイン",
    "nav.home": "Token Monitor ホーム",
    "nav.language": "言語",
    "nav.github": "GitHub",
    "nav.star": "Star",
    "nav.githubStar": "GitHub で Token Monitor にスターを付ける",
    "nav.download": "ダウンロード",
    "nav.docs": "ドキュメント",
    "nav.leaderboard": "ランキング",
    "footer.docs": "ガイド",
    "footer.api": "API ドキュメント",
    "footer.worker": "Worker ドキュメント",
    "footer.license": "ライセンス",
    "footer.privacy": "プライバシー",
    "footer.releases": "リリース",
    "footer.report": "問題を報告",
  },
  "pt-BR": {
    "nav.skip": "Pular para o conteúdo",
    "nav.primary": "Principal",
    "nav.home": "Início do Token Monitor",
    "nav.language": "Idioma",
    "nav.github": "GitHub",
    "nav.star": "Favoritar",
    "nav.githubStar": "Favoritar o Token Monitor no GitHub",
    "nav.download": "Baixar",
    "nav.docs": "Docs",
    "nav.leaderboard": "Ranking",
    "footer.docs": "Guias",
    "footer.api": "Documentação da API",
    "footer.worker": "Documentação do Worker",
    "footer.license": "Licença",
    "footer.privacy": "Privacidade",
    "footer.releases": "Versões",
    "footer.report": "Relatar um problema",
  }
};

function reflectLanguageInUrl(language) {
  try {
    var url = new URL(window.location.href);
    // Public profile URLs stay shareable in the recipient's language.
    if (/\/u\/[^/]+$/.test(url.pathname)) url.searchParams.delete("lang");
    else url.searchParams.set("lang", language);
    if (normalizeLanguage(url.hash.slice(1))) url.hash = "";
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  } catch (e) {}
}

function translateElement(element, messages) {
  var key = element.getAttribute("data-i18n");
  if (key && messages[key]) element.textContent = messages[key];
  var attrConfig = element.getAttribute("data-i18n-attr");
  if (!attrConfig) return;
  var pairs = attrConfig.split(",");
  for (var i = 0; i < pairs.length; i++) {
    var parts = pairs[i].split(":");
    var attr = (parts[0] || "").trim(), attrKey = (parts[1] || "").trim();
    if (attr && attrKey && messages[attrKey]) element.setAttribute(attr, messages[attrKey]);
  }
}
function applyLanguage(language) {
  var active = supportedLanguages.indexOf(language) !== -1 ? language : "en";
  var messages = translations[active];
  document.documentElement.lang = active;
  var nodes = document.querySelectorAll("[data-i18n], [data-i18n-attr]");
  for (var i = 0; i < nodes.length; i++) translateElement(nodes[i], messages);
  var langBtns = document.querySelectorAll("[data-lang]");
  for (var j = 0; j < langBtns.length; j++) langBtns[j].setAttribute("aria-checked", String(langBtns[j].getAttribute("data-lang") === active));
  storeLanguage(active);
  reflectLanguageInUrl(active);
  if (typeof window.CustomEvent === "function") window.dispatchEvent(new CustomEvent("token-monitor-languagechange", { detail: { language: active } }));
}
function setupLanguageButtons() {
  var btns = document.querySelectorAll("[data-lang]");
  for (var i = 0; i < btns.length; i++) {
    (function (b) { b.addEventListener("click", function () { applyLanguage(b.getAttribute("data-lang")); }); })(btns[i]);
  }
  window.addEventListener("popstate", function () { applyLanguage(preferredLanguage()); });
}
