/**
 * 批量模板编辑的规则集：类型、解析、校验与指纹。
 *
 * 规则集是脚本与 GUI 的唯一配置来源：GUI 只是它的编辑器，CLI 直接吃同一份 JSON。
 * 解析阶段「结构错即抛」（中文信息，带路径），校验阶段把业务问题聚合成数组返回。
 */
import { createHash } from 'node:crypto';

/** 六种操作 */
export type BatchAction = 'add' | 'remove' | 'set' | 'append' | 'removeParam' | 'regexReplace';

export const BATCH_ACTIONS: readonly BatchAction[] = ['add', 'remove', 'set', 'append', 'removeParam', 'regexReplace'];

/** 一条操作 */
export interface BatchOperation {
	/** 操作标识，进实例 key，必须短且稳定 */
	id: string;
	action: BatchAction;
	/** 模板名，按字面写入页面；匹配时归一 */
	template: string;
	/** `add`：参数键值对，按声明顺序写入 */
	params?: Record<string, string>;
	/** `add`：直接给一段现成 wikitext，替代 params 生成的片段 */
	raw?: string;
	/** `add`：落点 `top` / `bottom` / `after:<模板名>` */
	position?: string;
	/** 非 `add`：参数名，可写多个候选，首个命中生效 */
	param?: string | string[];
	/** `set` / `append` / `regexReplace` 的值 / `regexReplace` 的替换串 */
	value?: string;
	replace?: string;
	/** `append`：追加到现有值时的分隔符 */
	separator?: string;
	/** `regexReplace`：JS 正则源码 */
	pattern?: string;
}

/** 页面来源 */
export interface BatchSources {
	pages?: string[];
	categories?: string[];
	embeddedIn?: string[];
	excludePages?: string[];
	/** 扫描前命名空间筛选：只保留这些编号的命名空间；缺省或空数组 = 不限 */
	filterNamespaces?: number[];
	/** 扫描前分类筛选：只保留属于任一分类的页面；缺省或空数组 = 不限 */
	filterCategories?: string[];
}

/** 规则集 */
export interface BatchRuleset {
	wiki: 'zh' | 'cm';
	summary?: string;
	sources: BatchSources;
	operations: BatchOperation[];
	options: { interval: number };
}

/** 默认页间间隔，与既有模块一致 */
export const DEFAULT_INTERVAL = 1500;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** 模板名里不允许出现的字符：会破坏生成的 wikitext */
const FORBIDDEN_IN_TEMPLATE = /[{}|[\]]|\r|\n/;

/**
 * 解析规则集 JSON。
 *
 * @throws Error 结构不合法（信息含出错路径）
 */
export function parseBatchRuleset(text: string): BatchRuleset {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`规则集不是合法 JSON：${(error as Error).message}`, { cause: error });
	}
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error('规则集必须是 JSON 对象');
	}
	const record = raw as Record<string, unknown>;
	const wiki = record.wiki ?? 'zh';
	if (wiki !== 'zh' && wiki !== 'cm') {
		throw new Error(`wiki 只能是 zh 或 cm，收到 ${JSON.stringify(wiki)}`);
	}
	const operations = record.operations;
	if (!Array.isArray(operations)) {
		throw new Error('operations 必须是数组');
	}
	const options = record.options;
	const interval = options && typeof options === 'object' ? (options as Record<string, unknown>).interval : undefined;
	return {
		wiki,
		summary: typeof record.summary === 'string' ? record.summary : undefined,
		sources: parseSources(record.sources),
		operations: operations.map((item, index) => parseOperation(item, index)),
		options: {
			interval: typeof interval === 'number' && Number.isFinite(interval) && interval >= 0 ? interval : DEFAULT_INTERVAL,
		},
	};
}

/**
 * 页面来源与扫描前筛选。
 *
 * 在原对象上就地规范化并保持既有键序；未给的筛选字段不补默认值，
 * 这样旧规则集的 JSON 序列化结果与指纹都不变。
 */
