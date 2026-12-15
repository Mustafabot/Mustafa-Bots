/**
 * 批量模板编辑：扫描 → 勾选 → 执行。
 *
 * 用法：
 *   npx tsx src/template/BatchTemplate.ts <配置页标题> [--config-file <本地 JSON>]
 *   npx tsx src/template/BatchTemplate.ts --config-file rules.json --scan-only
 *   npx tsx src/template/BatchTemplate.ts --config-file rules.json --instances selection.json
 *
 * 三种运行方式：
 * - 只给规则集：全量执行（命令行手工用，不做勾选）；
 * - `--scan-only`：只扫描，结果落 data/gui/scans/tmpl_<wiki>_<指纹12>.json；
 * - `--instances`：只执行选中清单里的实例/页。
 *
 * 规则集的 `sources.filterNamespaces` / `sources.filterCategories` 会在抓取正文前
 * 先筛掉不符合的页面（命名空间按标题前缀识别，分类只展开直属成员）。
 */
import process from 'process';
import { readFileSync } from 'node:fs';
import config from '../config.js';
import clientLogin from '../clientlogin.js';
import { createEmitter } from '../core/progress.js';
import type { MediaWikiApi } from 'wiki-saikou';
import { fetchCategoryMembers } from '../replace/categoryMembers.js';
import { createCmApi, createZhApi } from '../utils/createApi.js';
import {
	checkModerationQueued,
	checkModerationQueuedError,
	extractApiError,
	isAbuseFilterError,
	isPermissionDeniedError,
} from '../utils/retry.js';
import { matchTemplateName } from '../utils/templateName.js';
import {
	defaultSummary,
	parseBatchRuleset,
	rulesetFingerprint,
	rulesetHash,
	validateBatchRuleset,
	type BatchRuleset,
} from './batchRules.js';
import { applyOperations, collectTemplateNames, additionKey, instanceKey } from './batchTransform.js';
import { checkpointPath, loadCheckpoint, saveCheckpoint } from './checkpoint.js';
import { SCAN_DIR, writeScanResult, type NearMiss, type PageScan, type ScanResult } from './scanFormat.js';
import {
	buildNamespaceIndex,
	filterTitles,
	namespaceIdOfTitle,
	normalizeCategoryTitle,
	type SiteinfoNamespace,
	type SiteinfoNamespaceAlias,
} from './sourceFilter.js';

const USAGE = `批量模板编辑

用法：
  npx tsx src/template/BatchTemplate.ts [<配置页标题>] [--config-file <本地 JSON>]
      [--scan-only | --instances <选中清单 JSON>]
      [--wiki zh|cm] [--interval 1500] [--limit 0] [--reset] [--dry-run] [--quiet]

说明：
  位置参数 <配置页标题>  规则集所在页面；与 --config-file 同给时配置取自文件，标题只作断点标识
  --scan-only           只扫描，结果落 data/gui/scans/，供界面勾选
  --instances           只执行选中清单里的实例/页
  --reset               丢弃断点重跑
  --dry-run             空跑，照发 edit 事件但不提交
  规则集可写 sources.filterNamespaces（命名空间编号数组）与 sources.filterCategories
  （分类名数组），在抓取正文前先行筛选页面。
`;

interface CliArgs {
	configPage: string;
	configFile?: string;
	wiki?: 'zh' | 'cm';
	scanOnly: boolean;
	instances?: string;
	interval?: number;
	limit: number;
	reset: boolean;
	dryRun: boolean;
	verbose: boolean;
	progressJson: boolean;
}

/** 选中清单 */
interface SelectionFile {
	version: 1;
	wiki: string;
	scanFile?: string;
	fingerprint: string;
	/** 规则集自身指纹（不含展开后的页面清单）；有它时执行阶段不再要求来源展开结果不变 */
	rulesetHash?: string;
	items: Array<{ page: string; kind: 'instance' | 'addition'; opId: string; occurrence?: number; fingerprint?: string }>;
}

