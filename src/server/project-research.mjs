const specific = [
  [/excel|xlsx|表格/i, 'topic:xlsx', /日期|时间/i, 'date format'],
  [/pdf/i, 'topic:pdf', /字体|嵌入|中文/i, 'font embedding'],
  [/sqlite/i, 'topic:sqlite', /wal|锁|并发/i, 'WAL concurrency'],
  [/android|安卓/i, 'topic:android', /3d|游戏|渲染/i, '3d game engine'],
  [/node\.?js|node\b/i, 'topic:nodejs', /timeout|超时/i, 'http timeout'],
  [/加法|减法|四则|算术/, 'topic:math', /修复|错误|测试/, 'unit testing'],
  [/调度器|任务调度/, 'topic:task-scheduler', /依赖|并行/, 'dag']
];

const topics = [
  { match: /多[人端模型代理]|协同|协作|编排|orchestrat|multi.agent/i, query: 'topic:multi-agent' },
  { match: /\bmcp\b|模型上下文协议/i, query: 'topic:mcp' },
  { match: /agent|mcp|智能体|三枢|协同|多代理|技能|插件|编排/i, query: 'topic:ai-agent' },
  { match: /前端|网页|网站|界面|交互|\bui\b|vue|react|svelte|html|css/i, query: 'topic:frontend' },
  { match: /blender|three\.?js|建模|3d|动画|渲染/i, query: 'topic:3d' },
  { match: /android|apk|安卓|手机|移动端/i, query: 'topic:android' },
  { match: /游戏|game|unity|godot|关卡/i, query: 'topic:game-development' },
  { match: /自动化|爬虫|automation|playwright|browser|浏览器/i, query: 'topic:automation' },
  { match: /桌面|electron|tauri|desktop/i, query: 'topic:desktop-app' },
  { match: /测试|回归|验收|test|pytest|vitest/i, query: 'topic:testing' },
  { match: /数据库|database|sql|数据分析|data analysis/i, query: 'topic:data-analysis' },
  { match: /文档|报告|pdf|word|ppt|表格|excel|spreadsheet/i, query: 'topic:document-processing' },
  { match: /python|脚本|node\.?js|typescript|javascript|api|接口/i, query: 'topic:developer-tools' }
];

export function referenceQueries(goal) {
  const targeted = specific.find(([pattern]) => pattern.test(goal));
  if (targeted) {
    const [, subject, match, focus] = targeted;
    return match.test(goal) ? [subject + ' ' + focus, subject] : [subject];
  }
  const relevant = topics.filter(topic => topic.match.test(goal)).map(topic => topic.query);
  const projectQueries = [...new Set(relevant.length ? relevant : ['topic:software-development'])].slice(0, 2);
  // Public capability repositories are checked alongside technical approaches.
  const subject = projectQueries[0].replace('topic:', '');
  return /agent|智能体|插件|技能|mcp/i.test(goal)
    ? [...projectQueries, 'topic:agent-skills ' + subject.replaceAll('-', ' ')] : projectQueries;
}

const cache = new Map();
let blockedUntil = 0;

export async function searchProjectReferences(goal, signal, request = fetch) {
  const queries = referenceQueries(goal);
  const entries = await Promise.all(queries.map(async query => {
    const saved = cache.get(query);
    if (saved && request === fetch && Date.now() - saved.at < 5 * 60_000) return { ...saved.result, cached: true };
    const started = Date.now();
    if (request === fetch && blockedUntil > started) {
      return saved ? { ...saved.result, cached: true, stale: true, error: 'GitHub 当前限流，显示此前成功结果' }
        : { query, status: 'error', repositories: [], durationMs: 0, error: 'GitHub 当前限流，请规划端补充公开搜索' };
    }
    const endpoint = new URL('https://api.github.com/search/repositories');
    endpoint.search = new URLSearchParams({ q: query + ' archived:false stars:>10', per_page: '5' });
    try {
      const response = await request(endpoint, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Triad-Nexus-Project-Research' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000)
      });
      if (!response.ok) {
        if (request === fetch && [403, 429].includes(response.status)) {
          const retry = Number(response.headers?.get('retry-after')) || 60;
          const reset = Number(response.headers?.get('x-ratelimit-reset')) * 1000 || 0;
          blockedUntil = Math.max(Date.now() + retry * 1000, reset);
        }
        throw new Error('GitHub HTTP ' + response.status);
      }
      const body = await response.json();
      const repositories = (body.items || []).filter(repo => /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo.full_name || ''))
        .slice(0, 5).map(repo => ({
          name: repo.full_name, url: 'https://github.com/' + repo.full_name,
          description: String(repo.description || '').replace(/\s+/g, ' ').slice(0, 180),
          stars: Number(repo.stargazers_count) || 0, license: repo.license?.spdx_id || '未注明',
          updatedAt: repo.pushed_at || repo.updated_at || null
        }));
      const result = { query, status: 'ok', repositories, durationMs: Date.now() - started, checkedAt: Date.now() };
      if (request === fetch) cache.set(query, { at: Date.now(), result });
      return result;
    } catch (error) {
      if (saved && request === fetch) return { ...saved.result, cached: true, stale: true, error: error.message };
      return { query, status: 'error', repositories: [], durationMs: Date.now() - started, error: error.message };
    }
  }));
  return { queries: entries, checkedAt: Date.now() };
}

export function referenceDigest(research) {
  if (!research?.queries?.length) return '本次没有平台自动调研记录，请自行查阅公开资料。';
  return research.queries.map(entry => entry.status === 'ok'
    ? entry.query + (entry.stale ? '（此前成功缓存，当前网络受阻）' : entry.cached ? '（近期缓存）' : '') + ' 候选：' + (entry.repositories.map(repo =>
      repo.name + ' ' + repo.url + ' | ' + repo.description + ' | stars ' + repo.stars + ' | 许可 ' + repo.license
    ).join('\n') || '未找到')
    : entry.query + ' 搜索失败：' + entry.error).join('\n');
}

