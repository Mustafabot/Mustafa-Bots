// 模板批处理的表单 ↔ 规则集 JSON。
//
// 规则集的权威形状在 src/template/batchRules.ts；这里镜像一份可编辑的表单模型，
// 编码结果必须与那边的 parseBatchRuleset 完全对得上，否则脚本会在校验阶段拒绝。
// 表单层故意宽松（能读回半成品），运行前由 validateTemplateRulesetForm 一次拦干净。
import type { BatchAction } from './types';

/** 操作下拉选项 */
export const ACTION_OPTIONS: ReadonlyArray<{ value: BatchAction; label: string }> = [
	{ value: 'add', label: '新增模板' },
	{ value: 'remove', label: '删除模板' },
	{ value: 'set', label: '设置参数' },
	{ value: 'append', label: '追加参数值' },
	{ value: 'removeParam', label: '删除参数' },
	{ value: 'regexReplace', label: '正则改参数值' },
];

/** 落点下拉选项：after 另有一个目标模板输入框 */
export const POSITION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
	{ value: 'top', label: '页首' },
	{ value: 'bottom', label: '页尾（分类与语言链接之前）' },
	{ value: 'after', label: '紧跟指定模板之后' },
];

/** 表单里的一条操作 */
export interface TemplateOperationForm {
	id: string;
	action: BatchAction;
	template: string;
	/** `add`：每行 `键=值` */
	paramsText: string;
	/** `add`：直接给一段 wikitext，替代 paramsText */
	raw: string;
	/** `add`：`top` / `bottom` / `after` */
	position: string;
	/** `add` 且 position 为 after 时的目标模板名 */
	afterTemplate: string;
	/** 非 add：参数名，逗号分隔表示多候选 */
	paramText: string;
	value: string;
	separator: string;
	pattern: string;
	replace: string;
}

/** 整个规则集的表单 */
export interface TemplateRulesetForm {
	wiki: 'zh' | 'cm';
	summary: string;
	interval: number;
	/** 显式页面，一行一个 */
	pages: string;
	categories: string;
	embeddedIn: string;
	excludePages: string;
	/** 扫描前命名空间筛选：勾选的命名空间编号；空数组 = 不限 */
	filterNamespaces: number[];
	/** 扫描前分类筛选：一行一个分类名；空串 = 不限 */
	filterCategories: string;
	operations: TemplateOperationForm[];
}

/** 新建一条操作 */
export function emptyOperation(action: BatchAction, index: number): TemplateOperationForm {
	return {
		id: `op${index}${Math.random().toString(36).slice(2, 5)}`,
		action,
		template: '',
		paramsText: '',
		raw: '',
		position: 'top',
		afterTemplate: '',
		paramText: '',
		value: '',
		separator: '',
		pattern: '',
		replace: '',
	};
}

/** 空规则集 */
export function emptyTemplateRuleset(): TemplateRulesetForm {
	return {
		wiki: 'zh',
		summary: '',
		interval: 1500,
		pages: '',
		categories: '',
		embeddedIn: '',
		excludePages: '',
		filterNamespaces: [],
		filterCategories: '',
		operations: [],
	};
}

/** 文本按行拆成非空数组 */
function splitLines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== '');
}

/** `键=值` 每行一条，值里的 `=` 保留 */
function parseParamsText(text: string): Record<string, string> {
	const params: Record<string, string> = {};
	for (const line of splitLines(text)) {
		const index = line.indexOf('=');
		if (index <= 0) continue;
		params[line.slice(0, index).trim()] = line.slice(index + 1);
	}
	return params;
}

/** 参数候选：逗号分隔 */
function parseCandidates(text: string): string[] {
	return text
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item !== '');
}

