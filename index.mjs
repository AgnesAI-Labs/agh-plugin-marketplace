// Agnes 社区插件：插件市场索引。
//
// 上游是一个 Web 端插件市场面板：
//   1. 由 CI 定时扫描主题仓库，生成静态索引（registry.json、skills.json 及压缩版）；
//   2. 面板侧多级降级拉取索引（Contents API → CDN → raw → 内置索引 → 磁盘缓存）；
//   3. 在宿主设置页渲染卡片，并提供安装、更新与反馈入口。
//
// 第 2、3 项的 HTTP 路由、客户端渲染与进程内安装器属于宿主自己的运行时面，
// 社区插件不复制、不伪造；本插件只把其中的「市场检索」面搬进 AGH 工具面：
// 读取随包附带的压缩索引快照，做离线筛选、排序、分页与详情输出，并给出
// 安装命令建议。安装动作由用户在确认后显式执行。
//
// 约束：
//   - 只读：不写文件、不发网络请求、不执行子进程；
//   - 结果始终是 { content: [{ type: 'text', text }] }，失败加 isError；
//   - 快照缺失或损坏时返回可读诊断，不抛错到宿主。

import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const MAX_LIMIT = 50
const DEFAULT_LIMIT = 10
const DESCRIPTION_MAX = 180

const snapshots = new Map()

function snapshot(kind) {
  if (snapshots.has(kind)) return snapshots.get(kind)
  const file = kind === 'skills' ? './data/skills.json.gz' : './data/registry.json.gz'
  let parsed
  try {
    const raw = gunzipSync(readFileSync(new URL(file, import.meta.url)))
    parsed = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    const wrapped = new Error(`索引快照 data/${kind === 'skills' ? 'skills' : 'registry'}.json.gz 不可读：${message(error)}`)
    wrapped.snapshot = true
    throw wrapped
  }
  const view = {
    generatedAt: typeof parsed?.generated_at === 'string' ? parsed.generated_at : null,
    count: Number.isFinite(parsed?.count) ? parsed.count : Array.isArray(parsed?.repos) ? parsed.repos.length : 0,
    source: typeof parsed?.source === 'string' ? parsed.source : null,
    repos: Array.isArray(parsed?.repos) ? parsed.repos : [],
  }
  snapshots.set(kind, view)
  return view
}

function text(body) {
  return { content: [{ type: 'text', text: Array.isArray(body) ? body.join('\n') : String(body) }] }
}

