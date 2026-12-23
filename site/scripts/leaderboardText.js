/* Wording only the web leaderboard needs. The rest comes from the App's own
   translations, which build.mjs adds to the bundle. */
export const TEXT = {
  en: {
    day: "Today’s leaderboard", week: "This week’s leaderboard", month: "{month} leaderboard", all: "All-time leaderboard",
    lede: "{people} developers used {tokens} tokens, an estimated {cost}.",
    description: "A public ranking of AI coding token usage and cost by Token Monitor users.",
    developers: "Developers", people: "Used by", users: "{count} people", mix: "Tool mix", share: "Share", save: "Save image", copy: "Copy link", copied: "Copied", close: "Close",
    search: "Find someone", noMatch: "No one by that name.", me: "This is me", notMe: "Not me", invite: "Want to be ranked? Join from Leaderboard in the App.", get: "Get the App",
    privacy: "Privacy", daily: "Last 30 days", note: "Ranks update every 5 minutes. Usage comes from each person’s own computer. Cost uses public list prices.", live: "Using it now", notFound: "This person is not on the leaderboard.", hitRate: "Cache hit rate"
  },
  "zh-TW": {
    day: "今日排行榜", week: "本週排行榜", month: "{month}排行榜", all: "總排行榜",
    lede: "{people} 位開發者，一共用了 {tokens} Token，預估成本 {cost}",
    description: "Token Monitor 用戶的 AI 編程 Token 用量和成本公開排名。",
    developers: "開發者", people: "使用人數", users: "{count} 人使用", mix: "工具比例", share: "分享", save: "儲存圖片", copy: "複製連結", copied: "已複製", close: "關閉",
    search: "找人", noMatch: "找不到這個名字。", me: "這是我", notMe: "不是我", invite: "想上榜？在 App 的「排行榜」加入。", get: "下載 App",
    privacy: "隱私權說明", daily: "最近 30 天", note: "名次每 5 分鐘更新。用量來自各人自己的電腦，成本按公開標價計算。", live: "正在使用", notFound: "這個人不在排行榜上。", hitRate: "快取命中率"
  },
  "zh-CN": {
    day: "今日排行榜", week: "本周排行榜", month: "{month}排行榜", all: "总排行榜",
    lede: "{people} 位开发者，一共用了 {tokens} Token，预估成本 {cost}",
    description: "Token Monitor 用户的 AI 编程 Token 用量和成本公开排名。",
    developers: "开发者", people: "使用人数", users: "{count} 人使用", mix: "工具比例", share: "分享", save: "保存图片", copy: "复制链接", copied: "已复制", close: "关闭",
    search: "找人", noMatch: "找不到这个名字。", me: "这是我", notMe: "不是我", invite: "想上榜？在 App 的“排行榜”加入。", get: "下载 App",
    privacy: "隐私说明", daily: "最近 30 天", note: "名次每 5 分钟更新。用量来自各人自己的电脑，成本按公开标价计算。", live: "正在使用", notFound: "这个人不在排行榜上。", hitRate: "缓存命中率"
  },
  ko: {
    day: "오늘의 순위", week: "이번 주 순위", month: "{month} 순위", all: "전체 순위",
    lede: "개발자 {people}명이 {tokens} 토큰을 사용했습니다. 예상 비용은 {cost}입니다.",
    description: "Token Monitor 사용자의 AI 코딩 토큰 사용량과 비용 공개 순위입니다.",
    developers: "개발자", people: "사용자 수", users: "{count}명 사용", mix: "도구 비율", share: "공유", save: "이미지 저장", copy: "링크 복사", copied: "복사됨", close: "닫기",
    search: "사람 찾기", noMatch: "해당 이름이 없습니다.", me: "나예요", notMe: "내가 아님", invite: "순위에 오르고 싶으신가요? 앱의 순위표에서 참여하세요.", get: "앱 받기",
    privacy: "개인정보", daily: "최근 30일", note: "순위는 5분마다 갱신됩니다. 사용량은 각자의 컴퓨터에서 오며 비용은 공개 정가로 계산합니다.", live: "사용 중", notFound: "순위표에 없는 사람입니다.", hitRate: "캐시 적중률"
  },
  ja: {
    day: "今日のランキング", week: "今週のランキング", month: "{month}のランキング", all: "全期間のランキング",
    lede: "{people} 人の開発者が {tokens} トークンを使用、推定コスト {cost}",
    description: "Token Monitor ユーザーの AI コーディングのトークン使用量とコストの公開ランキング。",
    developers: "開発者", people: "利用者数", users: "{count} 人が使用", mix: "ツールの割合", share: "共有", save: "画像を保存", copy: "リンクをコピー", copied: "コピーしました", close: "閉じる",
    search: "人を探す", noMatch: "該当する名前がありません。", me: "これは私", notMe: "私ではない", invite: "参加するには、App の「ランキング」から登録してください。", get: "App を入手",
    privacy: "プライバシー", daily: "過去 30 日", note: "順位は 5 分ごとに更新されます。使用量は各自のコンピューターから送られ、コストは公開価格で計算します。", live: "使用中", notFound: "この人はランキングにいません。", hitRate: "キャッシュヒット率"
  },
  "pt-BR": {
    day: "Ranking de hoje", week: "Ranking da semana", month: "Ranking de {month}", all: "Ranking geral",
    lede: "{people} desenvolvedores usaram {tokens} tokens, custo estimado de {cost}.",
    description: "Ranking público de uso e custo de tokens de IA em programação dos usuários do Token Monitor.",
    developers: "Desenvolvedores", people: "Usado por", users: "{count} pessoas", mix: "Ferramentas", share: "Compartilhar", save: "Salvar imagem", copy: "Copiar link", copied: "Copiado", close: "Fechar",
    search: "Buscar pessoa", noMatch: "Ninguém com esse nome.", me: "Sou eu", notMe: "Não sou eu", invite: "Quer entrar no ranking? Participe em Ranking no app.", get: "Baixar o app",
    privacy: "Privacidade", daily: "Últimos 30 dias", note: "As posições são atualizadas a cada 5 minutos. O uso vem do computador de cada pessoa e o custo segue os preços públicos.", live: "Usando agora", notFound: "Esta pessoa não está no ranking.", hitRate: "Taxa de acerto do cache"
  }
};
