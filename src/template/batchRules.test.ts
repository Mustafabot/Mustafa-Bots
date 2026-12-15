// 规则集：结构错即抛、业务错聚合、指纹随规则与清单变化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	defaultSummary,
	parseBatchRuleset,
	rulesetFingerprint,
	rulesetHash,
	validateBatchRuleset,
	type BatchRuleset,
} from './batchRules.js';

function json(operations: unknown[], extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ wiki: 'zh', sources: { pages: ['A'] }, operations, ...extra });
}

function parse(text: string): BatchRuleset {
	return parseBatchRuleset(text);
}

test('缺省值补齐：wiki 为 zh、间隔为 1500', () => {
	const ruleset = parse(json([{ id: 'a1', action: 'remove', template: 'T' }]));
	assert.equal(ruleset.wiki, 'zh');
	assert.equal(ruleset.options.interval, 1500);
});

test('结构错误逐条抛出', () => {
	assert.throws(() => parse('不是 JSON'), /不是合法 JSON/);
	assert.throws(() => parse('[]'), /必须是 JSON 对象/);
	assert.throws(() => parse(JSON.stringify({ wiki: 'en', operations: [] })), /wiki 只能是/);
	assert.throws(() => parse(JSON.stringify({ operations: 'x' })), /operations 必须是数组/);
	assert.throws(() => parse(json([{ id: 'a', action: 'name', template: 'T' }])), /action 必须是/);
	assert.throws(() => parse(json([{ action: 'remove', template: 'T' }])), /id 必须是非空字符串/);
	assert.throws(() => parse(json([{ id: 'a', action: 'remove', template: '' }])), /template 必须是非空字符串/);
});

test('add 需要参数或原始片段，position 与 raw 类型受检', () => {
	assert.throws(() => parse(json([{ id: 'a', action: 'add', template: 'T', params: [] }])), /params 必须是对象/);
	assert.throws(() => parse(json([{ id: 'a', action: 'add', template: 'T', params: { k: 1 } }])), /必须是字符串/);
	assert.throws(() => parse(json([{ id: 'a', action: 'add', template: 'T', raw: '' }])), /raw 必须是非空字符串/);
	assert.throws(() => parse(json([{ id: 'a', action: 'add', template: 'T', params: { k: 'v' }, position: '' }])), /position 必须是非空字符串/);
});

test('非 add 操作必须给参数名，remove 例外', () => {
	for (const action of ['set', 'append', 'removeParam', 'regexReplace']) {
		assert.throws(() => parse(json([{ id: 'a', action, template: 'T', value: 'v' }])), /param 必填/);
	}
	assert.doesNotThrow(() => parse(json([{ id: 'a', action: 'remove', template: 'T' }])));
	assert.throws(() => parse(json([{ id: 'a', action: 'set', template: 'T', param: 'p' }])), /value 必须是字符串/);
	assert.throws(() => parse(json([{ id: 'a', action: 'regexReplace', template: 'T', param: 'p', pattern: '' }])), /pattern 必须是非空字符串/);
	assert.throws(() => parse(json([{ id: 'a', action: 'regexReplace', template: 'T', param: 'p', pattern: 'x' }])), /replace 必须是字符串/);
});

test('合法的最小规则集通过校验', () => {
	const ruleset = parse(
		json([
			{ id: 'a1', action: 'add', template: '维护', params: { 日期: '2026-12' }, position: 'top' },
			{ id: 'r1', action: 'remove', template: '待翻译' },
			{ id: 's1', action: 'set', template: 'T', param: ['日期', 'date'], value: 'x' },
			{ id: 'g1', action: 'regexReplace', template: 'T', param: 'y', pattern: '/^(\\d+)$/', replace: '$1' },
		]),
	);
	assert.deepEqual(validateBatchRuleset(ruleset), []);
});

test('业务校验把问题聚合成数组', () => {
	const ruleset = parse(
		json([
			{ id: 'dup', action: 'remove', template: 'A' },
			{ id: 'dup', action: 'remove', template: 'B' },
			{ id: 'bad id!', action: 'set', template: 'T|X', param: 'p=1', value: 'v' },
			{ id: 're', action: 'regexReplace', template: 'T', param: 'p', pattern: '(', replace: 'x' },
			{ id: 'add', action: 'add', template: 'C', raw: '{{C}}', position: 'middle' },
		]),
	);
	const issues = validateBatchRuleset(ruleset);
	assert.ok(issues.some((item) => item.includes('重复')));
	assert.ok(issues.some((item) => item.includes('只能由字母')));
	assert.ok(issues.some((item) => item.includes('不能包含花括号')));
	assert.ok(issues.some((item) => item.includes('参数名不允许包含')));
	assert.ok(issues.some((item) => item.includes('不是合法正则')));
	assert.ok(issues.some((item) => item.includes('position 只能是')));
});

test('没有来源或没有操作都算问题', () => {
	const noSource = parse(JSON.stringify({ wiki: 'zh', operations: [{ id: 'a', action: 'remove', template: 'T' }] }));
	assert.ok(validateBatchRuleset(noSource).some((item) => item.includes('至少要有一个来源')));

	const noOp = parse(JSON.stringify({ wiki: 'zh', sources: { pages: ['A'] }, operations: [] }));
	assert.ok(validateBatchRuleset(noOp).some((item) => item.includes('operations 不能为空')));
});