function parseSources(raw: unknown): BatchSources {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const sources = { ...(raw as Record<string, unknown>) } as BatchSources;

	const filterNamespaces = (raw as Record<string, unknown>).filterNamespaces;
	if (filterNamespaces !== undefined) {
		if (!Array.isArray(filterNamespaces)) {
			throw new Error('sources.filterNamespaces 必须是命名空间编号数组（非负整数）');
		}
		const normalized: number[] = [];
		for (const value of filterNamespaces) {
			if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
				throw new Error('sources.filterNamespaces 必须是命名空间编号数组（非负整数）');
			}
			if (!normalized.includes(value)) normalized.push(value);
		}
		if (normalized.length === 0) delete sources.filterNamespaces;
		else sources.filterNamespaces = normalized;
	}

	const filterCategories = (raw as Record<string, unknown>).filterCategories;
	if (filterCategories !== undefined) {
		if (!Array.isArray(filterCategories)) {
			throw new Error('sources.filterCategories 必须是字符串数组');
		}
		const normalized: string[] = [];
		for (const value of filterCategories) {
			if (typeof value !== 'string') {
				throw new Error('sources.filterCategories 必须是字符串数组');
			}
			const trimmed = value.trim();
			if (trimmed !== '' && !normalized.includes(trimmed)) normalized.push(trimmed);
		}
		if (normalized.length === 0) delete sources.filterCategories;
		else sources.filterCategories = normalized;
	}

	return sources;
}

function parseOperation(item: unknown, index: number): BatchOperation {
	const path = `operations[${index}]`;
	if (item === null || typeof item !== 'object' || Array.isArray(item)) {
		throw new Error(`${path} 必须是对象`);
	}
	const record = item as Record<string, unknown>;
	const id = record.id;
	const action = record.action;
	const template = record.template;
	if (typeof id !== 'string' || id.trim() === '') throw new Error(`${path}.id 必须是非空字符串`);
	if (typeof action !== 'string' || !BATCH_ACTIONS.includes(action as BatchAction)) {
		throw new Error(`${path}.action 必须是 ${BATCH_ACTIONS.join(' / ')} 之一`);
	}
	if (typeof template !== 'string' || template.trim() === '') throw new Error(`${path}.template 必须是非空字符串`);

	const operation: BatchOperation = {
		id: id.trim(),
		action: action as BatchAction,
		template,
	};

	if (action === 'add') {
		if (record.raw !== undefined) {
			if (typeof record.raw !== 'string' || record.raw.trim() === '') throw new Error(`${path}.raw 必须是非空字符串`);
			operation.raw = record.raw;
		}
		if (record.params !== undefined) {
			const params = record.params;
			if (params === null || typeof params !== 'object' || Array.isArray(params)) {
				throw new Error(`${path}.params 必须是对象`);
			}
			const normalized: Record<string, string> = {};
			for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
				if (key.trim() === '') throw new Error(`${path}.params 存在空参数名`);
				if (typeof value !== 'string') throw new Error(`${path}.params.${key} 必须是字符串`);
				normalized[key] = value;
			}
			operation.params = normalized;
		}
		if (record.position !== undefined) {
			if (typeof record.position !== 'string' || record.position.trim() === '') {
				throw new Error(`${path}.position 必须是非空字符串`);
			}
			operation.position = record.position.trim();
		}
		return operation;
	}

	// 非 add：参数名必填（`remove` 整模板删除时不需要）
	if (action === 'remove') return operation;
	const param = record.param;
	if (typeof param === 'string') {
		if (param.trim() === '') throw new Error(`${path}.param 不能为空`);
		operation.param = param;
	} else if (Array.isArray(param)) {
		const candidates = param.map((value) => (typeof value === 'string' ? value.trim() : ''));
		if (candidates.length === 0 || candidates.some((value) => value === '')) {
			throw new Error(`${path}.param 必须是由非空字符串组成的非空数组`);
		}
		operation.param = candidates;
	} else {
		throw new Error(`${path}.param 必填（字符串或字符串数组）`);
	}

	if (action === 'set' || action === 'append') {
		if (typeof record.value !== 'string') throw new Error(`${path}.value 必须是字符串`);
		operation.value = record.value;
	}
	if (action === 'append' && record.separator !== undefined) {
		if (typeof record.separator !== 'string') throw new Error(`${path}.separator 必须是字符串`);
		operation.separator = record.separator;
	}
	if (action === 'regexReplace') {
		if (typeof record.pattern !== 'string' || record.pattern === '') throw new Error(`${path}.pattern 必须是非空字符串`);
		if (typeof record.replace !== 'string') throw new Error(`${path}.replace 必须是字符串`);
		operation.pattern = record.pattern;
		operation.replace = record.replace;
	}
	return operation;
}

/**
 * 业务层校验：把问题聚合成数组，空数组表示通过。
 */