interface PageContent {
	revid: number;
	content: string;
	missing?: boolean;
}

const WIKI_LABEL: Record<'zh' | 'cm', string> = { zh: '萌娘百科', cm: '共享站' };
const BATCH_SIZE = 50;

/** 权限不足：整批终止 */
class FatalError extends Error {}

function parseArgs(argv: string[]): CliArgs | null {
	const args: CliArgs = { configPage: '', scanOnly: false, limit: 0, reset: false, dryRun: false, verbose: true, progressJson: false };
	for (let index = 0; index < argv.length; index++) {
		const raw = argv[index]!;
		if (!raw.startsWith('-')) {
			if (args.configPage === '') args.configPage = raw;
			continue;
		}
		const [flag, inline] = raw.includes('=') ? (raw.split(/=(.*)/s) as [string, string]) : [raw, undefined];
		const next = (): string | undefined => {
			if (inline !== undefined) return inline;
			const value = argv[index + 1];
			if (value === undefined || value.startsWith('--')) return undefined;
			index++;
			return value;
		};
		switch (flag) {
			case '--config-file':
				args.configFile = next();
				break;
			case '--instances':
				args.instances = next();
				break;
			case '--wiki': {
				const value = next();
				if (value === 'zh' || value === 'cm') args.wiki = value;
				break;
			}
			case '--interval': {
				const value = Number(next());
				if (Number.isFinite(value) && value >= 0) args.interval = value;
				break;
			}
			case '--limit': {
				const value = Number(next());
				if (Number.isFinite(value) && value >= 0) args.limit = Math.floor(value);
				break;
			}
			case '--scan-only':
				args.scanOnly = true;
				break;
			case '--reset':
				args.reset = true;
				break;
			case '--dry-run':
				args.dryRun = true;
				break;
			case '--quiet':
				args.verbose = false;
				break;
			case '--progress-json':
				args.progressJson = true;
				break;
			default:
				break;
		}
	}
	if (args.configFile === undefined && args.configPage === '') return null;
	if (args.scanOnly && args.instances !== undefined) return null;
	return args;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const args = parseArgs(argv);
	if (args === null) {
		console.log(USAGE);
		process.exit(1);
	}
	const emit = createEmitter(args.progressJson);
	const log = (message: string): void => {
		if (args.verbose) console.log(message);
	};

	// 1) 读规则集
	let ruleset: BatchRuleset;
	try {
		const text = await loadRulesetText(args);
		ruleset = parseBatchRuleset(text);
	} catch (error) {
		console.error(`读取规则集失败：${(error as Error).message}`);
		process.exit(1);
	}
	const issues = validateBatchRuleset(ruleset);
	if (issues.length > 0) {
		console.error(`规则集校验失败：\n- ${issues.join('\n- ')}`);
		process.exit(1);
	}

	const wiki = args.wiki ?? ruleset.wiki;
	const api = wiki === 'zh' ? createZhApi() : createCmApi();
	try {
		const bot = config[wiki].bot;
		if (!bot.clientUsername || !bot.clientPassword) throw new Error(`缺少 ${wiki} 站的机器人凭据`);
		await clientLogin(api, bot.clientUsername, bot.clientPassword, config[wiki].api, false);
	} catch (error) {
		console.error(`登录失败：${(error as Error).message}`);
		process.exit(1);
	}

	emit({ type: 'start', task: `批量模板编辑（${WIKI_LABEL[wiki]}）` });
	emit({ type: 'phase', name: '收集页面' });
	const rulesetForHash = { ...ruleset, wiki };
	const currentRulesetHash = rulesetHash(rulesetForHash);
	let titles: string[];
	let fingerprint: string;
	let selection: Map<string, Map<string, string>> | undefined;

	if (args.instances !== undefined) {
		const file = readSelectionFile(args.instances);
		selection = selectionMap(file);
		if (file.rulesetHash !== undefined) {
			// 新选中清单：只校验规则集/来源配置没变，页面来源在扫描后的成员增删不影响执行
			if (file.rulesetHash !== currentRulesetHash) {
				throw new Error('选中清单使用的规则集或页面来源已变更（规则集指纹不匹配），请重新扫描后再选');
			}
			titles = [...selection.keys()];
			if (args.limit > 0) titles = titles.slice(0, args.limit);
			fingerprint = rulesetFingerprint(rulesetForHash, titles);
			const message = `按选中清单执行 ${titles.length} 页（不展开页面来源）`;
			log(message);
			emit({ type: 'log', level: 'info', message });
		} else {
			// 旧选中清单没有规则集指纹：保留旧行为，用当前来源展开后的页面清单整体校验
			titles = await resolveTitles(api, ruleset.sources, { log, emit });
			if (args.limit > 0) titles = titles.slice(0, args.limit);
			fingerprint = rulesetFingerprint(rulesetForHash, titles);
			if (file.fingerprint !== fingerprint) {
				throw new Error('选中清单与当前规则集/页面清单不一致（指纹不匹配），请重新扫描后再选');
			}
		}
	} else {
		titles = await resolveTitles(api, ruleset.sources, { log, emit });
		if (args.limit > 0) titles = titles.slice(0, args.limit);
		log(`待处理页面 ${titles.length} 个`);
		if (titles.length === 0) {
			emit({ type: 'done', summary: { scanned: 0, hits: 0 } });
			return;
		}
		fingerprint = rulesetFingerprint(rulesetForHash, titles);
	}
	const interval = args.interval ?? ruleset.options.interval;

	if (args.scanOnly) {
		await runScan({ api, wiki, ruleset, titles, fingerprint, emit, log });
		return;
	}
	await runExecute({ api, wiki, ruleset, titles, fingerprint, interval, args, emit, log, dryRun: args.dryRun, selection });
}