test('两条 add 插入完全相同的内容视为冲突', () => {
	const ruleset = parse(
		json([
			{ id: 'a1', action: 'add', template: '维护', params: { 日期: '2026-12' } },
			{ id: 'a2', action: 'add', template: '维护', params: { 日期: '2026-12' } },
		]),
	);
	assert.ok(validateBatchRuleset(ruleset).some((item) => item.includes('完全相同的内容')));
});

test('指纹：标题顺序无关，规则变化则变', () => {
	const base = parse(json([{ id: 'a', action: 'remove', template: 'T' }]));
	const same = parse(json([{ id: 'a', action: 'remove', template: 'T' }]));
	const changed = parse(json([{ id: 'a', action: 'remove', template: 'U' }]));

	assert.equal(rulesetFingerprint(base, ['A', 'B']), rulesetFingerprint(same, ['B', 'A']));
	assert.notEqual(rulesetFingerprint(base, ['A', 'B']), rulesetFingerprint(changed, ['A', 'B']));
	assert.notEqual(rulesetFingerprint(base, ['A']), rulesetFingerprint(base, ['A', 'B']));
});

test('规则集指纹：只随规则集/来源配置变化，不支持传入页面清单', () => {
	const base = parse(json([{ id: 'a', action: 'remove', template: 'T' }]));
	const same = parse(json([{ id: 'a', action: 'remove', template: 'T' }]));
	const changedOp = parse(json([{ id: 'a', action: 'remove', template: 'U' }]));
	const changedSource = parse(JSON.stringify({ wiki: 'zh', sources: { pages: ['A'], filterNamespaces: [0] }, operations: [{ id: 'a', action: 'remove', template: 'T' }] }));

	assert.equal(rulesetHash(base), rulesetHash(same));
	assert.notEqual(rulesetHash(base), rulesetHash(changedOp));
	assert.notEqual(rulesetHash(base), rulesetHash(changedSource));
	assert.match(rulesetHash(base), /^[0-9a-f]{40}$/);
});

test('缺省摘要列出涉及的模板', () => {
	const ruleset = parse(
		json([
			{ id: 'a', action: 'remove', template: '待翻译' },
			{ id: 'b', action: 'remove', template: '待翻译' },
			{ id: 'c', action: 'set', template: 'XX', param: 'p', value: 'v' },
		]),
	);
	assert.equal(defaultSummary(ruleset), '批量模板编辑：待翻译、XX');
});

test('筛选字段：解析、去重；未提供时不写入也不改变旧指纹', () => {
	const plain = parse(json([{ id: 'a', action: 'remove', template: 'T' }]));
	assert.equal('filterNamespaces' in plain.sources, false);
	assert.equal('filterCategories' in plain.sources, false);

	const filtered = parse(
		JSON.stringify({
			wiki: 'zh',
			sources: {
				pages: ['A'],
				filterNamespaces: [0, 0, 10],
				filterCategories: [' Category:X ', '', 'Category:Y', 'Category:X'],
			},
			operations: [{ id: 'a', action: 'remove', template: 'T' }],
		}),
	);
	assert.deepEqual(filtered.sources.filterNamespaces, [0, 10]);
	assert.deepEqual(filtered.sources.filterCategories, ['Category:X', 'Category:Y']);

	const emptyFilters = parse(
		JSON.stringify({
			wiki: 'zh',
			sources: { pages: ['A'], filterNamespaces: [], filterCategories: [] },
			operations: [{ id: 'a', action: 'remove', template: 'T' }],
		}),
	);
	assert.equal('filterNamespaces' in emptyFilters.sources, false);
	assert.equal('filterCategories' in emptyFilters.sources, false);
	assert.equal(rulesetFingerprint(plain, ['A']), rulesetFingerprint(emptyFilters, ['A']));
});

test('筛选字段：类型不对逐条抛错，筛选变化改变指纹', () => {
	const base = { operations: [{ id: 'a', action: 'remove', template: 'T' }] };
	assert.throws(
		() => parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterNamespaces: '0' } })),
		/filterNamespaces 必须是/,
	);
	assert.throws(
		() => parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterNamespaces: [0, -1] } })),
		/filterNamespaces 必须是/,
	);
	assert.throws(
		() => parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterNamespaces: [0, 1.5] } })),
		/filterNamespaces 必须是/,
	);
	assert.throws(
		() => parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterCategories: 'X' } })),
		/filterCategories 必须是/,
	);
	assert.throws(
		() => parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterCategories: [1] } })),
		/filterCategories 必须是/,
	);

	const unfiltered = parse(JSON.stringify({ ...base, sources: { pages: ['A'] } }));
	const byNs = parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterNamespaces: [0] } }));
	const byCat = parse(JSON.stringify({ ...base, sources: { pages: ['A'], filterCategories: ['Category:X'] } }));
	assert.notEqual(rulesetFingerprint(unfiltered, ['A']), rulesetFingerprint(byNs, ['A']));
	assert.notEqual(rulesetFingerprint(unfiltered, ['A']), rulesetFingerprint(byCat, ['A']));
});
