// The two small pages the service itself shows: confirm a device, manage an account.
const TEXT = {
  en: {
    confirmTitle: 'Join the leaderboard?', signedInAs: 'Signed in as {login}',
    sameCode: 'Continue only if Token Monitor on your computer shows this same code.',
    shares: 'Your GitHub name and picture, daily tokens, cost, tools and models will be public. Conversations, project names and file paths are never uploaded.',
    confirm: 'Codes match, join', done: 'You have joined', doneBody: 'Go back to Token Monitor. You can close this page.',
    manageTitle: 'Your leaderboard data', manageBody: 'Deleting removes your public page and all uploaded data now. Records on your computers are not affected.',
    signOut: 'Sign out all devices', signedOut: 'All devices are signed out', delete: 'Delete my data and leave', deleted: 'Your data is deleted',
    expired: 'This link has expired', expiredBody: 'Start again from Token Monitor.', failed: 'GitHub sign-in did not finish'
  },
  'zh-TW': {
    confirmTitle: '加入排行榜？', signedInAs: '已登入 {login}',
    sameCode: '電腦上的 Token Monitor 顯示同一組代碼，才可以繼續。',
    shares: '你的 GitHub 名稱和頭像、每日 Token、成本、工具和模型會公開。對話、專案名稱和檔案路徑不會上傳。',
    confirm: '代碼一樣，加入', done: '已加入', doneBody: '返回 Token Monitor，這個頁面可以關閉。',
    manageTitle: '你的排行榜資料', manageBody: '刪除會立即移除你的公開頁面和所有已上傳的資料。電腦裡的紀錄不受影響。',
    signOut: '登出所有裝置', signedOut: '所有裝置已登出', delete: '刪除資料並離開', deleted: '資料已刪除',
    expired: '這個連結已過期', expiredBody: '請在 Token Monitor 重新開始。', failed: 'GitHub 登入沒有完成'
  },
  'zh-CN': {
    confirmTitle: '加入排行榜？', signedInAs: '已登录 {login}',
    sameCode: '电脑上的 Token Monitor 显示同一组代码，才可以继续。',
    shares: '你的 GitHub 名称和头像、每日 Token、成本、工具和模型会公开。对话、项目名称和文件路径不会上传。',
    confirm: '代码一致，加入', done: '已加入', doneBody: '返回 Token Monitor，这个页面可以关闭。',
    manageTitle: '你的排行榜数据', manageBody: '删除会立即移除你的公开页面和所有已上传的数据。电脑里的记录不受影响。',
    signOut: '退出所有设备', signedOut: '所有设备已退出', delete: '删除数据并离开', deleted: '数据已删除',
    expired: '这个链接已过期', expiredBody: '请在 Token Monitor 重新开始。', failed: 'GitHub 登录没有完成'
  },
  ja: {
    confirmTitle: 'ランキングに参加しますか？', signedInAs: '{login} でログイン中',
    sameCode: 'パソコンの Token Monitor に同じコードが表示されている場合だけ続けてください。',
    shares: 'GitHub の名前と画像、日ごとのトークン数、コスト、ツール、モデルが公開されます。会話、プロジェクト名、ファイルパスは送信されません。',
    confirm: 'コードが一致、参加する', done: '参加しました', doneBody: 'Token Monitor に戻ってください。このページは閉じてかまいません。',
    manageTitle: 'ランキングのデータ', manageBody: '削除すると、公開ページと送信済みデータがすぐに消えます。パソコン内の記録には影響しません。',
    signOut: 'すべてのデバイスからログアウト', signedOut: 'すべてのデバイスからログアウトしました', delete: 'データを削除して退出', deleted: 'データを削除しました',
    expired: 'このリンクは期限切れです', expiredBody: 'Token Monitor からやり直してください。', failed: 'GitHub ログインが完了しませんでした'
  },
  ko: {
    confirmTitle: '순위표에 참여할까요?', signedInAs: '{login} 계정으로 로그인됨',
    sameCode: '컴퓨터의 Token Monitor에 같은 코드가 보일 때만 계속하세요.',
    shares: 'GitHub 이름과 사진, 일별 토큰, 비용, 도구, 모델이 공개됩니다. 대화, 프로젝트 이름, 파일 경로는 업로드되지 않습니다.',
    confirm: '코드가 같음, 참여', done: '참여했습니다', doneBody: 'Token Monitor로 돌아가세요. 이 페이지는 닫아도 됩니다.',
    manageTitle: '내 순위표 데이터', manageBody: '삭제하면 공개 페이지와 업로드된 모든 데이터가 즉시 사라집니다. 컴퓨터의 기록은 그대로입니다.',
    signOut: '모든 기기에서 로그아웃', signedOut: '모든 기기에서 로그아웃했습니다', delete: '데이터 삭제 후 나가기', deleted: '데이터를 삭제했습니다',
    expired: '만료된 링크입니다', expiredBody: 'Token Monitor에서 다시 시작하세요.', failed: 'GitHub 로그인이 완료되지 않았습니다'
  },
  'pt-BR': {
    confirmTitle: 'Entrar no ranking?', signedInAs: 'Conectado como {login}',
    sameCode: 'Continue apenas se o Token Monitor no seu computador mostrar este mesmo código.',
    shares: 'Seu nome e foto do GitHub, tokens diários, custo, ferramentas e modelos serão públicos. Conversas, nomes de projetos e caminhos de arquivos nunca são enviados.',
    confirm: 'Os códigos são iguais, entrar', done: 'Você entrou', doneBody: 'Volte ao Token Monitor. Você pode fechar esta página.',
    manageTitle: 'Seus dados do ranking', manageBody: 'Excluir remove agora sua página pública e todos os dados enviados. Os registros nos seus computadores não são afetados.',
    signOut: 'Desconectar todos os dispositivos', signedOut: 'Todos os dispositivos foram desconectados', delete: 'Excluir meus dados e sair', deleted: 'Seus dados foram excluídos',
    expired: 'Este link expirou', expiredBody: 'Comece de novo pelo Token Monitor.', failed: 'O login do GitHub não foi concluído'
  },
  es: {
    confirmTitle: '¿Unirte a la clasificación?', signedInAs: 'Sesión iniciada como {login}',
    sameCode: 'Continúa solo si Token Monitor muestra este mismo código en tu ordenador.',
    shares: 'Tu nombre y foto de GitHub, tokens diarios, coste, herramientas y modelos serán públicos. Las conversaciones, los nombres de proyectos y las rutas de archivos nunca se suben.',
    confirm: 'Los códigos coinciden, unirme', done: 'Te has unido', doneBody: 'Vuelve a Token Monitor. Puedes cerrar esta página.',
    manageTitle: 'Tus datos de la clasificación', manageBody: 'Al eliminar se borran ahora tu página pública y todos los datos subidos. Los registros de tus ordenadores no cambian.',
    signOut: 'Cerrar sesión en todos los dispositivos', signedOut: 'Sesión cerrada en todos los dispositivos', delete: 'Eliminar mis datos y salir', deleted: 'Tus datos se han eliminado',
    expired: 'Este enlace ha caducado', expiredBody: 'Empieza de nuevo desde Token Monitor.', failed: 'No se completó el inicio de sesión con GitHub'
  }
};