async function loadRulesetText(args: CliArgs): Promise<string> {
	if (args.configFile !== undefined) return readFileSync(args.configFile, 'utf8');
	const api = args.wiki === 'cm' ? createCmApi() : createZhApi();
	const bot = config[args.wiki ?? 'zh'].bot;
	if (bot.clientUsername && bot.clientPassword) {
		await clientLogin(api, bot.clientUsername, bot.clientPassword, config[args.wiki ?? 'zh'].api, false);
	}
	const page = await readPage(api, args.configPage);
	if (page?.missing) throw new Error(`配置页不存在：${args.configPage}`);
	if (!page) throw new Error(`取不到配置页：${args.configPage}`);
	return page.content;
}

interface ResolveHooks {
	log: (message: string) => void;
	emit: ReturnType<typeof createEmitter>;
}

/** 解析页面来源：三个来源并集，扣掉排除清单，再按命名空间 / 分类筛选（都在扫描前） */
async function resolveTitles(api: MediaWikiApi, sources: BatchRuleset['sources'], hooks: ResolveHooks): Promise<string[]> {
	const titles = new Set<string>();
	for (const title of sources.pages ?? []) {
		const trimmed = title.trim();
		if (trimmed !== '') titles.add(trimmed);
	}
	// 来源分类与筛选分类可能指向同一个分类，成员只抓一次
	const categoryCache = new Map<string, string[]>();
	const loadCategory = async (raw: string): Promise<string[] | null> => {
		const normalized = normalizeCategoryTitle(raw);
		if (normalized === '') return null;
		const cached = categoryCache.get(normalized);
		if (cached !== undefined) return cached;
		const members = await fetchCategoryMembers(api, normalized);
		categoryCache.set(normalized, members);
		return members;
	};
	for (const category of sources.categories ?? []) {
		const members = await loadCategory(category);
		if (members === null) continue;
		for (const member of members) titles.add(member);
	}
	for (const template of sources.embeddedIn ?? []) {
		for (const member of await fetchEmbeddedIn(api, template)) titles.add(member);
	}
	const collected = titles.size;
	for (const title of sources.excludePages ?? []) titles.delete(title.trim());
	const stages = [`来源去重后 ${collected} 页`];
	if (titles.size !== collected) stages.push(`排除后 ${titles.size} 页`);

	let result = [...titles];
	const filterNamespaces = sources.filterNamespaces;
	if (filterNamespaces !== undefined && filterNamespaces.length > 0) {
		const { index, ids } = await fetchNamespaceIndex(api);
		for (const id of filterNamespaces) {
			if (!ids.has(id)) {
				hooks.emit({ type: 'log', level: 'warn', message: `命名空间筛选：站点没有编号为 ${id} 的命名空间` });
			}
		}
		result = filterTitles(result, {
			namespaces: {
				allowed: new Set(filterNamespaces),
				idOf: (title) => namespaceIdOfTitle(title, index),
			},
		});
		stages.push(`命名空间筛选后 ${result.length} 页`);
	}

	const filterCategories = sources.filterCategories;
	if (filterCategories !== undefined && filterCategories.length > 0) {
		const members = new Set<string>();
		for (const category of filterCategories) {
			const normalized = normalizeCategoryTitle(category);
			if (normalized === '') continue;
			const list = (await loadCategory(normalized)) ?? [];
			if (list.length === 0) {
				hooks.emit({ type: 'log', level: 'warn', message: `分类筛选 ${normalized} 没有成员` });
			}
			for (const member of list) members.add(member);
		}
		result = filterTitles(result, { categoryMembers: members });
		stages.push(`分类筛选后 ${result.length} 页`);
	}

	const summary = `页面收集：${stages.join(' → ')}`;
	hooks.log(summary);
	hooks.emit({ type: 'log', level: 'info', message: summary });
	return result;
}