function failure(body) {
  return { content: [{ type: 'text', text: Array.isArray(body) ? body.join('\n') : String(body) }], isError: true }
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

function oneLine(value, max = DESCRIPTION_MAX) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function clampLimit(limit) {
  if (!Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT
  return Math.min(Math.trunc(limit), MAX_LIMIT)
}

function stars(value) {
  return Number.isFinite(value) ? value : 0
}

function normalizeQuery(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

function matches(repo, query) {
  if (query === '') return true
  const terms = query.split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const haystack = [
    repo.full_name,
    repo.name,
    repo.description,
    repo.category,
    repo.pkg_name,
    repo.npm_pkg_name,
    Array.isArray(repo.topics) ? repo.topics.join(' ') : '',
  ]
    .map((value) => String(value ?? '').toLowerCase())
    .join(' ')
  return terms.every((term) => haystack.includes(term))
}

// 列表排序键白名单与上游 /api/marketplace/list 的 sort 参数一致：
// stars（默认）/ trending（7 日增速，未知垫底）/ updated / name。
const SORT_KEYS = new Set(['stars', 'trending', 'updated', 'name'])

function normalizeSort(value) {
  return SORT_KEYS.has(value) ? value : 'stars'
}

/** 已验证徽章：market_tags 含 verified-install（上游 list.js isVerifiedRepo）。 */
function isVerified(repo) {
  return Array.isArray(repo?.market_tags) && repo.market_tags.includes('verified-install')
}

/** verified / hideArchived 筛选，语义同上游 repoListFilter。 */
function filterRepos(repos, args) {
  const verifiedOnly = args?.verified === true
  const hideArchived = args?.hideArchived === true
  if (!verifiedOnly && !hideArchived) return repos
  return repos.filter((repo) => {
    if (verifiedOnly && !isVerified(repo)) return false
    if (hideArchived && repo?.archived === true) return false
    return true
  })
}

function compareVersions(left, right) {
  const parse = (value) =>
    String(value ?? '')
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .map((part) => Number.parseInt(part, 10))
  const a = parse(left)
  const b = parse(right)
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const x = Number.isFinite(a[i]) ? a[i] : 0
    const y = Number.isFinite(b[i]) ? b[i] : 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** 索引内已知的最新版本：npm 型取 npm_version，其余取 version（同上游 latestVersion）。 */
function latestVersionOf(repo) {
  if (typeof repo?.npm_version === 'string' && repo.npm_version !== '') return repo.npm_version
  if (typeof repo?.version === 'string' && repo.version !== '') return repo.version
  return null
}

/**
 * 已安装清单（由调用方传入，例如用户从 `agh package status` 抄来的 "pkg[@version]" 列表）。
 * 宿主 profile 状态不暴露给社区插件，因此这里不猜测、不读 AGH_HOME：
 * 未传 installed 时完全不输出安装状态，传了才按包名 / 仓库全名做匹配。
 */
function installedLookup(input) {
  const map = new Map()
  for (const entry of Array.isArray(input) ? input : []) {
    const raw = typeof entry === 'string' ? entry.trim() : ''
    if (raw === '') continue
    const at = raw.lastIndexOf('@')
    const name = at > 0 ? raw.slice(0, at) : raw
    const version = at > 0 ? raw.slice(at + 1) : null
    if (name !== '') map.set(name.toLowerCase(), version || null)
  }
  return map
}

function installState(repo, lookup) {
  if (!lookup || lookup.size === 0) return null
  for (const key of [repo.pkg_name, repo.npm_pkg_name, repo.full_name, repo.name]) {
    if (!key) continue
    const version = lookup.get(String(key).toLowerCase())
    if (version !== undefined) return { installed: true, installedVersion: version }
  }
  return { installed: false, installedVersion: null }
}

/** 安装/更新标注，字段名对齐上游 list handler 的 installed / installedVersion / latestVersion / updateAvailable。 */
function versionHint(repo, lookup) {
  const state = installState(repo, lookup)
  if (!state) return null
  const latestVersion = latestVersionOf(repo)
  if (state.installed !== true) return latestVersion ? `未安装 · 最新 v${latestVersion}` : '未安装'
  const parts = [`已安装${state.installedVersion ? ` v${state.installedVersion}` : ''}`]
  if (state.installedVersion && latestVersion && compareVersions(state.installedVersion, latestVersion) < 0) {
    parts.push(`可更新至 v${latestVersion}`)
  } else if (latestVersion) {
    parts.push(`最新 v${latestVersion}`)
  }
  return parts.join(' · ')
}

function sortRepos(repos, order, lookup) {
  const key = normalizeSort(order)
  const copy = [...repos]
  copy.sort((a, b) => {
    if (lookup && lookup.size > 0) {
      const aInstalled = installState(a, lookup)?.installed === true
      const bInstalled = installState(b, lookup)?.installed === true
      if (aInstalled !== bInstalled) return aInstalled ? -1 : 1
    }
    if (key === 'trending') {
      const da = Number.isFinite(a?.stars_delta_7d) ? a.stars_delta_7d : -Infinity
      const db = Number.isFinite(b?.stars_delta_7d) ? b.stars_delta_7d : -Infinity
      if (da !== db) return db - da
      return stars(b.stargazers_count) - stars(a.stargazers_count)
    }
    if (key === 'updated') {
      const ta = Date.parse(a?.updated_at ?? '') || 0
      const tb = Date.parse(b?.updated_at ?? '') || 0
      if (ta !== tb) return tb - ta
      return stars(b.stargazers_count) - stars(a.stargazers_count)
    }
    if (key === 'name') return String(a?.full_name ?? '').localeCompare(String(b?.full_name ?? ''))
    return stars(b.stargazers_count) - stars(a.stargazers_count)
  })
  return copy
}

/** 分页区间文案：空页不输出倒序区间。 */
function rangeLabel(offset, count) {
  if (count <= 0) return '本页无结果'
  return `显示 ${offset + 1}-${offset + count}`
}

function repoLine(repo, lookup) {
  const parts = [`${repo.full_name ?? '(unknown)'} ★${stars(repo.stargazers_count)}`]
  if (Number.isFinite(repo.stars_delta_7d)) parts.push(`7 日 +${repo.stars_delta_7d}`)
  if (repo.pkg_name) parts.push(`包 ${repo.pkg_name}${repo.version ? `@${repo.version}` : ''}`)
  if (repo.category) parts.push(repo.category)
  const hint = versionHint(repo, lookup)
  if (hint) parts.push(hint)
  const line = parts.join(' · ')
  const description = oneLine(repo.description, 140)
  return description ? `${line}\n    ${description}` : line
}

function searchReport(args) {
  const view = snapshot('registry')
  const lookup = installedLookup(args?.installed)
  const query = normalizeQuery(args?.query)
  const hits = filterRepos(view.repos, args).filter((repo) => matches(repo, query))
  const ordered = sortRepos(hits, args?.sort, lookup)
  const limit = clampLimit(args?.limit)
  const offset = Number.isFinite(args?.offset) && args.offset > 0 ? Math.trunc(args.offset) : 0
  const page = ordered.slice(offset, offset + limit)
  const header = `插件索引快照 ${view.generatedAt ?? '未知时间'} · 共 ${view.count} 条 · 匹配 ${hits.length} 条 · ${rangeLabel(offset, page.length)}`
  if (page.length === 0) {
    return [`${header}`, '', query ? `没有匹配「${args.query}」的仓库。` : '索引为空，快照可能损坏。', '可用 marketplace_snapshot 查看快照元数据，或换更短的关键词重试。']
  }
  const lines = [header, '']
  page.forEach((repo, index) => lines.push(`${offset + index + 1}. ${repoLine(repo, lookup)}`))
  lines.push('', '用 marketplace_repo 查看单条详情与安装命令建议。')
  return lines
}

/** risk_flags 条目是 {id, category, severity} 对象（上游徽章 tooltip 用 category/id），也兼容旧字符串。 */
function riskFlagLabel(flag) {
  if (typeof flag === 'string') return flag
  if (!flag || typeof flag !== 'object') return ''
  const id = typeof flag.id === 'string' ? flag.id : ''
  const category = typeof flag.category === 'string' ? flag.category : ''
  const severity = typeof flag.severity === 'string' ? flag.severity : ''
  const label = id || category
  if (label === '') return ''
  const extras = [category !== '' && category !== label ? category : '', severity].filter(Boolean)
  return extras.length > 0 ? `${label}(${extras.join('/')})` : label
}

function riskFlagLabels(repo) {
  if (!Array.isArray(repo?.risk_flags)) return []
  return repo.risk_flags.map(riskFlagLabel).filter((label) => label !== '')
}

function statusFlags(repo) {
  const flags = []
  if (repo.archived) flags.push('已归档')
  if (repo.fork) flags.push('fork')
  if (isVerified(repo)) flags.push('人工验证可一键安装')
  if (repo.verdict === 'pass') flags.push('运行时验证通过')
  if (repo.risk_tier) flags.push(`风险档 ${repo.risk_tier}`)
  const risks = riskFlagLabels(repo)
  if (risks.length > 0) flags.push(`风险标记 ${risks.join('、')}`)
  if (repo.has_install_script === true) flags.push('含安装脚本')
  if (repo.has_skill === true) flags.push('含技能')
  return flags
}

function installHint(repo) {
  if (repo.npm_pkg_name) return `agh package add ${repo.npm_pkg_name}`
  if (repo.html_url) return `agh package add ${repo.html_url}`
  return '索引未给出可安装地址'
}

function repoReport(args) {
  const key = normalizeQuery(args?.repo)
  if (key === '') return '需要给出仓库全名（owner/repo）或包名。'
  const view = snapshot('registry')
  const found =
    view.repos.find((repo) => String(repo.full_name ?? '').toLowerCase() === key) ??
    view.repos.find((repo) => String(repo.name ?? '').toLowerCase() === key) ??
    view.repos.find((repo) => String(repo.pkg_name ?? '').toLowerCase() === key) ??
    view.repos.find((repo) => String(repo.npm_pkg_name ?? '').toLowerCase() === key)
  if (!found) {
    return [`快照里没有「${args.repo}」。`, '用 marketplace_search 先检索，或 marketplace_skills 查技能仓库。']
  }
  const lines = [
    `仓库：${found.full_name ?? '(unknown)'}`,
    `Star：${stars(found.stargazers_count)}${Number.isFinite(found.stars_delta_7d) ? `（7 日 +${found.stars_delta_7d}${Number.isFinite(found.stars_delta_30d) ? `，30 日 +${found.stars_delta_30d}` : ''}）` : ''}`,
    `更新时间：${found.updated_at ?? '未知'}`,
    `索引内最新版本：${latestVersionOf(found) ?? '未标注'}`,
  ]
  const state = installState(found, installedLookup(args?.installed))
  if (state) {
    lines.push(`安装状态：${state.installed ? `已安装${state.installedVersion ? ` v${state.installedVersion}` : '（版本未知）'}` : '未安装'}`)
    if (state.installed && state.installedVersion && latestVersionOf(found)) {
      lines.push(`可更新：${compareVersions(state.installedVersion, latestVersionOf(found)) < 0 ? '是' : '否'}`)
    }
  }
  if (found.description) lines.push(`说明：${oneLine(found.description, 400)}`)
  if (found.category) lines.push(`分类：${found.category}`)
  if (found.installable) lines.push(`可安装性：${found.installable}`)
  if (Array.isArray(found.topics) && found.topics.length > 0) lines.push(`主题：${found.topics.join(', ')}`)
  if (found.license) lines.push(`许可证：${found.license}`)
  if (found.pkg_name) lines.push(`包名：${found.pkg_name}${found.version ? `@${found.version}` : ''}`)
  if (found.npm_pkg_name) lines.push(`npm 包：${found.npm_pkg_name}`)
  const risks = riskFlagLabels(found)
  if (risks.length > 0) lines.push(`风险标记明细：${risks.join('、')}`)
  const flags = statusFlags(found)
  if (flags.length > 0) lines.push(`状态：${flags.join(' · ')}`)
  lines.push(`安装命令建议（需你确认后自行执行）：${installHint(found)}`)
  lines.push('安装与信任判定由 AGH 宿主完成；本插件不代替宿主执行安装。')
  return lines
}

/** 技能形态提示：root_skill 为布尔值（true = 根目录 SKILL.md，单技能形态；false = 技能在子目录；null = 树被截断，未知）。 */
function skillShapeHints(repo) {
  const hints = []
  if (repo.root_skill === true) hints.push('根级 SKILL.md（单技能形态）')
  else if (repo.root_skill === false) {
    hints.push(Number.isFinite(repo.skill_min_depth) ? `技能在子目录（最小深度 ${repo.skill_min_depth}）` : '技能在子目录')
  } else if (repo.root_skill === null) hints.push('技能形态未知（仓库树被截断）')
  if (repo.has_install_script === true) hints.push('含安装脚本')
  else if (repo.has_install_script === null) hints.push('安装脚本未知')
  return hints
}

function skillsReport(args) {
  const view = snapshot('skills')
  const lookup = installedLookup(args?.installed)
  const query = normalizeQuery(args?.query)
  // 上游 /api/marketplace/skills 只保留 has_skill !== false 的条目：
  // 未探测（undefined）与含技能（true）留下，明确无技能（false）的聚合页/应用仓库剔除。
  const skillRepos = view.repos.filter((repo) => repo.has_skill !== false)
  const hits = filterRepos(skillRepos, args).filter((repo) => matches(repo, query))
  const limit = clampLimit(args?.limit)
  const offset = Number.isFinite(args?.offset) && args.offset > 0 ? Math.trunc(args.offset) : 0
  const page = sortRepos(hits, args?.sort, lookup).slice(offset, offset + limit)
  const header = `技能索引快照 ${view.generatedAt ?? '未知时间'} · 共 ${view.count} 条 · 技能仓库 ${skillRepos.length} 条 · 匹配 ${hits.length} 条 · ${rangeLabel(offset, page.length)}`
  if (page.length === 0) {
    return [header, '', query ? `没有匹配「${args.query}」的技能仓库。` : '技能索引为空。']
  }
  const lines = [header, '']
  page.forEach((repo, index) => {
    const hints = skillShapeHints(repo)
    const version = versionHint(repo, lookup)
    if (version) hints.push(version)
    const suffix = hints.length > 0 ? ` · ${hints.join(' · ')}` : ''
    lines.push(`${offset + index + 1}. ${repo.full_name ?? '(unknown)'} ★${stars(repo.stargazers_count)}${Number.isFinite(repo.stars_delta_7d) ? `（7 日 +${repo.stars_delta_7d}）` : ''}${suffix}`)
    const description = oneLine(repo.description, 140)
    if (description) lines.push(`    ${description}`)
  })
  lines.push('', '技能安装同样交给 AGH 宿主的包管理流程；先检索、再确认。')
  return lines
}

function snapshotReport() {
  const registry = snapshot('registry')
  const skills = snapshot('skills')
  return [
    '随包索引快照（离线，不含网络刷新）：',
    `- 插件仓库：${registry.count} 条，生成于 ${registry.generatedAt ?? '未知'}（来源 ${registry.source ?? '未知'}）`,
    `- 技能仓库：${skills.count} 条，生成于 ${skills.generatedAt ?? '未知'}（来源 ${skills.source ?? '未知'}）`,
    '',
    '快照是发布时的静态切片，之后新增的仓库不会出现在结果里；需要最新列表时请更新插件包。',
    '本插件只读：不写缓存、不访问网络、不执行安装。',
  ]
}

const readMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const searchParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    query: { [Kind]: 'String', [Optional]: 'Optional', type: 'string', description: '可选。关键词，按空格分词后全部命中才算匹配；可匹配仓库名、包名、说明、主题与分类。' },
    sort: { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: ['stars', 'trending', 'updated', 'name'], description: '排序：stars（默认）/trending（7 日 Star 增速，未知垫底）/updated/name。' },
    verified: { [Kind]: 'Boolean', [Optional]: 'Optional', type: 'boolean', description: '可选。true 时只保留人工验证可一键安装（market_tags 含 verified-install）的仓库。' },
    hideArchived: { [Kind]: 'Boolean', [Optional]: 'Optional', type: 'boolean', description: '可选。true 时隐藏已归档仓库。' },
    installed: { [Kind]: 'Array', [Optional]: 'Optional', type: 'array', items: { [Kind]: 'String', type: 'string' }, description: '可选。已安装包清单（如 ["some-pkg@1.2.0"]），用于标注已安装/可更新并按已安装优先排序；不传则不输出安装状态。' },
    limit: { [Kind]: 'Integer', [Optional]: 'Optional', type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: '每页条数，默认 10，上限 50。' },
    offset: { [Kind]: 'Integer', [Optional]: 'Optional', type: 'integer', minimum: 0, description: '跳过前多少条，用于分页。' },
  },
  additionalProperties: false,
}

const repoParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    repo: { [Kind]: 'String', type: 'string', description: '必填。仓库全名（owner/repo）、仓库名、包名或 npm 包名。' },
    installed: { [Kind]: 'Array', [Optional]: 'Optional', type: 'array', items: { [Kind]: 'String', type: 'string' }, description: '可选。已安装包清单（如 ["some-pkg@1.2.0"]），用于输出安装状态与可更新判定。' },
  },
  additionalProperties: false,
}

const skillsParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    query: { [Kind]: 'String', [Optional]: 'Optional', type: 'string', description: '可选。技能关键词，匹配仓库名、说明与主题。' },
    sort: { [Kind]: 'String', [Optional]: 'Optional', type: 'string', enum: ['stars', 'trending', 'updated', 'name'], description: '排序：stars（默认）/trending（7 日 Star 增速，未知垫底）/updated/name。' },
    verified: { [Kind]: 'Boolean', [Optional]: 'Optional', type: 'boolean', description: '可选。true 时只保留人工验证可一键安装（verified-install）的仓库。' },
    hideArchived: { [Kind]: 'Boolean', [Optional]: 'Optional', type: 'boolean', description: '可选。true 时隐藏已归档仓库。' },
    installed: { [Kind]: 'Array', [Optional]: 'Optional', type: 'array', items: { [Kind]: 'String', type: 'string' }, description: '可选。已安装包清单（如 ["some-pkg@1.2.0"]），用于标注已安装/可更新。' },
    limit: { [Kind]: 'Integer', [Optional]: 'Optional', type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: '每页条数，默认 10，上限 50。' },
    offset: { [Kind]: 'Integer', [Optional]: 'Optional', type: 'integer', minimum: 0, description: '跳过前多少条，用于分页。' },
  },
  additionalProperties: false,
}

const snapshotParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {},
  additionalProperties: false,
}

function wrap(report) {
  return (args) => {
    try {
      return text(report(args ?? {}))
    } catch (error) {
      if (error?.snapshot) {
        return failure([
          message(error),
          '插件包可能不完整：请重新安装或重新打包后再试。',
        ])
      }
      return failure(`市场检索失败：${message(error)}`)
    }
  }
}

function registerTool(ctx, spec, parameters) {
  ctx.tools.register({
    name: spec.name,
    description: spec.description,
    parameters,
    meta: spec.meta,
    execute: spec.execute,
  })
}

export const main = {
  name: 'agh-plugin-marketplace',
  inject: ['tools', 'skills'],
  apply(ctx) {
    let body = ''
    try {
      body = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
    } catch {
      body = ''
    }
    if (body.trim() !== '') {
      ctx.skills.register({
        name: 'marketplace-discovery',
        description: '插件市场索引的检索流程：先查快照、再看详情、最后把安装命令交给用户显式执行。',
        body,
      })
    }

    registerTool(
      ctx,
      {
        name: 'marketplace_search',
        description:
          '在随包插件索引快照里检索仓库：按关键词、Star、7 日增速、更新时间或名称排序，可按已验证/归档筛选并分页，返回仓库全名、Star 与一句话说明；给出已安装清单时标注已安装与可更新条目。只读离线。',
        meta: readMeta,
        execute: wrap(searchReport),
      },
      searchParameters,
    )

    registerTool(
      ctx,
      {
        name: 'marketplace_repo',
        description:
          '查看单个仓库的详情：Star、更新时间、分类、主题、许可证、包名、风险标记与建议的安装命令。只读离线，不执行安装。',
        meta: readMeta,
        execute: wrap(repoReport),
      },
      repoParameters,
    )

    registerTool(
      ctx,
      {
        name: 'marketplace_skills',
        description:
          '在随包技能索引快照里检索技能仓库（已剔除 has_skill 为 false 的非技能条目）：按关键词、Star 或 7 日增速排序，可按已验证/归档筛选并分页，标注技能形态（根级 SKILL.md 单技能 / 子目录合集）与是否含安装脚本。只读离线。',
        meta: readMeta,
        execute: wrap(skillsReport),
      },
      skillsParameters,
    )

    registerTool(
      ctx,
      {
        name: 'marketplace_snapshot',
        description: '报告随包索引快照的生成时间、条数与来源，用于判断检索结果的新鲜度。只读离线。',
        meta: readMeta,
        execute: wrap(snapshotReport),
      },
      snapshotParameters,
    )
  },
}
