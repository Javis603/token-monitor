/* Shared by the landing first paint and the language switcher. */
var supportedLanguages = ["en", "zh-TW", "zh-CN", "ko", "ja", "pt-BR"];
var languageStorageKey = "token-monitor-site-language";

function normalizeLanguage(value) {
  if (!value) return "";
  var normalized = value.replace("_", "-");
  if (supportedLanguages.indexOf(normalized) !== -1) return normalized;
  var lower = normalized.toLowerCase();
  if (lower === "zh" || lower.indexOf("zh-hant") === 0 || lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo") return "zh-TW";
  if (lower.indexOf("zh-hans") === 0 || lower === "zh-cn" || lower === "zh-sg") return "zh-CN";
  if (lower.indexOf("ko") === 0) return "ko";
  if (lower.indexOf("ja") === 0) return "ja";
  if (lower.indexOf("pt") === 0) return "pt-BR";
  if (lower.indexOf("en") === 0) return "en";
  return "";
}
function readStoredLanguage() { try { return normalizeLanguage(window.localStorage.getItem(languageStorageKey)); } catch (e) { return ""; } }
function storeLanguage(language) { try { window.localStorage.setItem(languageStorageKey, language); } catch (e) {} }
function languageFromUrl() {
  var queryLanguage = "";
  try { queryLanguage = normalizeLanguage(new URLSearchParams(window.location.search).get("lang")); } catch (e) {}
  if (queryLanguage) return queryLanguage;
  return normalizeLanguage(window.location.hash.slice(1)); /* legacy #zh-TW links */
}
function preferredLanguage() { return languageFromUrl() || readStoredLanguage() || normalizeLanguage(window.navigator.language) || "en"; }