interface NamespaceIndex {
	index: Map<string, number>;
	/** 本站存在的命名空间编号，用于提示配置里写错的编号 */
	ids: Set<number>;
}

/** 取 siteinfo 的命名空间名与别名，供按标题前缀识别命名空间 */
async function fetchNamespaceIndex(api: MediaWikiApi): Promise<NamespaceIndex> {
	const { data } = (await api.post({
		action: 'query',
		format: 'json',
		formatversion: '2',
		meta: 'siteinfo',
		siprop: 'namespaces|namespacealiases',
	})) as { data: any };
	const namespaceMap = (data?.query?.namespaces ?? {}) as Record<string, SiteinfoNamespace>;
	const namespaces = Object.values(namespaceMap);
	const aliases = (data?.query?.namespacealiases ?? []) as SiteinfoNamespaceAlias[];
	return {
		index: buildNamespaceIndex(namespaces, aliases),
		ids: new Set(namespaces.map((item) => item.id)),
	};
}

async function fetchEmbeddedIn(api: MediaWikiApi, template: string): Promise<string[]> {
	const title = /:/.test(template) ? template : `Template:${template}`;
	const result: string[] = [];
	let eicontinue: string | undefined;
	do {
		const { data } = (await api.post({
			action: 'query',
			format: 'json',
			formatversion: '2',
			list: 'embeddedin',
			eititle: title,
			eifilterredir: 'nonredirects',
			eilimit: 'max',
			...(eicontinue === undefined ? {} : { eicontinue }),
		})) as { data: any };
		for (const item of (data?.query?.embeddedin ?? []) as Array<{ title?: string }>) {
			if (item.title) result.push(item.title);
		}
		eicontinue = data?.continue?.eicontinue;
	} while (eicontinue !== undefined);
	return result;
}