export function validateBatchRuleset(ruleset: BatchRuleset): string[] {
	const issues: string[] = [];
	const ids = new Set<string>();

	if (ruleset.operations.length === 0) {
		issues.push('operations 不能为空');
	}

	ruleset.operations.forEach((operation, index) => {
		const path = `operations[${index}]`;
		if (!ID_PATTERN.test(operation.id)) {
			issues.push(`${path}.id 只能由字母、数字、下划线、连字符组成，长度 1–32`);
		}
		if (ids.has(operation.id)) {
			issues.push(`${path}.id 与前面的操作重复：${operation.id}`);
		}
		ids.add(operation.id);

		if (FORBIDDEN_IN_TEMPLATE.test(operation.template)) {
			issues.push(`${path}.template 不能包含花括号、方括号、竖线或换行`);
		}
		if (normalizeForCompare(operation.template) === '') {
			issues.push(`${path}.template 归一后为空`);
		}

		if (operation.action === 'add') {
			if (operation.position !== undefined) {
				const position = operation.position;
				const valid = position === 'top' || position === 'bottom' || /^after:.+$/.test(position);
				if (!valid) issues.push(`${path}.position 只能是 top / bottom / after:<模板名>`);
			}
			if (operation.raw === undefined && (operation.params === undefined || Object.keys(operation.params).length === 0)) {
				issues.push(`${path}.params 与 raw 至少给一个`);
			}
			if (operation.params) {
				for (const [key, value] of Object.entries(operation.params)) {
					if (/[=|{}]/.test(key)) issues.push(`${path}.params 的参数名不允许包含 = | { }：${key}`);
					if (/[\r\n]/.test(key)) issues.push(`${path}.params 的参数名不允许换行：${key}`);
					void value;
				}
			}
			if (operation.raw !== undefined && !/\{\{/.test(operation.raw)) {
				issues.push(`${path}.raw 必须是一段模板调用（至少含 {{ ）`);
			}
			return;
		}

		for (const candidate of paramCandidates(operation)) {
			if (/[=|{}]/.test(candidate)) issues.push(`${path}.param 的参数名不允许包含 = | { }：${candidate}`);
		}

		if (operation.action === 'regexReplace' && operation.pattern !== undefined) {
			try {
				new RegExp(operation.pattern);
			} catch (error) {
				issues.push(`${path}.pattern 不是合法正则：${(error as Error).message}`);
			}
		}
	});

	// add 规则内部冲突：同一页面对同一模板重复插入同一段文本
	const addKeys = new Set<string>();
	for (const operation of ruleset.operations) {
		if (operation.action !== 'add') continue;
		const key = `${operation.template}\u0000${operation.raw ?? JSON.stringify(operation.params ?? {})}`;
		if (addKeys.has(key)) {
			issues.push(`操作 ${operation.id} 与另一条 add 规则插入完全相同的内容，会在同一页重复出现`);
		}
		addKeys.add(key);
	}

	const source = ruleset.sources;
	const hasSource =
		(source.pages?.length ?? 0) + (source.categories?.length ?? 0) + (source.embeddedIn?.length ?? 0) > 0;
	if (!hasSource) {
		issues.push('sources 至少要有一个来源（pages / categories / embeddedIn）');
	}

	return issues;
}

/** 参数名候选列表（统一成数组） */
export function paramCandidates(operation: BatchOperation): string[] {
	const param = operation.param;
	if (param === undefined) return [];
	return Array.isArray(param) ? param : [param];
}

/** 规则集载荷（不含展开后的页面清单），字段顺序固定以保持指纹稳定 */
function rulesetPayload(ruleset: BatchRuleset): Pick<BatchRuleset, 'wiki' | 'sources' | 'operations' | 'options'> {
	return {
		wiki: ruleset.wiki,
		sources: ruleset.sources,
		operations: ruleset.operations,
		options: ruleset.options,
	};
}

/**
 * 规则集自身（不含展开后的页面清单）的指纹。
 *
 * 选中清单用它判断「扫描后规则集或来源配置有没有被改过」；页面来源在扫描与执行之间
 * 发生成员变化（如嵌入模板的页面增删）不应让选中清单失效，否则动态来源几乎无法执行。
 */
export function rulesetHash(ruleset: BatchRuleset): string {
	return createHash('sha1').update(JSON.stringify(rulesetPayload(ruleset))).digest('hex');
}

/** 规则集 + 展开后的页面清单的指纹，用于扫描文件名、断点、旧版选中清单校验 */
export function rulesetFingerprint(ruleset: BatchRuleset, titles: readonly string[]): string {
	const payload = JSON.stringify({
		...rulesetPayload(ruleset),
		titles: [...new Set(titles)].sort(),
	});
	return createHash('sha1').update(payload).digest('hex');
}

/** 缺省编辑摘要：列出操作涉及的模板 */
export function defaultSummary(ruleset: BatchRuleset): string {
	const names = [...new Set(ruleset.operations.map((operation) => operation.template))];
	return `批量模板编辑：${names.join('、')}`;
}

function normalizeForCompare(name: string): string {
	return name.replace(/[\s_]+/g, ' ').trim();
}