function pickLanguage(request) {
  for (const part of (request.headers.get('accept-language') || '').split(',')) {
    const tag = part.split(';')[0].trim().toLowerCase();
    if (/^zh-(?:tw|hk|mo|hant)/.test(tag)) return 'zh-TW';
    if (tag.startsWith('zh')) return 'zh-CN';
    if (tag.startsWith('pt')) return 'pt-BR';
    if (Object.hasOwn(TEXT, tag.slice(0, 2))) return tag.slice(0, 2);
  }
  return 'en';
}

const escape = (value) => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

// view(text) returns { title, body: [paragraphs], code, actions: [{ path, label, danger }] }.
export function page(request, view, { status = 200, headers = {} } = {}) {
  const language = pickLanguage(request);
  const { title, body = [], code, actions = [] } = view(TEXT[language]);
  const html = `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · Token Monitor</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,sans-serif;background:light-dark(#fff,#0a0c10);color:light-dark(#14171c,#e9ebee)}
main{width:min(26rem,calc(100vw - 3rem))}h1{font-size:1.5rem;line-height:1.3;margin:0 0 1rem;text-wrap:balance}p{margin:0 0 1rem}
.code{font:600 2.25rem/1 ui-monospace,monospace;letter-spacing:.08em;margin:1.5rem 0}form{margin:.75rem 0 0}
button{font:inherit;font-weight:600;width:100%;min-height:44px;border-radius:10px;border:1px solid light-dark(#14171c,#e9ebee);background:light-dark(#14171c,#e9ebee);color:light-dark(#fff,#0a0c10);cursor:pointer}
button.danger{background:none;border-color:light-dark(#b3261e,#ff8a80);color:light-dark(#b3261e,#ff8a80)}</style>
<main><h1>${escape(title)}</h1>${code ? `<p class="code">${escape(code)}</p>` : ''}${body.map(text => `<p>${escape(text)}</p>`).join('')}
${actions.map(({ path, label, danger }) => `<form method="post" action="${escape(path)}"><button${danger ? ' class="danger"' : ''}>${escape(label)}</button></form>`).join('')}</main></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...headers
    }
  });
}