/** 批量取正文（扫描用；每批 50 页） */
async function fetchPages(api: MediaWikiApi, titles: string[]): Promise<Map<string, PageContent>> {
	const map = new Map<string, PageContent>();
	for (let offset = 0; offset < titles.length; offset += BATCH_SIZE) {
		const batch = titles.slice(offset, offset + BATCH_SIZE);
		const { data } = (await api.post({
			action: 'query',
			format: 'json',
			formatversion: '2',
			prop: 'revisions',
			rvprop: 'content|ids',
			rvslots: 'main',
			titles: batch.join('|'),
		})) as { data: any };
		for (const page of (data?.query?.pages ?? []) as any[]) {
			if (page.missing) continue;
			const revision = page.revisions?.[0];
			map.set(String(page.title), {
				revid: revision?.revid ?? 0,
				content: revision?.slots?.main?.content ?? '',
			});
		}
	}
	return map;
}

/** 单页取正文（执行用，保证拿到的是提交前的版本） */
async function readPage(api: MediaWikiApi, title: string): Promise<PageContent | null> {
	const { data } = (await api.post({
		action: 'query',
		format: 'json',
		formatversion: '2',
		prop: 'revisions',
		rvprop: 'content|ids',
		rvslots: 'main',
		titles: title,
	})) as { data: any };
	const page = (data?.query?.pages ?? [])[0];
	if (!page) return null;
	if (page.missing) return { revid: 0, content: '', missing: true };
	const revision = page.revisions?.[0];
	return { revid: revision?.revid ?? 0, content: revision?.slots?.main?.content ?? '' };
}

interface ScanContext {
	api: MediaWikiApi;
	wiki: 'zh' | 'cm';
	ruleset: BatchRuleset;
	titles: string[];
	fingerprint: string;
	emit: ReturnType<typeof createEmitter>;
	log: (message: string) => void;
}

async function runScan(context: ScanContext): Promise<void> {
	const { api, wiki, ruleset, titles, fingerprint, emit, log } = context;
	emit({ type: 'phase', name: '扫描' });
	const pages: PageScan[] = [];
	let scanned = 0;
	for (let offset = 0; offset < titles.length; offset += BATCH_SIZE) {
		const batch = titles.slice(offset, offset + BATCH_SIZE);
		const contents = await fetchPages(api, batch);
		for (const title of batch) {
			scanned++;
			const page = contents.get(title);
			if (page === undefined) {
				emit({ type: 'log', level: 'warn', message: `${title}：页面不存在，跳过` });
				continue;
			}
			const result = applyOperations(page.content, ruleset);
			if (result.invalid !== undefined) {
				emit({ type: 'log', level: 'error', message: `${title}：${result.invalid}` });
				continue;
			}
			if (result.instances.length === 0 && result.additions.length === 0) {
				continue;
			}
			const nearMisses = findNearMisses(page.content, ruleset);
			pages.push({
				title,
				revid: page.revid,
				instances: result.instances,
				additions: result.additions,
				misses: result.misses,
				nearMisses,
			});
			emit({ type: 'hit', title });
		}
		emit({ type: 'progress', done: Math.min(offset + BATCH_SIZE, titles.length), total: titles.length, message: '扫描' });
	}

	const result: ScanResult = { version: 1, wiki, fingerprint, createdAt: Date.now(), ruleset, scanned, pages };
	const fileName = writeScanResult(SCAN_DIR, result);
	const hits = pages.reduce((sum, page) => sum + page.instances.length + page.additions.length, 0);
	log(`扫描完成：${pages.length} 页有命中，共 ${hits} 处，结果 ${fileName}`);
	emit({ type: 'done', summary: { scanned, hits }, resultFile: fileName });
}

