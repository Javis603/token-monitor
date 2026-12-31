'use strict';

(function exposeCustomTools(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorCustomTools = api;
})(typeof window !== 'undefined' ? window : null, function createCustomToolsApi() {
  const SOURCES = ['clidex', 'file', 'directory', 'sqlite', 'api'];
  const FIELD_NAMES = ['records', 'time', 'model', 'input', 'output', 'read', 'write', 'total', 'cost', 'key'];
  const ID_RE = /^custom-[a-f0-9]{32}$/;
  const ICON_RE = /^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/;
  const TABLE_RE = /^[a-zA-Z_]\w{0,63}$/;
  const FIELD_RE = /^[\w-]+(?:\.[\w-]+)*$/;
  const TEMPLATE_VERSION = 1;
  const CLIDEX_DEFAULT_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAALNklEQVR42t2bf4xcV3XHP+fe92be7Mzs7Mx6NzjYVA0krZfSyEnzw9BGgoik5UcSRClKSQuqFKr+RG3S/sOPVg0FKrWBAgE1tkICFCqV0BJopATiJFWrtJWjQIgdm8QxkvMD/9rZ+f3jvXdP/3gz69n12p6dXWd3faWRVrPvvbnne773nHO/71xhZUNYH0NHvdGOeI9d6Q+v8jC9Ocm59KAF3KDRW7ZsydRqJoCKrgEbFBBjjCuXy5WzzXUlAMigt4vF6R2g1yuyA9FtguTWmP0xyF5UnlKjj86dOPoQ0BlghlsJAPMPKBanbxYjf4KyAxFAUV0fq0BEeqYoqrpf4Rtzs0f/Duj22BCPAoAF4snJyQtjtbuMyG8AqKr2HigDn7UefbqLiFgQULdXVX+/XD7234AHRMsBwALx+OTkFVa974iwWVXjFQTOVxsMJyKeKhGqf1guH915OibY09G+VCpdafAeEpEpVY16KBrW/5DePGPAipEbgiD7crvd2NOzV8/EAAMwNTU1HcXyIxGZ7nnesjGH9thgI9XrqrNHv7+YCUt51EWR3NczPtrAxvcdLKqqFv1aoVAo9paILAWABVyxuOn9YuS6Adpv9GESFtgLjEnf0WOFWWoJGECLxak9YsxlG5z6pyuVOx3jLmoeP/5KP2+ahd6fvlqMuVRV3XlkfN/RsYgJ0rH8zmACMAuZoO8AsWernjYuCArwjsECzwzkTkT0it5Fso5j2sixQFVBZKZUKuX6wdD0nugmJyfzDjOTFHrrK9+LGEQMTiOchoAgYkdBT0WkGOH/Yh+UeUPDMPQFxtedz8USRk26YY3ALzCWmsS5Lp2wMgoImmQ2LfS/8AY2FHqmTcPpJ0hvU3QO8pdYWt05Npe285ZttzFVmMGIpdp8kT3P7+LZw98mSE2QxOxlbZ6iUwBYrj5gTGJ4GILngbHg4tWlfSeq89rJX+G9O75KNpimG9VRYHNpmhuv+ifSfo4fHfo6aX98uSDImSrBoYxvNZVuRyltSh5RryjWrl6wi12XbDDFjVfdTTpVoNk5jtMI1YhOWKMTVrl++9/zc9PX0A3riJiRq6SRjH/DNp9P7yzxpfsn+cdvTvLWdwbMzTrEDEaWUalvCKMmr3/N2ymMvY5uWMMYfz4LGLE4jRExvPF1v5n8PWJ28Ja73sMQSlOGv7mryOatllrF8fMXe3z8sxNsusBy/70NrAfBmBBHozNA1VEY29KzWZa4wuBcRD6zGWt8dERhxizX+82649p3Zdi81TJ7LFl3rabSbCh//NFxPr2ryIVbPeZmHdYuOfehQWh3KyRpWZcM6CJCJ6ziNB65PjCjVNVjWSGpKU4CIwKVOcdV16T57D+XuO6mDLWKEoXLjw2OGM8LOHTkUcKoiZU0J/WYZBJOHZ7N8PwrDy/63zkEwDlIZ4T/+kGHTkvJLKK5tVCtKJms8PE7J/jYnRMUioZaL0AOzQZVfJvhePUAjzz9MXxvDM8GqDpUHYIhn3kNe56/m2cP/xtpvzAyCPNaehAEGTHeR4DMmVKinxJ+9lLMsZ/F/PIVKQolS6elIImBxiRAddowsz3Fr10fcPhQzHP7QnxfsN6wdYPi2TSHjz1Brf0Km4uXEaQm8EyK0LV58vld7H76E1ibXk4AVEkKnq92Wo1DgJmXUwuFQtHY9EGg2BcYzxQL6jVlerPh1tvHefsNAa2WEnZZQPc4ShhjLTzwjSb3fr5OverIjgtxPJygLGLphFWy6SmmCjNY4zFbf4Fy/QVSXm5eDR6WxCJiYri2cuLI7h5pl8eAHkMJMkKjrjz2H20O/zRi+9VpJiYN7WbChD4b4giiELZfnWbHWwMO7o849JOIdJAAc3Y2KJ7NEMUtZusHKddfIIyapLzsKJL8KQwYCYA+CNYKQUbY+8OQ/3u8y4VbLRfP+ISR4qJkq9UHo9VQSlOGa98dkEoLzzwZ0mwo6UCGAkHE4tk0ng0wYkZNe6sHwCAQY1lh9rjjkQfalE84Lr0yTS4vdFoniyJjkhoC4MprAt78tjSVsuPg/ohUSoaOCyt8EXMKAKuy7Y0jCAIhkxX+9SsN/uJDs+x/OqQ0ZTADNDcmmX91zrH1Io+//kKR7VenadZ1lWbyatQBZ0iRzkFxk+Hg/pDbPjjLFz9ZnTdu3sOSRJ5mQ1FVbvjtDE7XVjFdXfVRIR0ItYpj3w+7tJtLe1cE4hgyWVkz77OqsnfPs/WqkssLt91R4MZbxgi7EHZ1QRHk4mQ5ZHOGxx9sJylxIwPQL37mTjjedHmKj/zVODPbU8nuUE5WgKrJdbm80O0o932hxsP/3iKbE5zboABYL0lxnif83p/lufnWLJ6fZAXPW+R1C4Wi4YndbXb+Q42Dz0aM5dZWf/VW4nWAuVnHRZd4/PkdBS7bkaY65whDXWB8HEE2L0QhfPGTVe6/r4ERyBdkTek/MgDGQLulOAfv+1CWD/5pjty4oXw82QL3wXEuof/EpOHHe7rc9akqzzzZJV8w89cMVw0ujDX94nc1JDhvJOObyuu3+Xz4L/Nc/uY0rYajWVPsIq9nsoII3PO5Gt+8u0HYVQpFM68lNmrJwvc8Gf7VhoM4VowVcnlhpU0qIylCxQFFqHyi5/XeJkhdMp+JScMLB0K+9KkaTzzaJl8w+Nkk2HU7Si5veM8tOfy08JNnQuL4LKWngIuV3Ljh4hmfF38a8YPvtvCsLCi2zikAfUXoPbfk5hUhP3Xq7s/z4VtfaXDv5+tUK46JSUMcJ5OMY8jlEwAv/9UU3Q7E0XCzV03mYD3B9+GSX/K562+rpK28ijFgCUUIhdjBeFE4+rLjy5+p8v3vtMiPG/LjJ0UTY5My+KYP5Lj8LSmOvOSw3vJlM3WJ/nDTB8Z47ME2P36yy1h2tFS6MkUo2zNOYKJk2P29Nn/0W8fZ/b02xU3JPmBxlFeFbK4X/WU0zVBMEgBFkm25ulcpBvR1gOf2hdz5iQq33p6nuMnQbin/srPOlz9Tw/cTJiylCDsHmTHh0QfbvPP9Y2y6wCZV4jJLYecgmxX+9/EOe5/qEozJyDFgJEVIDDSqygVbLG/Y5nHkpZjn9kXk8knUPxMVjYFGXfmFN/nc8gc5UmmZp/SwTvA84chLMfd8rkZ1ziXP0NEUoZEA6K/nsAOdtuL5CTOGXYP9OiKKRqgDetkoipLf9Lxl3X8KACNXgi4Gzwe/h/5yApBzyeRX3O7gVv5i1ltJ+7tq0qk7qn6wdkOXfDmqQMj5P5yIiRZ0hgGmUqlUUHcgaTw+L3uEtNcmU4va9X19MMwiIJ4C0XV0EGJ1eZ90cxys1+vlxW1yyZ7C2od760POR+onvUU8RtI5bhd3iclc4D+i6g4Nc9BgAw6jqrGquWewM26QAYYXX2yp010iRs4zAGIRMag+Ui4f2TvoYFmiKvSKxelnxMjF50m7rPbpH0n0xtqJEweWapQclBW6IvzuQDW40QNiZIyxDr29Z/yCTli7BFq21WocDoLsy2LkhoGLZQN6PhIxvtN4Z2X22EeXOjViT9dM2G439vRAuLF3KilaR2eEzrrmk047Y9F4Z3n22IcHUj3DHJx0J0EY+x/gbSKm0EuR0cDyWE8nR/uNnkaSnrlQVG+fTTxvTvdm1Z7l8JFtt5vPWZP7ujUaIDIjYjIimIH4sB4+RkRExBjQWOEhUXlfuXz0gTMZP+y6nl83pdKW16p2bkbMr4O7FGSTyNqTQFUrCAdU5T9x+rW5uaNPL577So/ODp7EAqBYLBaMSV8Cmo+G0A/O1dFZieMoivx99forx5dI6e5cNOyv1+NzI81NVuF8Huvo5Oiyx/8DKg0lcaqG7f0AAAAASUVORK5CYII=';

  const PRESETS = {
    clidex: {
      name: 'Clidex',
      icon: CLIDEX_DEFAULT_ICON,
      source: 'clidex',
      location: '',
      table: '',
      fields: {}
    },
    jsonl: {
      name: '',
      source: 'file',
      location: '',
      table: '',
      fields: {
        time: 'timestamp',
        model: 'model',
        input: 'usage.input_tokens',
        output: 'usage.output_tokens',
        read: 'usage.cache_read_input_tokens',
        write: 'usage.cache_creation_input_tokens',
        cost: 'cost_usd'
      }
    },
    api: {
      name: '',
      source: 'api',
      location: '',
      table: '',
      fields: {
        records: 'records',
        time: 'occurred_at',
        model: 'model',
        total: 'tokens',
        cost: 'cost'
      }
    },
    sqlite: {
      name: '',
      source: 'sqlite',
      location: '',
      table: 'usage_logs',
      fields: {
        time: 'created_at',
        model: 'model',
        input: 'input_tokens',
        output: 'output_tokens',
        cost: 'cost_usd'
      }
    }
  };

  const COPY = {
    zh: {
      sectionTitle: '自定义工具',
      addButton: '＋ 添加自定义工具',
      importButton: '导入模板',
      copyAiPrompt: '复制 AI 提示词',
      importPanelHint: '粘贴 AI 生成或他人分享的 JSON 模板（支持直接粘贴带 ```json 的代码块），或选择 .json 文件：',
      importPlaceholder: '在此粘贴模板 JSON…',
      importApply: '识别并填入',
      importPickFile: '选择 .json 文件',
      importClose: '收起',
      aiPromptCopied: '已复制 AI 配置提示词！把目标工具的日志样例或接口结构一起发给 AI，再把返回的 JSON 粘贴到这里即可。',
      emptyHint: '可添加未内置的 AI 工具，支持本地文件、目录、SQLite、JSON 接口或 Clidex。',
      edit: '编辑',
      export: '导出模板',
      remove: '删除',
      save: '保存',
      cancel: '取消',
      test: '测试采集',
      testing: '正在测试…',
      browse: '浏览…',
      uploadIcon: '上传图标',
      clearIcon: '清除图标',
      presetLabel: '快速预设',
      presetClidex: 'Clidex（账号用量）',
      presetJsonl: 'JSONL 日志',
      presetApi: 'JSON 接口',
      presetSqlite: 'SQLite 表',
      nameLabel: '工具名称',
      namePlaceholder: '例如：Clidex',
      iconLabel: '图标（可选；支持 PNG/JPG/WebP/SVG，自动缩放为 48×48 PNG，转换后 ≤ 35 KB）',
      sourceLabel: '数据来源',
      sourceClidex: 'Clidex（本机已登录账号）',
      sourceFile: '本地文件（JSON / JSONL）',
      sourceDirectory: '日志目录（扫描 JSON / JSONL / LOG）',
      sourceSqlite: 'SQLite 数据库',
      sourceApi: 'JSON 接口（HTTPS / localhost）',
      locationFileLabel: '文件路径（绝对路径）',
      locationDirLabel: '目录路径（绝对路径）',
      locationSqliteLabel: '数据库文件路径（绝对路径）',
      locationApiLabel: '接口 URL',
      locationApiPlaceholder: 'https://example.com/usage.json 或 http://127.0.0.1:8080/usage',
      locationPathPlaceholder: '输入绝对路径或点击右侧浏览',
      tableLabel: '表名',
      tablePlaceholder: '例如：usage_logs',
      clidexScopeNote: '统计范围：按本机已登录的 Clidex 账号汇总全部用量（不仅限于当前电脑）。仅读取用量统计字段，不读取对话内容，也不会将凭证写入项目或导出模板。',
      fieldsSummary: '字段映射（支持点号路径，如 usage.input_tokens）',
      fieldRecords: '记录数组路径（可选）',
      fieldTime: '时间字段（必填）',
      fieldModel: '模型字段',
      fieldTotal: '总 Token 字段',
      fieldInput: '输入 Token 字段',
      fieldOutput: '输出 Token 字段',
      fieldRead: '缓存读取字段',
      fieldWrite: '缓存写入字段',
      fieldCost: '费用字段（USD）',
      fieldKey: '去重键（可选）',
      badgeClidex: 'Clidex · 账号用量',
      badgeFile: '文件',
      badgeDirectory: '目录',
      badgeSqlite: 'SQLite',
      badgeApi: 'JSON 接口',
      previewOk: (r) => `测试通过：${r.count.toLocaleString()} 条记录 · ${r.tokens.toLocaleString()} tokens · $${Number(r.cost || 0).toFixed(4)} · ${r.models} 个模型`,
      previewFail: '测试失败：无法读取数据源或没有匹配到有效记录，请检查路径、登录状态或字段映射。',
      exportedCopied: '模板已复制到剪贴板（不含凭证与本机隐私）。',
      exportedDownloaded: '模板已导出为 JSON 文件（不含凭证）。',
      importInvalid: '模板格式无效，请选择正确的自定义工具 JSON 模板。',
      importLoaded: '已载入模板，请确认路径或接口后测试并保存。',
      errName: '请填写 1–48 字的工具名称。',
      errLocation: '请填写有效的绝对路径。',
      errApiUrl: '接口必须为 https:// 或本机 http://localhost / 127.0.0.1，且不含查询参数或认证信息。',
      errTable: 'SQLite 表名只能包含字母、数字和下划线，且不能以数字开头。',
      errTime: '请填写时间字段名称。',
      errTokens: '至少填写总 Token、输入 Token 或输出 Token 字段之一。',
      errField: (name) => `字段路径「${name}」格式无效，仅允许字母、数字、下划线、短横线及点号。`,
      errDuplicate: '已存在相同的数据源配置，请勿重复添加。',
      errLimit: '最多支持 24 个自定义工具。',
      errSave: '保存失败，请检查配置是否有效。',
      errIcon: '图标转换失败或转换后超过 35 KB（48×48 PNG），请换一张图片重试。',
      toggleAria: (name) => `启用或停用 ${name}`
    },
    en: {
      sectionTitle: 'Custom tools',
      addButton: '+ Add custom tool',
      importButton: 'Import template',
      copyAiPrompt: 'Copy AI prompt',
      importPanelHint: 'Paste a JSON template from AI or the community (```json code fences supported), or choose a .json file:',
      importPlaceholder: 'Paste template JSON here…',
      importApply: 'Parse & fill form',
      importPickFile: 'Choose .json file',
      importClose: 'Close',
      aiPromptCopied: 'Copied AI prompt! Send it with a sample log/API response to any AI, then paste the returned JSON here.',
      emptyHint: 'Track any additional AI tool from local files, folders, SQLite, JSON APIs, or Clidex.',
      edit: 'Edit',
      export: 'Export template',
      remove: 'Delete',
      save: 'Save',
      cancel: 'Cancel',
      test: 'Test collection',
      testing: 'Testing…',
      browse: 'Browse…',
      uploadIcon: 'Upload icon',
      clearIcon: 'Clear icon',
      presetLabel: 'Quick preset',
      presetClidex: 'Clidex (account usage)',
      presetJsonl: 'JSONL log',
      presetApi: 'JSON API',
      presetSqlite: 'SQLite table',
      nameLabel: 'Tool name',
      namePlaceholder: 'e.g. Clidex',
      iconLabel: 'Icon (optional; PNG/JPG/WebP/SVG, auto-resized to 48×48 PNG, ≤ 35 KB)',
      sourceLabel: 'Data source',
      sourceClidex: 'Clidex (signed-in local account)',
      sourceFile: 'Local file (JSON / JSONL)',
      sourceDirectory: 'Log directory (JSON / JSONL / LOG)',
      sourceSqlite: 'SQLite database',
      sourceApi: 'JSON API (HTTPS / localhost)',
      locationFileLabel: 'File path (absolute)',
      locationDirLabel: 'Directory path (absolute)',
      locationSqliteLabel: 'Database path (absolute)',
      locationApiLabel: 'Endpoint URL',
      locationApiPlaceholder: 'https://example.com/usage.json or http://127.0.0.1:8080/usage',
      locationPathPlaceholder: 'Enter an absolute path or click Browse',
      tableLabel: 'Table name',
      tablePlaceholder: 'e.g. usage_logs',
      clidexScopeNote: 'Scope: reads account-wide usage from your signed-in Clidex client (across devices on that account). Usage fields only—never reads chats or writes credentials into settings or exported templates.',
      fieldsSummary: 'Field mapping (dot paths supported, e.g. usage.input_tokens)',
      fieldRecords: 'Records array path (optional)',
      fieldTime: 'Timestamp field (required)',
      fieldModel: 'Model field',
      fieldTotal: 'Total tokens field',
      fieldInput: 'Input tokens field',
      fieldOutput: 'Output tokens field',
      fieldRead: 'Cache read field',
      fieldWrite: 'Cache write field',
      fieldCost: 'Cost field (USD)',
      fieldKey: 'Dedupe key (optional)',
      badgeClidex: 'Clidex · account',
      badgeFile: 'File',
      badgeDirectory: 'Directory',
      badgeSqlite: 'SQLite',
      badgeApi: 'JSON API',
      previewOk: (r) => `Verified: ${r.count.toLocaleString()} records · ${r.tokens.toLocaleString()} tokens · $${Number(r.cost || 0).toFixed(4)} · ${r.models} models`,
      previewFail: 'Test failed: unable to read source or no valid usage rows matched. Check path, login, or field mapping.',
      exportedCopied: 'Template copied to clipboard (without credentials).',
      exportedDownloaded: 'Template downloaded as JSON (without credentials).',
      importInvalid: 'Invalid template file. Please choose a valid custom tool JSON template.',
      importLoaded: 'Template loaded. Review the path or URL, test, and save.',
      errName: 'Enter a tool name (1–48 characters).',
      errLocation: 'Enter a valid absolute path.',
      errApiUrl: 'URL must use https:// or local http://localhost / 127.0.0.1 without query, hash, or credentials.',
      errTable: 'SQLite table name must start with a letter or underscore and use word characters only.',
      errTime: 'Timestamp field is required.',
      errTokens: 'Provide at least one of total, input, or output token fields.',
      errField: (name) => `Field path "${name}" is invalid.`,
      errDuplicate: 'A custom tool with this data source already exists.',
      errLimit: 'Up to 24 custom tools are supported.',
      errSave: 'Failed to save custom tool settings.',
      errIcon: 'Could not convert icon or 48×48 PNG exceeds 35 KB. Try another image.',
      toggleAria: (name) => `Toggle ${name}`
    }
  };

  function strings(locale) {
    return String(locale || '').toLowerCase().startsWith('zh') ? COPY.zh : COPY.en;
  }

  function generateId() {
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return 'custom-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function isAbsolutePath(value) {
    const text = String(value || '').trim();
    if (!text || text.length > 2048) return false;
    return /^\/|^[a-zA-Z]:[\\/]|^\\\\[^\\]/.test(text);
  }

  function validateApiUrl(value) {
    try {
      const url = new URL(String(value || '').trim());
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
        || url.username || url.password || url.search || url.hash) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function effectiveIcon(tool) {
    const icon = String(tool?.icon || '').trim();
    if (icon && ICON_RE.test(icon) && icon.length <= 48000) return icon;
    return tool?.source === 'clidex' ? CLIDEX_DEFAULT_ICON : '';
  }

  function createDraft(tool) {
    if (!tool) {
      return {
        id: '',
        name: '',
        icon: CLIDEX_DEFAULT_ICON,
        enabled: true,
        source: 'clidex',
        location: '',
        table: '',
        fields: {}
      };
    }
    return {
      id: String(tool.id || ''),
      name: String(tool.name || ''),
      icon: effectiveIcon(tool),
      enabled: tool.enabled !== false,
      source: SOURCES.includes(tool.source) ? tool.source : 'file',
      location: String(tool.location || ''),
      table: String(tool.table || ''),
      fields: { ...(tool.fields || {}) }
    };
  }

  function buildToolPayload(draft, existingId, locale) {
    const msg = strings(locale);
    const id = ID_RE.test(String(existingId || draft.id || '')) ? String(existingId || draft.id) : generateId();
    const name = String(draft.name || '').trim();
    const icon = String(draft.icon || '').trim();
    const source = SOURCES.includes(draft.source) ? draft.source : 'file';
    if (!name || name.length > 48) return { error: msg.errName };
    if (icon && (icon.length > 48000 || !ICON_RE.test(icon))) return { error: msg.errIcon };

    let location = source === 'clidex' ? '' : String(draft.location || '').trim();
    if (source === 'api') {
      const normalized = validateApiUrl(location);
      if (!normalized) return { error: msg.errApiUrl };
      location = normalized;
    } else if (source !== 'clidex' && !isAbsolutePath(location)) {
      return { error: msg.errLocation };
    }

    const table = source === 'sqlite' ? String(draft.table || '').trim() : '';
    if (source === 'sqlite' && !TABLE_RE.test(table)) return { error: msg.errTable };

    const fields = {};
    if (source !== 'clidex') {
      for (const field of FIELD_NAMES) {
        const val = String(draft.fields?.[field] || '').trim();
        if (!val) continue;
        if (val.length > 160 || !FIELD_RE.test(val)) return { error: msg.errField(field) };
        fields[field] = val;
      }
      if (!fields.time) return { error: msg.errTime };
      if (!(fields.input || fields.output || fields.total)) return { error: msg.errTokens };
    }

    return {
      tool: {
        id,
        name,
        icon,
        enabled: draft.enabled !== false,
        source,
        location,
        table,
        fields
      }
    };
  }

  function exportTemplate(tool) {
    const source = SOURCES.includes(tool?.source) ? tool.source : 'file';
    const fields = {};
    if (source !== 'clidex') {
      for (const field of FIELD_NAMES) {
        const val = String(tool?.fields?.[field] || '').trim();
        if (val) fields[field] = val;
      }
    }
    // Never include credentials, tokens, or local machine paths in shared templates.
    return {
      schema: 'token-monitor.custom-tool',
      version: TEMPLATE_VERSION,
      name: String(tool?.name || '').trim(),
      source,
      ...(source === 'sqlite' && tool?.table ? { table: String(tool.table).trim() } : {}),
      ...(source === 'api' && validateApiUrl(tool?.location) ? { location: validateApiUrl(tool.location) } : {}),
      ...(source !== 'clidex' ? { fields } : {}),
      ...(tool?.icon && ICON_RE.test(String(tool.icon)) && String(tool.icon).length <= 48000 ? { icon: String(tool.icon) } : {})
    };
  }

  function extractJsonText(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return '';
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence && fence[1]) return fence[1].trim();
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
    return trimmed;
  }

  function aiPromptText(locale) {
    if (String(locale || '').toLowerCase().startsWith('zh')) {
      return [
        '请根据我下面提供的 AI 工具日志样例、SQLite 表结构或 JSON 接口返回，生成一段可直接粘贴导入 Token Monitor「自定义工具」的纯 JSON 模板（不要包含任何密钥、Token 或真实个人路径）：',
        '',
        '```json',
        '{',
        '  "schema": "token-monitor.custom-tool",',
        '  "version": 1,',
        '  "name": "工具名称（1-48字）",',
        '  "source": "file | directory | sqlite | api | clidex",',
        '  "table": "仅 source=sqlite 时填写表名，其他情况省略",',
        '  "fields": {',
        '    "records": "记录数组路径，可选，如 data.items",',
        '    "time": "时间字段（必填），如 timestamp",',
        '    "model": "模型字段，如 model",',
        '    "total": "总 Token 字段（total/input/output 至少填一个）",',
        '    "input": "输入 Token 字段，支持点号路径如 usage.input_tokens",',
        '    "output": "输出 Token 字段",',
        '    "read": "缓存读取 Token 字段，可选",',
        '    "write": "缓存写入 Token 字段，可选",',
        '    "cost": "费用字段（USD），可选",',
        '    "key": "去重键字段，可选，如 request_id"',
        '  }',
        '}',
        '```',
        '只返回上述 JSON 代码块即可。下面是我要接入的工具数据样例：'
      ].join('\n');
    }
    return [
      'Based on the AI tool log sample, SQLite schema, or JSON API response I provide below, output a single JSON template for Token Monitor Custom Tools (never include credentials, tokens, or personal paths):',
      '',
      '```json',
      '{',
      '  "schema": "token-monitor.custom-tool",',
      '  "version": 1,',
      '  "name": "Tool name (1-48 chars)",',
      '  "source": "file | directory | sqlite | api | clidex",',
      '  "table": "SQLite table name only when source=sqlite, omit otherwise",',
      '  "fields": {',
      '    "records": "Optional array path, e.g. data.items",',
      '    "time": "Timestamp field (required), e.g. timestamp",',
      '    "model": "Model field, e.g. model",',
      '    "total": "Total tokens field (at least one of total/input/output required)",',
      '    "input": "Input tokens field, dot path supported e.g. usage.input_tokens",',
      '    "output": "Output tokens field",',
      '    "read": "Cache read tokens field (optional)",',
      '    "write": "Cache write tokens field (optional)",',
      '    "cost": "Cost field in USD (optional)",',
      '    "key": "Dedupe key field (optional), e.g. request_id"',
      '  }',
      '}',
      '```',
      'Return only the JSON block. Here is my tool data sample:'
    ].join('\n');
  }

  function parseTemplate(rawText) {
    let data;
    try {
      data = typeof rawText === 'string' ? JSON.parse(extractJsonText(rawText)) : rawText;
    } catch {
      return null;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const source = String(data.source || '').trim();
    if (!SOURCES.includes(source)) return null;
    const name = String(data.name || '').trim().slice(0, 48);
    const icon = typeof data.icon === 'string' && ICON_RE.test(data.icon) && data.icon.length <= 48000 ? data.icon : '';
    const table = source === 'sqlite' && typeof data.table === 'string' && TABLE_RE.test(data.table.trim()) ? data.table.trim() : '';
    const location = source === 'api' && typeof data.location === 'string'
      ? (validateApiUrl(data.location) || '')
      : (source !== 'clidex' && typeof data.location === 'string' && isAbsolutePath(data.location) ? data.location.trim() : '');
    const fields = {};
    if (source !== 'clidex' && data.fields && typeof data.fields === 'object' && !Array.isArray(data.fields)) {
      for (const field of FIELD_NAMES) {
        const val = String(data.fields[field] || '').trim();
        if (val && val.length <= 160 && FIELD_RE.test(val)) fields[field] = val;
      }
    }
    return createDraft({ id: '', name, icon, enabled: true, source, location, table, fields });
  }

  const CUSTOM_PALETTE = ['#BDD62C', '#7C5CFF', '#38BDF8', '#F59E0B', '#EC4899', '#10B981', '#F97316', '#A78BFA'];
  const registry = {
    labels: Object.create(null),
    icons: new Set(),
    colors: Object.create(null)
  };

  function pickToolColor(tool) {
    if (tool?.source === 'clidex') return '#BDD62C';
    const id = String(tool?.id || '');
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = ((hash * 31) + id.charCodeAt(i)) >>> 0;
    return CUSTOM_PALETTE[1 + (hash % (CUSTOM_PALETTE.length - 1))];
  }

  function labelFor(id) {
    return Object.hasOwn(registry.labels, id) ? registry.labels[id] : '';
  }

  function hasIcon(id) {
    return registry.icons.has(id);
  }

  function colorFor(id) {
    return Object.hasOwn(registry.colors, id) ? registry.colors[id] : '';
  }

  function allLabels() {
    return { ...registry.labels };
  }

  const adoptedSheets = typeof WeakMap === 'function' ? new WeakMap() : null;

  function applyIconStylesheet(doc, cssText) {
    if (!doc) return;
    // Use constructable CSSStyleSheet + adoptedStyleSheets (matching rowIconMasks.js)
    // so Electron's strict style-src CSP never blocks custom tool icon rules.
    const Ctor = doc.defaultView?.CSSStyleSheet;
    if (Ctor && Array.isArray(doc.adoptedStyleSheets) && adoptedSheets) {
      let sheet = adoptedSheets.get(doc);
      if (!sheet) {
        sheet = new Ctor();
        adoptedSheets.set(doc, sheet);
        doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      }
      sheet.replaceSync(cssText);
      return;
    }
    if (doc.head) {
      let styleEl = doc.getElementById('customToolIconStyles');
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = 'customToolIconStyles';
        doc.head.appendChild(styleEl);
      }
      if (styleEl.textContent !== cssText) styleEl.textContent = cssText;
    }
  }

  function syncRegistry(tools, labels, icons, doc, colors) {
    const activeIds = new Set();
    const cssRules = [];
    for (const key of Object.keys(registry.labels)) delete registry.labels[key];
    for (const key of Object.keys(registry.colors)) delete registry.colors[key];
    registry.icons.clear();
    if (labels && typeof labels === 'object') {
      for (const key of Object.keys(labels)) {
        if (ID_RE.test(key)) delete labels[key];
      }
    }
    if (icons && typeof icons.delete === 'function') {
      for (const key of Array.from(icons)) {
        if (ID_RE.test(key)) icons.delete(key);
      }
    }
    if (colors && typeof colors === 'object') {
      for (const key of Object.keys(colors)) {
        if (ID_RE.test(key)) delete colors[key];
      }
    }
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (!tool || !ID_RE.test(String(tool.id || ''))) continue;
      activeIds.add(tool.id);
      const name = String(tool.name || tool.id);
      const color = pickToolColor(tool);
      registry.labels[tool.id] = name;
      registry.colors[tool.id] = color;
      if (labels && typeof labels === 'object') labels[tool.id] = name;
      if (colors && typeof colors === 'object') colors[tool.id] = color;
      const resolvedIcon = effectiveIcon(tool);
      if (resolvedIcon) {
        registry.icons.add(tool.id);
        if (icons && typeof icons.add === 'function') icons.add(tool.id);
        cssRules.push(
          `.row-icon-${tool.id} { background-color: transparent !important; background-image: url("${resolvedIcon}"); background-size: contain; background-repeat: no-repeat; background-position: center; -webkit-mask-image: none !important; mask-image: none !important; }`
        );
      }
    }
    applyIconStylesheet(doc, cssRules.join('\n'));
    return activeIds;
  }

  async function fileToPngDataUrl(file) {
    if (!file) return '';
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('read-failed'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('image-failed'));
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const size = 48;
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('canvas-failed'));
            return;
          }
          const scale = Math.min(size / img.width, size / img.height);
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          ctx.clearRect(0, 0, size, size);
          ctx.drawImage(img, Math.floor((size - w) / 2), Math.floor((size - h) / 2), w, h);
          const url = canvas.toDataURL('image/png');
          if (!ICON_RE.test(url) || url.length > 48000) {
            reject(new Error('icon-too-large'));
            return;
          }
          resolve(url);
        };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
  }

  const state = {
    open: false,
    importOpen: false,
    importText: '',
    editingId: '',
    draft: createDraft(null),
    status: '',
    statusTone: 'info',
    busy: false,
    lastCtx: null,
    lastListSignature: ''
  };

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val == null || val === false) continue;
        if (key === 'className') node.className = val;
        else if (key === 'textContent') node.textContent = val;
        else if (key.startsWith('on') && typeof val === 'function') node.addEventListener(key.slice(2).toLowerCase(), val);
        else if (key === 'checked') node.checked = Boolean(val);
        else if (key === 'disabled') node.disabled = Boolean(val);
        else if (key === 'value') node.value = String(val);
        else node.setAttribute(key, String(val));
      }
    }
    for (const child of children) {
      if (child == null || child === false) continue;
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function sourceBadge(source, msg) {
    if (source === 'clidex') return msg.badgeClidex;
    if (source === 'directory') return msg.badgeDirectory;
    if (source === 'sqlite') return msg.badgeSqlite;
    if (source === 'api') return msg.badgeApi;
    return msg.badgeFile;
  }

  function duplicateSource(tools, candidate, editingId) {
    const norm = (value) => (typeof navigator !== 'undefined' && /win/i.test(navigator.platform) ? value.toLowerCase() : value);
    return tools.some((t) => t.id !== editingId && (
      t.id === candidate.id || (norm(String(t.location || '')) === norm(candidate.location) && String(t.table || '') === candidate.table)
    ));
  }

  let saveChain = Promise.resolve();

  function mutateToolsList(ctx, updater) {
    saveChain = saveChain.catch(() => {}).then(async () => {
      state.busy = true;
      rerender();
      try {
        const current = Array.isArray(state.lastCtx?.settings?.customTools) ? state.lastCtx.settings.customTools : [];
        const nextTools = updater(current);
        if (!nextTools) return;
        await saveToolsList(state.lastCtx || ctx, nextTools);
      } finally {
        state.busy = false;
        rerender();
      }
    });
    return saveChain;
  }

  async function saveToolsList(ctx, nextTools) {
    await ctx.save({ customTools: nextTools });
  }

  async function handleExport(tool, msg) {
    const json = JSON.stringify(exportTemplate(tool), null, 2);
    if (typeof window !== 'undefined' && window.tokenMonitor?.copyText) {
      try {
        await window.tokenMonitor.copyText(json);
        state.status = msg.exportedCopied;
        state.statusTone = 'ok';
        rerender();
        return;
      } catch {}
    }
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${String(tool?.name || 'custom-tool').replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || 'custom-tool'}.template.json`;
    a.click();
    URL.revokeObjectURL(url);
    state.status = msg.exportedDownloaded;
    state.statusTone = 'ok';
    rerender();
  }

  function renderIconPreview(tool) {
    const resolvedIcon = effectiveIcon(tool);
    if (resolvedIcon) {
      const img = el('img', { className: 'custom-tool-icon-img', src: resolvedIcon, alt: '' });
      return el('span', { className: 'settings-list-icon custom-tool-icon-slot', 'aria-hidden': 'true' }, img);
    }
    return el('span', {
      className: 'settings-list-icon settings-list-icon-fallback',
      'aria-hidden': 'true',
      textContent: String(tool.name || tool.id || '?').trim().charAt(0).toUpperCase()
    });
  }

  function buildEditor(ctx, tools, msg) {
    const draft = state.draft;
    const isClidex = draft.source === 'clidex';
    const isApi = draft.source === 'api';
    const isSqlite = draft.source === 'sqlite';

    const applyPreset = (presetKey) => {
      const preset = PRESETS[presetKey];
      if (!preset) return;
      state.draft = {
        ...state.draft,
        name: state.draft.name || preset.name,
        icon: preset.icon && (!state.draft.icon || state.draft.icon === CLIDEX_DEFAULT_ICON)
          ? preset.icon
          : (state.draft.icon === CLIDEX_DEFAULT_ICON && preset.source !== 'clidex' ? '' : state.draft.icon),
        source: preset.source,
        location: preset.source === 'clidex' ? '' : state.draft.location,
        table: preset.table,
        fields: { ...preset.fields }
      };
      state.status = '';
      rerender();
    };

    const presetRow = el(
      'div',
      { className: 'custom-tool-presets' },
      el('span', { className: 'custom-tool-presets-label', textContent: msg.presetLabel }),
      el('div', { className: 'custom-tool-preset-buttons' },
        el('button', { type: 'button', className: 'custom-tool-chip', textContent: msg.presetClidex, onClick: () => applyPreset('clidex') }),
        el('button', { type: 'button', className: 'custom-tool-chip', textContent: msg.presetJsonl, onClick: () => applyPreset('jsonl') }),
        el('button', { type: 'button', className: 'custom-tool-chip', textContent: msg.presetApi, onClick: () => applyPreset('api') }),
        el('button', { type: 'button', className: 'custom-tool-chip', textContent: msg.presetSqlite, onClick: () => applyPreset('sqlite') })
      )
    );

    const nameInput = el('input', {
      type: 'text',
      className: 'custom-tool-input',
      maxlength: '48',
      value: draft.name,
      placeholder: msg.namePlaceholder,
      onInput: (e) => { state.draft.name = e.target.value; }
    });

    const iconFileInput = el('input', {
      type: 'file',
      accept: 'image/*',
      className: 'custom-tool-file-hidden',
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          state.draft.icon = await fileToPngDataUrl(file);
          state.status = '';
        } catch {
          state.status = msg.errIcon;
          state.statusTone = 'error';
        }
        rerender();
      }
    });

    const iconRow = el(
      'div',
      { className: 'custom-tool-icon-row' },
      renderIconPreview(draft),
      el('button', {
        type: 'button',
        className: 'custom-tool-btn',
        textContent: msg.uploadIcon,
        onClick: () => iconFileInput.click()
      }),
      draft.icon ? el('button', {
        type: 'button',
        className: 'custom-tool-btn',
        textContent: msg.clearIcon,
        onClick: () => { state.draft.icon = ''; rerender(); }
      }) : null,
      iconFileInput
    );

    const sourceSelect = el(
      'select',
      {
        className: 'custom-tool-select',
        onChange: (e) => {
          state.draft.source = e.target.value;
          if (state.draft.source === 'clidex') {
            if (!state.draft.name) state.draft.name = 'Clidex';
            if (!state.draft.icon) state.draft.icon = CLIDEX_DEFAULT_ICON;
            state.draft.location = '';
            state.draft.table = '';
          } else if (state.draft.icon === CLIDEX_DEFAULT_ICON) {
            state.draft.icon = '';
          }
          state.status = '';
          rerender();
        }
      },
      el('option', { value: 'clidex', textContent: msg.sourceClidex }),
      el('option', { value: 'file', textContent: msg.sourceFile }),
      el('option', { value: 'directory', textContent: msg.sourceDirectory }),
      el('option', { value: 'sqlite', textContent: msg.sourceSqlite }),
      el('option', { value: 'api', textContent: msg.sourceApi })
    );
    sourceSelect.value = draft.source;

    const locationLabel = isApi
      ? msg.locationApiLabel
      : (draft.source === 'directory' ? msg.locationDirLabel : (isSqlite ? msg.locationSqliteLabel : msg.locationFileLabel));

    const locationInput = el('input', {
      type: 'text',
      className: 'custom-tool-input',
      value: draft.location,
      placeholder: isApi ? msg.locationApiPlaceholder : msg.locationPathPlaceholder,
      onInput: (e) => { state.draft.location = e.target.value; }
    });

    const locationSection = isClidex
      ? el('p', { className: 'settings-note custom-tool-scope-note', textContent: msg.clidexScopeNote })
      : el(
        'label',
        { className: 'settings-field' },
        el('span', { className: 'settings-field-label', textContent: locationLabel }),
        el(
          'div',
          { className: 'custom-tool-path-row' },
          locationInput,
          !isApi && typeof window !== 'undefined' && window.tokenMonitor?.pickToolSource
            ? el('button', {
              type: 'button',
              className: 'custom-tool-btn',
              textContent: msg.browse,
              onClick: async () => {
                const picked = await window.tokenMonitor.pickToolSource(draft.source);
                if (picked) {
                  state.draft.location = picked;
                  rerender();
                }
              }
            })
            : null
        )
      );

    const tableSection = isSqlite
      ? el(
        'label',
        { className: 'settings-field' },
        el('span', { className: 'settings-field-label', textContent: msg.tableLabel }),
        el('input', {
          type: 'text',
          className: 'custom-tool-input',
          value: draft.table,
          placeholder: msg.tablePlaceholder,
          onInput: (e) => { state.draft.table = e.target.value; }
        })
      )
      : null;

    const fieldInput = (key, label, placeholder = '') => el(
      'label',
      { className: 'settings-field custom-tool-field' },
      el('span', { className: 'settings-field-label', textContent: label }),
      el('input', {
        type: 'text',
        className: 'custom-tool-input',
        value: draft.fields?.[key] || '',
        placeholder,
        onInput: (e) => {
          if (!state.draft.fields) state.draft.fields = {};
          state.draft.fields[key] = e.target.value;
        }
      })
    );

    const fieldsSection = isClidex ? null : el(
      'div',
      { className: 'custom-tool-fields-box' },
      el('div', { className: 'custom-tool-fields-title', textContent: msg.fieldsSummary }),
      el(
        'div',
        { className: 'custom-tool-fields-grid' },
        fieldInput('time', msg.fieldTime, 'timestamp'),
        fieldInput('model', msg.fieldModel, 'model'),
        fieldInput('total', msg.fieldTotal, 'tokens'),
        fieldInput('input', msg.fieldInput, 'usage.input_tokens'),
        fieldInput('output', msg.fieldOutput, 'usage.output_tokens'),
        fieldInput('cost', msg.fieldCost, 'cost_usd'),
        fieldInput('records', msg.fieldRecords, 'records'),
        fieldInput('read', msg.fieldRead, 'cache_read'),
        fieldInput('write', msg.fieldWrite, 'cache_write'),
        fieldInput('key', msg.fieldKey, 'id')
      )
    );

    const handleTest = async () => {
      const built = buildToolPayload(state.draft, state.editingId, ctx.locale);
      if (built.error) {
        state.status = built.error;
        state.statusTone = 'error';
        rerender();
        return;
      }
      if (typeof window === 'undefined' || !window.tokenMonitor?.previewTool) return;
      state.busy = true;
      state.status = msg.testing;
      state.statusTone = 'info';
      rerender();
      try {
        const result = await window.tokenMonitor.previewTool(built.tool);
        if (result && result.ok) {
          state.status = msg.previewOk(result);
          state.statusTone = 'ok';
        } else {
          state.status = msg.previewFail;
          state.statusTone = 'error';
        }
      } catch {
        state.status = msg.previewFail;
        state.statusTone = 'error';
      } finally {
        state.busy = false;
        rerender();
      }
    };

    const handleSave = async () => {
      const built = buildToolPayload(state.draft, state.editingId, ctx.locale);
      if (built.error) {
        state.status = built.error;
        state.statusTone = 'error';
        rerender();
        return;
      }
      if (duplicateSource(tools, built.tool, state.editingId)) {
        state.status = msg.errDuplicate;
        state.statusTone = 'error';
        rerender();
        return;
      }
      const nextTools = state.editingId
        ? tools.map((t) => (t.id === state.editingId ? built.tool : t))
        : [...tools, built.tool];
      if (nextTools.length > 24) {
        state.status = msg.errLimit;
        state.statusTone = 'error';
        rerender();
        return;
      }
      state.busy = true;
      rerender();
      try {
        await saveToolsList(ctx, nextTools);
        state.open = false;
        state.editingId = '';
        state.status = '';
      } catch {
        state.status = msg.errSave;
        state.statusTone = 'error';
      } finally {
        state.busy = false;
        rerender();
      }
    };

    const actions = el(
      'div',
      { className: 'custom-tool-editor-actions' },
      el('button', {
        type: 'button',
        className: 'custom-tool-btn',
        disabled: state.busy,
        textContent: msg.test,
        onClick: handleTest
      }),
      el('button', {
        type: 'button',
        className: 'custom-tool-btn',
        disabled: state.busy,
        textContent: msg.export,
        onClick: () => handleExport(state.draft, msg)
      }),
      el('span', { className: 'custom-tool-spacer' }),
      el('button', {
        type: 'button',
        className: 'custom-tool-btn',
        disabled: state.busy,
        textContent: msg.cancel,
        onClick: () => {
          state.open = false;
          state.editingId = '';
          state.status = '';
          rerender();
        }
      }),
      el('button', {
        type: 'button',
        className: 'custom-tool-btn is-primary',
        disabled: state.busy,
        textContent: msg.save,
        onClick: handleSave
      })
    );

    const statusLine = state.status
      ? el('p', { className: `custom-tool-status is-${state.statusTone}`, role: 'status', textContent: state.status })
      : null;

    return el(
      'div',
      { className: 'custom-tool-editor' },
      presetRow,
      el('div', { className: 'custom-tool-top-grid' },
        el('label', { className: 'settings-field' },
          el('span', { className: 'settings-field-label', textContent: msg.nameLabel }),
          nameInput
        ),
        el('div', { className: 'settings-field' },
          el('span', { className: 'settings-field-label', textContent: msg.iconLabel }),
          iconRow
        )
      ),
      el('label', { className: 'settings-field' },
        el('span', { className: 'settings-field-label', textContent: msg.sourceLabel }),
        sourceSelect
      ),
      locationSection,
      tableSection,
      fieldsSection,
      statusLine,
      actions
    );
  }

  function renderDom(ctx) {
    if (typeof document === 'undefined') return;
    const host = document.getElementById('customToolList');
    if (!host) return;
    const tools = Array.isArray(ctx.settings?.customTools) ? ctx.settings.customTools : [];
    const msg = strings(ctx.locale);
    const query = String(ctx.query || '').trim().toLowerCase();

    const applyImportedText = (rawText) => {
      const parsed = parseTemplate(rawText);
      if (!parsed) {
        state.status = msg.importInvalid;
        state.statusTone = 'error';
      } else {
        state.importOpen = false;
        state.importText = '';
        state.open = true;
        state.editingId = '';
        state.draft = parsed;
        state.status = msg.importLoaded;
        state.statusTone = 'ok';
      }
      rerender();
    };

    const importInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
      className: 'custom-tool-file-hidden',
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          applyImportedText(await file.text());
        } catch {
          state.status = msg.importInvalid;
          state.statusTone = 'error';
          rerender();
        }
      }
    });

    const handleCopyAiPrompt = async () => {
      const prompt = aiPromptText(ctx.locale);
      if (typeof window !== 'undefined' && window.tokenMonitor?.copyText) {
        try {
          await window.tokenMonitor.copyText(prompt);
          state.status = msg.aiPromptCopied;
          state.statusTone = 'ok';
          rerender();
          return;
        } catch {}
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(prompt);
          state.status = msg.aiPromptCopied;
          state.statusTone = 'ok';
          rerender();
        } catch {}
      }
    };

    const header = el(
      'div',
      { className: 'custom-tool-header' },
      el('span', { className: 'custom-tool-title', textContent: msg.sectionTitle }),
      el(
        'div',
        { className: 'custom-tool-header-actions' },
        el('button', {
          type: 'button',
          className: 'custom-tool-btn',
          textContent: msg.importButton,
          onClick: () => {
            state.importOpen = !state.importOpen;
            state.status = '';
            rerender();
          }
        }),
        el('button', {
          type: 'button',
          className: 'custom-tool-btn is-primary',
          textContent: msg.addButton,
          onClick: () => {
            state.importOpen = false;
            state.open = true;
            state.editingId = '';
            state.draft = createDraft(null);
            state.draft.name = 'Clidex';
            state.status = '';
            rerender();
          }
        }),
        importInput
      )
    );

    const importPanel = state.importOpen ? el(
      'div',
      { className: 'custom-tool-import-panel' },
      el('p', { className: 'settings-note custom-tool-empty', textContent: msg.importPanelHint }),
      el('textarea', {
        className: 'custom-tool-textarea',
        rows: '5',
        placeholder: msg.importPlaceholder,
        value: state.importText,
        onInput: (e) => { state.importText = e.target.value; }
      }),
      el(
        'div',
        { className: 'custom-tool-editor-actions' },
        el('button', {
          type: 'button',
          className: 'custom-tool-btn is-primary',
          textContent: msg.importApply,
          onClick: () => applyImportedText(state.importText)
        }),
        el('button', {
          type: 'button',
          className: 'custom-tool-btn',
          textContent: msg.importPickFile,
          onClick: () => importInput.click()
        }),
        el('button', {
          type: 'button',
          className: 'custom-tool-btn',
          textContent: msg.copyAiPrompt,
          onClick: handleCopyAiPrompt
        }),
        el('span', { className: 'custom-tool-spacer' }),
        el('button', {
          type: 'button',
          className: 'custom-tool-btn',
          textContent: msg.importClose,
          onClick: () => { state.importOpen = false; rerender(); }
        })
      )
    ) : null;

    const rows = tools.map((tool) => {
      const hay = `${tool.name} ${tool.source} ${tool.location || ''} ${tool.table || ''}`.toLowerCase();
      const filteredOut = Boolean(query && !hay.includes(query));
      const row = el(
        'div',
        {
          className: `tool-preference-row custom-tool-row${tool.enabled === false ? ' is-untracked' : ''}${filteredOut ? ' is-filtered-out' : ''}`,
          'data-custom-tool-id': tool.id
        },
        el(
          'div',
          { className: 'tool-preference-label' },
          renderIconPreview(tool),
          el('span', { className: 'tool-preference-name', textContent: tool.name }),
          el('span', { className: 'custom-tool-badge', textContent: sourceBadge(tool.source, msg) })
        ),
        el(
          'div',
          { className: 'tool-preference-actions custom-tool-row-actions' },
          el('button', {
            type: 'button',
            className: 'custom-tool-link-btn',
            textContent: msg.edit,
            onClick: () => {
              state.open = true;
              state.editingId = tool.id;
              state.draft = createDraft(tool);
              state.status = '';
              rerender();
            }
          }),
          el('button', {
            type: 'button',
            className: 'custom-tool-link-btn',
            textContent: msg.export,
            onClick: () => handleExport(tool, msg)
          }),
          el('button', {
            type: 'button',
            className: 'custom-tool-link-btn is-danger',
            disabled: state.busy,
            textContent: msg.remove,
            onClick: () => mutateToolsList(ctx, (current) => {
              if (state.editingId === tool.id) {
                state.open = false;
                state.editingId = '';
              }
              return current.filter((t) => t.id !== tool.id);
            })
          }),
          el('input', {
            type: 'checkbox',
            className: 'tool-preference-toggle',
            checked: tool.enabled !== false,
            disabled: state.busy,
            'aria-label': msg.toggleAria(tool.name),
            onChange: (e) => {
              const enabled = Boolean(e.target.checked);
              void mutateToolsList(ctx, (current) => current.map((t) => (t.id === tool.id ? { ...t, enabled } : t)));
            }
          })
        )
      );
      return row;
    });

    const listBody = rows.length
      ? el('div', { className: 'tool-preference-list custom-tool-items' }, ...rows)
      : (!state.open ? el('p', { className: 'settings-note custom-tool-empty', textContent: msg.emptyHint }) : null);

    const statusBanner = !state.open && state.status
      ? el('p', { className: `custom-tool-status is-${state.statusTone}`, role: 'status', textContent: state.status })
      : null;

    host.replaceChildren(
      el(
        'div',
        { className: 'custom-tools-section' },
        header,
        statusBanner,
        importPanel,
        listBody,
        state.open ? buildEditor(ctx, tools, msg) : null
      )
    );
  }

  function rerender() {
    if (!state.lastCtx) return;
    state.lastListSignature = '';
    renderDom(state.lastCtx);
  }

  function render(ctx = {}) {
    state.lastCtx = ctx;
    const tools = Array.isArray(ctx.settings?.customTools) ? ctx.settings.customTools : [];
    syncRegistry(tools, ctx.labels, ctx.icons, typeof document !== 'undefined' ? document : null, ctx.colors);
    if (typeof document === 'undefined') return;
    const sig = JSON.stringify([ctx.locale || '', ctx.query || '', tools]);
    // Do not clobber active text inputs on periodic stats refreshes.
    const editingActive = state.open || state.importOpen;
    if (editingActive && sig === state.lastListSignature) return;
    if (!editingActive && sig === state.lastListSignature && document.getElementById('customToolList')?.childElementCount) return;
    state.lastListSignature = sig;
    if (!editingActive) renderDom(ctx);
  }

  return {
    PRESETS,
    render,
    syncRegistry,
    labelFor,
    hasIcon,
    colorFor,
    allLabels,
    aiPromptText,
    buildToolPayload,
    exportTemplate,
    parseTemplate
  };
});
