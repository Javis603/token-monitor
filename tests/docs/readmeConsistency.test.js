'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { LIMIT_PROVIDER_IDS } = require('../../src/shared/limits/providers');

const rootDir = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(rootDir, file), 'utf8');

const localizedReadmes = ['README.md', 'README.zh-TW.md', 'README.zh-CN.md', 'README.ja.md', 'README.ko.md', 'README.pt-BR.md'];

const nativeMacWidgetCopy = {
  'README.md': '- **Native macOS Widgets** — View token usage and cost, trends, AI tool quota remaining and reset times, activity heatmaps, and breakdowns by tool or model in Small, Medium, and Large layouts on macOS 14+',
  'README.zh-TW.md': '- **原生 macOS 小工具**：在 macOS 14+ 上透過小型、中型與大型版面查看 Token 用量與成本、趨勢、各 AI 工具的剩餘額度與重設時間、活動熱圖，以及依工具或模型分類的明細',
  'README.zh-CN.md': '- **原生 macOS 小部件**：在 macOS 14+ 上通过小号、中号和大号布局查看 Token 用量与成本、趋势、各 AI 工具的剩余额度与重置时间、活动热力图，以及按工具或模型分类的明细',
  'README.ja.md': '- **ネイティブ macOS ウィジェット** — macOS 14 以降で、小・中・大サイズのレイアウトにトークン使用量とコスト、推移、AI ツールごとのクォータ残量とリセット時刻、アクティビティヒートマップ、ツール・モデル別の内訳を表示します',
  'README.ko.md': '- **네이티브 macOS 위젯** — macOS 14 이상에서 소형·중형·대형 레이아웃으로 토큰 사용량과 비용, 추세, AI 도구별 잔여 할당량과 재설정 시간, 활동 히트맵, 도구·모델별 분석을 확인할 수 있습니다',
  'README.pt-BR.md': '- **Widgets nativos do macOS** — veja uso de tokens e custo, tendências, cota restante das ferramentas de IA e horários de reset, mapas de calor de atividade e detalhamentos por ferramenta ou modelo nos layouts Pequeno, Médio e Grande no macOS 14+'
};

// The supported-tools table is what a reader can actually verify, so the prose counts are
// checked against it — not against LIMIT_PROVIDER_IDS, where zai/zaiteam are two ids but
// share one table row.
const supportedToolCounts = (text, file) => {
  const rows = text.split('\n').filter((line) => line.startsWith('| <img'));
  assert.ok(rows.length > 0, `${file}: no supported-tools rows found`);

  const counts = { tools: rows.length, usage: 0, limits: 0 };
  for (const row of rows) {
    const cells = row.split('|').map((cell) => cell.trim());
    assert.equal(cells.length, 8, `${file}: unexpected column count in row: ${row}`);
    if (cells[4] === '✅') counts.usage += 1;
    if (cells[5] === '✅') counts.limits += 1;
  }
  return counts;
};

const supportedToolNames = (text) => text
  .split('\n')
  .filter((line) => line.startsWith('| <img'))
  .map((row) => row.split('|')[2].trim());