/** 表单 → 规则集 JSON 原文 */
export function encodeTemplateRuleset(form: TemplateRulesetForm): string {
	const operations = form.operations.map((operation): Record<string, unknown> => {
		const base: Record<string, unknown> = { id: operation.id.trim(), action: operation.action, template: operation.template };
		if (operation.action === 'add') {
			const params = parseParamsText(operation.paramsText);
			if (Object.keys(params).length > 0) base.params = params;
			if (operation.raw.trim() !== '') base.raw = operation.raw;
			if (operation.position === 'after') base.position = `after:${operation.afterTemplate.trim()}`;
			else if (operation.position !== '') base.position = operation.position;
			return base;
		}
		if (operation.action === 'remove') return base;
		base.param = parseCandidates(operation.paramText);
		if (operation.action === 'set' || operation.action === 'append') base.value = operation.value;
		if (operation.action === 'append' && operation.separator !== '') base.separator = operation.separator;
		if (operation.action === 'regexReplace') {
			base.pattern = operation.pattern;
			base.replace = operation.replace;
		}
		return base;
	});

	const sources: Record<string, unknown> = {
		pages: splitLines(form.pages),
		categories: splitLines(form.categories),
		embeddedIn: splitLines(form.embeddedIn),
		excludePages: splitLines(form.excludePages),
	};
	const filterNamespaces = [...new Set(form.filterNamespaces.filter((id) => Number.isInteger(id) && id >= 0))];
	if (filterNamespaces.length > 0) sources.filterNamespaces = filterNamespaces;
	const filterCategories = [...new Set(splitLines(form.filterCategories))];
	if (filterCategories.length > 0) sources.filterCategories = filterCategories;

	return JSON.stringify(
		{
			wiki: form.wiki,
			...(form.summary.trim() === '' ? {} : { summary: form.summary.trim() }),
			sources,
			operations,
			options: { interval: Number.isFinite(form.interval) ? form.interval : 1500 },
		},
		null,
		2,
	);
}

/**
 * 规则集 JSON → 表单。
 * 读不懂的字段一律退回空值：这是编辑器，不是校验器——能读回半成品比直接报错有用。
 */
export function decodeTemplateRuleset(text: string): TemplateRulesetForm {
	const form = emptyTemplateRuleset();
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return form;
	}
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return form;
	const record = raw as Record<string, unknown>;
	if (record.wiki === 'cm') form.wiki = 'cm';
	if (typeof record.summary === 'string') form.summary = record.summary;
	const options = record.options;
	if (options && typeof options === 'object') {
		const interval = (options as Record<string, unknown>).interval;
		if (typeof interval === 'number' && Number.isFinite(interval)) form.interval = interval;
	}
	const sources = record.sources;
	if (sources && typeof sources === 'object') {
		const source = sources as Record<string, unknown>;
		form.pages = joinLines(source.pages);
		form.categories = joinLines(source.categories);
		form.embeddedIn = joinLines(source.embeddedIn);
		form.excludePages = joinLines(source.excludePages);
		if (Array.isArray(source.filterNamespaces)) {
			const ids: number[] = [];
			for (const value of source.filterNamespaces) {
				if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && !ids.includes(value)) ids.push(value);
			}
			form.filterNamespaces = ids;
		}
		form.filterCategories = joinLines(source.filterCategories);
	}
	if (Array.isArray(record.operations)) {
		form.operations = record.operations.map((item, index) => decodeOperation(item, index));
	}
	return form;
}

/** 数组 → 每行一个 */
function joinLines(value: unknown): string {
	if (!Array.isArray(value)) return '';
	return value.filter((item): item is string => typeof item === 'string').join('\n');
}

/** 单条操作 → 表单 */
function decodeOperation(item: unknown, index: number): TemplateOperationForm {
	const fallback = emptyOperation('add', index);
	if (item === null || typeof item !== 'object' || Array.isArray(item)) return fallback;
	const record = item as Record<string, unknown>;
	const action = record.action;
	const known = ACTION_OPTIONS.some((option) => option.value === action);
	const operation = emptyOperation(known ? (action as BatchAction) : 'add', index);
	if (typeof record.id === 'string' && record.id !== '') operation.id = record.id;
	if (typeof record.template === 'string') operation.template = record.template;
	if (typeof record.raw === 'string') operation.raw = record.raw;
	if (typeof record.position === 'string') {
		if (record.position.startsWith('after:')) {
			operation.position = 'after';
			operation.afterTemplate = record.position.slice('after:'.length);
		} else {
			operation.position = record.position;
		}
	}
	const params = record.params;
	if (params && typeof params === 'object' && !Array.isArray(params)) {
		operation.paramsText = Object.entries(params as Record<string, unknown>)
			.filter(([, value]) => typeof value === 'string')
			.map(([key, value]) => `${key}=${String(value)}`)
			.join('\n');
	}
	if (typeof record.param === 'string') operation.paramText = record.param;
	else if (Array.isArray(record.param)) operation.paramText = record.param.filter((value): value is string => typeof value === 'string').join(',');
	if (typeof record.value === 'string') operation.value = record.value;
	if (typeof record.separator === 'string') operation.separator = record.separator;
	if (typeof record.pattern === 'string') operation.pattern = record.pattern;
	if (typeof record.replace === 'string') operation.replace = record.replace;
	return operation;
}