/** 近失配：页面里出现、但没有任何规则精确命中的模板名，与某条规则名仅非首字母大小写不同 */
function findNearMisses(wikitext: string, ruleset: BatchRuleset): NearMiss[] {
	const names = collectTemplateNames(wikitext);
	const exact = new Set(ruleset.operations.map((operation) => matchTemplateName(operation.template)));
	const result: NearMiss[] = [];
	const seen = new Set<string>();
	for (const name of names) {
		if (exact.has(name) || seen.has(name)) continue;
		const lowered = name.toLowerCase();
		const operation = ruleset.operations.find((item) => matchTemplateName(item.template).toLowerCase() === lowered);
		if (operation === undefined) continue;
		seen.add(name);
		result.push({ template: name, opId: operation.id });
	}
	return result;
}

interface ExecuteContext extends ScanContext {
	interval: number;
	args: CliArgs;
	dryRun: boolean;
	/** 已读入并校验过的选中清单（page → key → 扫描时的实例指纹）；全量执行时为 undefined */
	selection?: Map<string, Map<string, string>>;
}

async function runExecute(context: ExecuteContext): Promise<void> {
	const { api, wiki, ruleset, titles, fingerprint, emit, log, interval, args, dryRun, selection } = context;
	const path = checkpointPath('data/checkpoint', wiki, fingerprint);
	const checkpoint = args.reset ? { version: 1 as const, fingerprint, done: [] } : loadCheckpoint(path, fingerprint);
	const done = new Set(checkpoint.done);
	const summary = { changed: 0, skipped: 0, misses: 0, drifted: 0, conflicts: 0, failed: 0 };
	const summaryText = ruleset.summary ?? defaultSummary(ruleset);

	emit({ type: 'phase', name: '执行' });
	for (let index = 0; index < titles.length; index++) {
		const title = titles[index]!;
		if (done.has(title)) {
			summary.skipped++;
			continue;
		}
		const page = await readPage(api, title);
		if (page === null || page.missing) {
			summary.skipped++;
			emit({ type: 'log', level: 'warn', message: `${title}：页面不存在，跳过` });
			continue;
		}
		const pageMap = selection?.get(title);
		if (selection !== undefined && pageMap === undefined) {
			summary.skipped++;
			continue;
		}
		const keys = pageMap === undefined ? undefined : new Set(pageMap.keys());
		// 只把真带指纹的条目交给执行层做漂移校验；手工清单/老清单退回按序号定位
		const expect = pageMap === undefined ? undefined : new Map([...pageMap].filter(([, value]) => value !== ''));
		const result = applyOperations(page.content, ruleset, { selection: keys, expect });
		const drifted = result.misses.filter((miss) => miss.reason === 'instance-drift').length;
		summary.drifted += drifted;
		summary.misses += result.misses.length - drifted;
		if (drifted > 0) {
			emit({ type: 'log', level: 'warn', message: `${title}：${drifted} 处实例与扫描时不一致，已跳过` });
		}
		if (result.invalid !== undefined) {
			summary.failed++;
			emit({ type: 'edit', title, status: 'failed', oldRevid: page.revid, newRevid: null, message: result.invalid });
			continue;
		}
		if (!result.changed) {
			// 只因为漂移而没改成的不再重复计「跳过」，否则摘要里两个数都涨，看不出真正原因
			if (drifted === 0) summary.skipped++;
			continue;
		}

		if (dryRun) {
			summary.changed++;
			emit({ type: 'edit', title, status: 'changed', oldRevid: page.revid, newRevid: null, message: `[DRY-RUN] ${result.instances.length + result.additions.length} 处` });
		} else {
			const outcome = await editPage(api, title, result.text, summaryText, page.revid);
			if (!outcome.ok) {
				if (outcome.reason === 'conflict') {
					summary.conflicts++;
					emit({ type: 'edit', title, status: 'skipped', oldRevid: page.revid, newRevid: null, message: '版本冲突，跳过' });
				} else {
					summary.failed++;
					emit({ type: 'edit', title, status: 'failed', oldRevid: page.revid, newRevid: null, message: outcome.message });
				}
				continue;
			}
			summary.changed++;
			done.add(title);
			saveCheckpoint(path, { version: 1, fingerprint, done: [...done] });
			emit({ type: 'edit', title, status: 'changed', oldRevid: page.revid, newRevid: outcome.newRevid ?? null });
		}

		if (interval > 0 && index < titles.length - 1) await sleep(interval);
		emit({ type: 'progress', done: index + 1, total: titles.length, message: '执行' });
	}

	log(`完成：修改 ${summary.changed}、跳过 ${summary.skipped}、未命中 ${summary.misses}、漂移 ${summary.drifted}、冲突 ${summary.conflicts}、失败 ${summary.failed}`);
	emit({ type: 'done', summary });
}