const supportedToolIds = (text, file) => text
  .split('\n')
  .filter((line) => line.startsWith('| <img'))
  .map((row) => {
    const id = row.match(/tools-icon\/([^".]+)\.[a-z]+"/i)?.[1];
    assert.ok(id, `${file}: no tool icon id found in row: ${row}`);
    return id;
  });

const supportedToolOrder = [
  'Claude',
  'Codex',
  'OpenCode',
  'Hermes Agent',
  'OpenClaw',
  'Cursor IDE / Cursor CLI / Grok Bot',
  'Antigravity',
  'Gemini CLI',
  'Cline',
  'Amp',
  'Factory Droid',
  'Kimi CLI / Kimi Code / Kimi Work',
  'Qwen CLI',
  'Grok Build',
  'GitHub Copilot',
  'Pi',
  'Oh My Pi',
  'OmO Native',
  'Goose',
  'Zed',
  'Kilo',
  'Command Code',
  'MiMo Code / MiMo Desktop',
  'Muse / Muse Code',
  'ZCode / GLM',
  'Kiro',
  'CodeBuddy',
  'WorkBuddy',
  'Proma',
  'CatPaw',
  'Qoder',
  'Reasonix',
  'DeepSeek / DeepSeek Harness',
  'Cherry Studio',
  'LM Studio',
  'Unsloth Studio',
  'Devin CLI / Devin Desktop',
  'fx',
  'MiniMax / MiniMax Code',
  'Mistral Vibe',
  'Prime Agent',
  'Jcode',
  'Junie',
  'OpenCodeReview',
  'Raven',
  'Augment Code',
  'DeepTutor (reported)',
  'DeepTutor (estimated)',
  'Gemini',
  'TypeSafe',
  'OpenRouter',
  'Volcengine',
  'Ollama',
  'Trae CN',
  'Alibaba Cloud',
  'StepFun',
  'Notion AI',
  'Manus',
  'Hark',
  'OpenDesign',
  'Third-party APIs'
];

const supportedToolIdOrder = [
  'claude',
  'codex',
  'opencode',
  'hermes-agent',
  'openclaw',
  'cursor',
  'antigravity',
  'gemini-cli',
  'cline',
  'amp',
  'droid',
  'kimi',
  'qwen',
  'xai',
  'copilot',
  'pi',
  'omp',
  'senpi',
  'goose',
  'zed',
  'kilo',
  'commandcode',
  'mimo',
  'muse',
  'zcode',
  'kiro',
  'codebuddy',
  'workbuddy',
  'proma',
  'catpaw',
  'qoder',
  'reasonix',
  'deepseek',
  'cherrystudio',
  'lmstudio',
  'unsloth',
  'devin',
  'fx',
  'minimax',
  'mistral',
  'prime-agent',
  'jcode',
  'junie',
  'opencodereview',
  'raven',
  'augment',
  'deeptutor',
  'deeptutor-estimated',
  'gemini',
  'typesafe',
  'openrouter',
  'volcengine',
  'ollama',
  'trae',
  'alibaba',
  'stepfun',
  'notion',
  'manus',
  'hark',
  'opendesign',
  'thirdparty'
];

// Exact counts, not "at least": a floor check would still pass after new tools land, which is
// the staleness this guards. Reword a claim and the missing match fails loudly on purpose.
const countClaims = {
  'README.md': {
    tools: /across (\d+)\+ AI coding tools/,
    usage: /and (\d+)\+ AI tools/,
    limits: /and (\d+)\+ providers/
  },
  'README.zh-TW.md': {
    tools: /等 (\d+)\+ 種 AI 編程工具/,
    usage: /等 (\d+)\+ 種 AI 工具/,
    limits: /等 (\d+)\+ 家供應商/
  },
  'README.zh-CN.md': {
    tools: /等 (\d+)\+ 种 AI 编程工具/,
    usage: /等 (\d+)\+ 种 AI 工具/,
    limits: /等 (\d+)\+ 家提供方/
  },
  'README.ja.md': {
    tools: /など (\d+)\+ 種類の AI コーディングツール/,
    usage: /など (\d+)\+ 種類の AI ツール/,
    limits: /など (\d+)\+ プロバイダー/
  },
  'README.ko.md': {
    tools: /(\d+)개 이상의 AI 코딩 도구/,
    usage: /(\d+)개 이상의 AI 도구/,
    limits: /(\d+)개 이상 공급자/
  },
  'README.pt-BR.md': {
    tools: /em (\d+)\+ ferramentas de programação com IA/,
    usage: /e (\d+)\+ ferramentas de IA/,
    limits: /e (\d+)\+ provedores/
  }
};

test('configuration reference env keys all exist in .env.example', () => {
  const envKeys = (text) => {
    const block = text.match(/```env\n([\s\S]*?)```/)?.[1] || '';
    return [...block.matchAll(/^(TOKEN_MONITOR_[A-Z0-9_]+)=/gm)].map((match) => match[1]);
  };
  const docKeys = envKeys(read('docs/configuration.md'));
  assert.ok(docKeys.length > 0, 'docs/configuration.md should list env keys');

  const exampleKeys = new Set(
    [...read('.env.example').matchAll(/^(TOKEN_MONITOR_[A-Z0-9_]+)=/gm)].map((match) => match[1])
  );
  for (const key of docKeys) assert.ok(exampleKeys.has(key), `${key} missing from .env.example`);
});

test('localized READMEs list the same supported tools', () => {
  const baselineText = read('README.md');
  const baseline = supportedToolCounts(baselineText, 'README.md');
  assert.deepEqual(supportedToolNames(baselineText), supportedToolOrder);
  for (const file of localizedReadmes) {
    const text = read(file);
    assert.deepEqual(supportedToolCounts(text, file), baseline, file);
    assert.deepEqual(supportedToolIds(text, file), supportedToolIdOrder, file);
  }
});

// The logo wall under "Supported Tools" is a second copy of the table's tool list, kept
// short so the showcase stays near the top. Adding a table row without its icon (or the
// reverse) would leave the wall silently out of date.
const logoWallIds = (text, file) => {
  const wall = text.match(/^<p align="center">\n((?:\s+<img src="\.github\/assets\/tools-icon\/[^\n]+\n)+)<\/p>/m)?.[1];
  assert.ok(wall, `${file}: no supported-tools logo wall found`);
  return [...wall.matchAll(/tools-icon\/([^".]+)\.[a-z]+"/gi)].map((match) => match[1]);
};

test('localized README logo walls match the supported-tools table', () => {
  for (const file of localizedReadmes) {
    const text = read(file);
    assert.deepEqual(logoWallIds(text, file), supportedToolIds(text, file), file);
  }
});

test('localized READMEs describe native macOS Widget data and layouts', () => {
  for (const [file, copy] of Object.entries(nativeMacWidgetCopy)) {
    const text = read(file);
    assert.ok(text.includes(copy), file);
    assert.doesNotMatch(text, /source-only preview|源码预览|原始碼預覽|소스 코드 미리보기|ソースコード上のプレビュー/, file);
  }
});

test('localized READMEs disclose the LM Studio server-log tracking boundary', () => {
  for (const file of localizedReadmes) {
    const text = read(file);
    const rowEnd = text.indexOf('\n', text.indexOf('| <img src=".github/assets/tools-icon/lmstudio.png'));
    const detailsStart = text.indexOf('<details>', rowEnd);
    const detailsEnd = text.indexOf('</details>', detailsStart);
    const beforeDetails = text.slice(rowEnd, detailsStart);
    const notes = text.slice(detailsStart, detailsEnd);

    assert.doesNotMatch(beforeDetails, /\/api\/v1\/chat/, file);
    assert.match(notes, /\/v1\/chat\/completions/, file);
    assert.match(notes, /\/v1\/responses/, file);
    assert.match(notes, /\/api\/v1\/chat/, file);
  }
});

// The provider list is ordered to match the README table, so a reader comparing
// the two sees the same sequence. Nothing enforced that before: the order test
// pins LIMIT_PROVIDERS against its own hard-coded copy and the table test pins
// the README against its own, so both could pass while the two disagreed — which
// is exactly how Command Code landed in the wrong slot.
//
// The table's icon id is not always the provider id (a tool row is named after
// its artwork), and GLM/GLM Team share one row, so the two are bridged here.
const README_ICON_TO_LIMIT_PROVIDERS = {
  droid: ['factory'],
  'hermes-agent': ['hermes'],
  xai: ['grok'],
  zcode: ['zai', 'zaiteam']
};

test('localized READMEs disclose the Unsloth database and inference scope', () => {
  for (const file of localizedReadmes) {
    const text = read(file);
    assert.match(text, /Unsloth Studio \| `~\/\.unsloth\/studio\/studio\.db` \| ✅ \| — \| — \|/, file);
    assert.ok(text.includes('`$UNSLOTH_STUDIO_HOME`'), file);
    assert.ok(text.includes('(docs/providers/unsloth.md)'), file);
  }
});

// Devin's ✅ means a local source exists, not that a default install produces
// numbers: Desktop only counts agents that write `usage_update` locally, and the
// stock `devin-cloud` agent meters server-side. Without this note a reader sees
// the ✅ and a discovered acp-events directory reporting zero tokens.
test('localized READMEs disclose the Devin Desktop agent boundary', () => {
  for (const file of localizedReadmes) {
    const text = read(file);
    assert.ok(text.includes('`devin-cloud`'), file);
    assert.ok(text.includes('(docs/providers/devin.md)'), file);
  }
});

test('limit provider order follows the supported-tools table', () => {
  const text = read('README.md');
  const fromReadme = text
    .split('\n')
    .filter((line) => line.startsWith('| <img'))
    .filter((row) => row.split('|').map((cell) => cell.trim())[5] === '✅')
    .flatMap((row) => {
      const icon = row.match(/tools-icon\/([^".]+)\.[a-z]+"/i)[1];
      return README_ICON_TO_LIMIT_PROVIDERS[icon] || [icon];
    });

  assert.deepEqual(fromReadme, [...LIMIT_PROVIDER_IDS]);
});

test('README tool and provider counts match the supported-tools table', () => {
  for (const file of localizedReadmes) {
    const text = read(file);
    const counts = supportedToolCounts(text, file);
    for (const [claim, pattern] of Object.entries(countClaims[file])) {
      const match = text.match(pattern);
      assert.ok(match, `${file}: no ${claim} count claim matched ${pattern}`);
      assert.equal(Number(match[1]), counts[claim], `${file}: ${claim} count claim should be ${counts[claim]}`);
    }
  }
});

test('localized READMEs link to the configuration reference', () => {
  for (const file of localizedReadmes) assert.match(read(file), /docs\/configuration\.md/, file);
});

test('localized README settings lists keep provider credentials inside AI Tool Limits', () => {
  const mergedSectionCopy = {
    'README.md': 'AI Tool Limits (provider selection, limits, and credentials)',
    'README.zh-TW.md': 'AI 工具額度（供應商選擇、額度與憑證）',
    'README.zh-CN.md': 'AI 工具额度（提供方选择、额度与凭据）',
    'README.ja.md': 'AI ツール制限（プロバイダー選択、制限、認証情報）',
    'README.ko.md': 'AI 도구 한도(공급자 선택, 한도, 자격 증명)',
    'README.pt-BR.md': 'Limites de Ferramentas de IA (seleção de provedores, limites e credenciais)'
  };

  for (const [file, copy] of Object.entries(mergedSectionCopy)) {
    assert.match(read(file), new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), file);
  }
});

test('configuration reference keeps provider accounts inside AI Tool Limits', () => {
  const configuration = read('docs/configuration.md');
  assert.match(
    configuration,
    /\| \*\*AI Tool Limits\*\* \|[^|]*(?:credentials|sign-in options|multiple accounts)[^|]*\|/
  );
  assert.doesNotMatch(configuration, /\| \*\*Accounts\*\* \|/);
});

test('localized README WSL claims disclose the SQLite agent boundary', () => {
  const files = ['README.md', 'README.zh-TW.md', 'README.zh-CN.md', 'README.ja.md', 'README.ko.md', 'README.pt-BR.md'];

  for (const file of files) {
    const line = read(file).split('\n').find((value) => value.includes('**WSL')) || '';
    assert.match(line, /SQLite/, file);
    assert.match(line, /docs\/wsl-sqlite-setup(?:\.zh-(?:CN|TW))?\.md/, file);
  }
});

test('translated guides link every locale from their language switcher', () => {
  const locales = ['', '.zh-CN', '.zh-TW'];
  for (const guide of ['headless-agent', 'wsl-sqlite-setup']) {
    for (const current of locales) {
      const file = `docs/${guide}${current}.md`;
      const switcher = read(file).split('\n').slice(0, 3).join('\n');
      for (const other of locales) {
        if (other === current) continue;
        assert.ok(switcher.includes(`href="./${guide}${other}.md"`), `${file} → ${guide}${other}.md`);
      }
    }
  }
});

test('WSL SQLite guides state and verify the Node.js prerequisite', () => {
  for (const file of ['docs/wsl-sqlite-setup.md', 'docs/wsl-sqlite-setup.zh-CN.md', 'docs/wsl-sqlite-setup.zh-TW.md']) {
    const guide = read(file);
    assert.match(guide, /Node\.js 22\.22\.0/, file);
    assert.match(guide, /node --version\nnpm --version\n/, file);
  }
});

// A localized README translates its headings, so its internal links have to point at
// the localized anchor. Copying the English one from the source README leaves a link
// that reads fine in the diff and scrolls nowhere — `#session-data-retention` against a
// translated "Retenção de dados de sessão" — and nothing else here checks it.
const githubSlug = (heading) => heading
  .trim()
  .toLowerCase()
  .replace(/[^\p{L}\p{N}\s_-]/gu, '')
  .replace(/\s+/g, '-');

test('localized README internal links resolve to their own heading anchors', () => {
  for (const file of localizedReadmes) {
    const text = read(file);
    const anchors = new Set([...text.matchAll(/^#{2,3} (.+)$/gm)].map((match) => githubSlug(match[1])));
    const targets = [...text.matchAll(/\]\(#([^)]+)\)|href="#([^"]+)"/g)].map((match) => match[1] || match[2]);
    assert.ok(targets.length > 0, `${file}: no internal anchor links found`);
    for (const target of targets) {
      assert.ok(anchors.has(target), `${file}: #${target} does not match any heading in this README`);
    }
  }
});