/** 常见的模板名字符限制：花括号、方括号、竖线、换行都会破坏生成的 wikitext */
const FORBIDDEN_IN_TEMPLATE = /[{}|[\]]|\r|\n/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** 运行/保存前校验，返回中文问题列表；空数组表示通过 */
export function validateTemplateRulesetForm(form: TemplateRulesetForm): string[] {
	const issues: string[] = [];
	const ids = new Set<string>();

	if (form.operations.length === 0) issues.push('至少要有一条操作');
	if (splitLines(form.pages).length === 0 && splitLines(form.categories).length === 0 && splitLines(form.embeddedIn).length === 0) {
		issues.push('页面来源至少填一个：显式页面、分类、或嵌入某模板的页面');
	}
	if (form.filterNamespaces.some((id) => !Number.isInteger(id) || id < 0)) {
		issues.push('命名空间筛选只能包含非负整数编号');
	}

	form.operations.forEach((operation, index) => {
		const path = `第 ${index + 1} 条`;
		const id = operation.id.trim();
		if (!ID_PATTERN.test(id)) issues.push(`${path}：操作标识只能由字母、数字、下划线、连字符组成（1–32 位）`);
		if (ids.has(id)) issues.push(`${path}：操作标识重复`);
		ids.add(id);

		if (operation.template.trim() === '') issues.push(`${path}：模板名不能为空`);
		else if (FORBIDDEN_IN_TEMPLATE.test(operation.template)) issues.push(`${path}：模板名不能包含花括号、方括号、竖线或换行`);

		if (operation.action === 'add') {
			const hasParams = Object.keys(parseParamsText(operation.paramsText)).length > 0;
			if (operation.raw.trim() === '' && !hasParams) issues.push(`${path}：参数或原始片段至少填一个`);
			if (operation.position === 'after' && operation.afterTemplate.trim() === '') {
				issues.push(`${path}：选了「紧跟指定模板之后」就必须填目标模板名`);
			}
			return;
		}

		if (operation.action === 'remove') return;

		const candidates = parseCandidates(operation.paramText);
		if (candidates.length === 0) issues.push(`${path}：参数名必填`);
		for (const candidate of candidates) {
			if (/[=|{}]/.test(candidate)) issues.push(`${path}：参数名不能包含 = | { }（${candidate}）`);
		}
		if (operation.action === 'regexReplace') {
			if (operation.pattern.trim() === '') issues.push(`${path}：正则不能为空`);
			else {
				try {
					const match = /^\/(.*)\/([a-z]*)$/s.exec(operation.pattern);
					if (match) new RegExp(match[1]!, match[2]!);
					else new RegExp(operation.pattern);
				} catch {
					issues.push(`${path}：正则不合法`);
				}
			}
		}
	});

	return issues;
}

/** 把操作里会被编码进 wikitext 的部分做成一行摘要，用于列表展示 */
export function describeOperation(operation: TemplateOperationForm): string {
	const name = operation.template.trim() === '' ? '（未填模板）' : operation.template;
	switch (operation.action) {
		case 'add':
			return `新增 {{${name}}}`;
		case 'remove':
			return `删除 {{${name}}}`;
		case 'set':
			return `设置 ${name} 的 ${operation.paramText || '（未填参数）'} = ${operation.value}`;
		case 'append':
			return `追加 ${name} 的 ${operation.paramText || '（未填参数）'} += ${operation.value}`;
		case 'removeParam':
			return `删除 ${name} 的 ${operation.paramText || '（未填参数）'}`;
		case 'regexReplace':
			return `正则改 ${name} 的 ${operation.paramText || '（未填参数）'} ← ${operation.pattern}`;
		default:
			return name;
	}
}