/** 读选中清单文件并做形状校验 */
function readSelectionFile(file: string): SelectionFile {
	const parsed = JSON.parse(readFileSync(file, 'utf8')) as SelectionFile;
	if (parsed.version !== 1 || !Array.isArray(parsed.items)) throw new Error('选中清单格式不对');
	if (parsed.items.length === 0) throw new Error('选中清单里没有可执行的条目');
	return parsed;
}

/** 选中清单 → page → (key → 扫描时的实例指纹) */
function selectionMap(parsed: SelectionFile): Map<string, Map<string, string>> {
	const map = new Map<string, Map<string, string>>();
	for (const item of parsed.items) {
		const key = item.kind === 'addition' ? additionKey(item.opId) : instanceKey(item.opId, Number(item.occurrence ?? 0));
		const pageMap = map.get(item.page) ?? new Map<string, string>();
		// 只记「扫描时那个实例长什么样」；add 类条目没有指纹，也就无从校验
		if (typeof item.fingerprint === 'string' && item.fingerprint !== '') pageMap.set(key, item.fingerprint);
		else pageMap.set(key, '');
		map.set(item.page, pageMap);
	}
	return map;
}

interface EditOutcome {
	ok: boolean;
	newRevid?: number | null;
	reason?: 'conflict' | 'api' | 'abusefilter';
	message?: string;
}
async function editPage(api: MediaWikiApi, title: string, text: string, summary: string, baseRevid: number): Promise<EditOutcome> {
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const { data } = (await api.postWithEditToken({
				action: 'edit',
				format: 'json',
				formatversion: '2',
				title,
				text,
				summary,
				baserevid: baseRevid,
				nocreate: 1,
				bot: true,
				minor: true,
				tags: 'Bot',
				watchlist: 'nochange',
			})) as { data: any };
			const error = extractApiError(data);
			if (error !== null) {
				if (checkModerationQueued(data) || checkModerationQueuedError(new Error(`${error.code}: ${error.info}`))) {
					return { ok: true, newRevid: null };
				}
				if (error.code === 'editconflict' || error.code === 'articleexists') {
					return { ok: false, reason: 'conflict', message: error.info };
				}
				return { ok: false, reason: 'api', message: `${error.code}: ${error.info}` };
			}
			if (data?.edit?.result !== 'Success') {
				if (checkModerationQueued(data)) return { ok: true, newRevid: null };
				return { ok: false, reason: 'api', message: JSON.stringify(data?.edit ?? {}) };
			}
			return { ok: true, newRevid: data.edit.newrevid ?? null };
		} catch (error) {
			const err = error as Error;
			if (checkModerationQueuedError(err)) return { ok: true, newRevid: null };
			if (isPermissionDeniedError(err)) throw new FatalError(err.message);
			if (isAbuseFilterError(err)) {
				if (attempt === 1) {
					await sleep(2000);
					continue;
				}
				return { ok: false, reason: 'abusefilter', message: err.message };
			}
			return { ok: false, reason: 'api', message: err.message };
		}
	}
	return { ok: false, reason: 'api', message: '滥用过滤器连续拦截' };
}

main().catch((error) => {
	if (error instanceof FatalError) {
		console.error(`权限不足，终止：${error.message}`);
		process.exit(1);
	}
	console.error(`运行失败：${(error as Error).message}`);
	process.exit(1);
});
