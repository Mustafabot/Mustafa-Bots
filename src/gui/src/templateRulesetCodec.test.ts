// 模板批处理的表单编解码：编码结果必须能被脚本的 parseBatchRuleset 接受。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	ACTION_OPTIONS,
	decodeTemplateRuleset,
	describeOperation,
	emptyOperation,
	emptyTemplateRuleset,
	encodeTemplateRuleset,
	validateTemplateRulesetForm,
	type TemplateRulesetForm,
} from './templateRulesetCodec';

/** 一份能编码出合法规则集的表单 */
function form(overrides: Partial<TemplateRulesetForm> = {}): TemplateRulesetForm {
	return {
		wiki: 'zh',
		summary: '',
		interval: 1500,
		pages: '页面A\n\n页面B\n',
		categories: '',
		embeddedIn: '',
		excludePages: '',
		filterNamespaces: [],
		filterCategories: '',
		operations: [{ ...emptyOperation('remove', 1), id: 'op1', template: '待翻译' }],
		...overrides,
	};
}

test('空表单：来源为空、没有操作', () => {
	const empty = emptyTemplateRuleset();
	assert.equal(empty.wiki, 'zh');
	assert.equal(empty.interval, 1500);
	assert.deepEqual(empty.operations, []);
});

test('编码：来源按行拆分去空，空数组照样输出', () => {
	const json = JSON.parse(encodeTemplateRuleset(form())) as Record<string, any>;
	assert.deepEqual(json.sources.pages, ['页面A', '页面B']);
	assert.deepEqual(json.sources.categories, []);
	assert.equal(json.operations[0].action, 'remove');
	assert.equal(json.operations[0].template, '待翻译');
	assert.equal(json.operations[0].param, undefined);
});

test('编码：add 的参数与落点，after: 由目标模板拼出', () => {
	const json = JSON.parse(
		encodeTemplateRuleset(
			form({
				operations: [
					{ ...emptyOperation('add', 1), id: 'a1', template: '维护', paramsText: '日期=2026-12\n备注=a=b', position: 'after', afterTemplate: 'XX' },
					{ ...emptyOperation('add', 2), id: 'a2', template: '裸模板', paramsText: '', raw: '{{裸模板}}', position: 'bottom' },
				],
			}),
		),
	) as Record<string, any>;
	assert.deepEqual(json.operations[0].params, { 日期: '2026-12', 备注: 'a=b' });
	assert.equal(json.operations[0].position, 'after:XX');
	assert.equal(json.operations[1].raw, '{{裸模板}}');
	assert.equal(json.operations[1].position, 'bottom');
});

test('编码：非 add 的参数候选与正则字段', () => {
	const json = JSON.parse(
		encodeTemplateRuleset(
			form({
				operations: [
					{ ...emptyOperation('set', 1), id: 's1', template: 'T', paramText: '日期, date', value: 'x' },
					{ ...emptyOperation('append', 2), id: 'p1', template: 'T', paramText: 'k', value: 'v', separator: '、' },
					{ ...emptyOperation('removeParam', 3), id: 'd1', template: 'T', paramText: 'old' },
					{ ...emptyOperation('regexReplace', 4), id: 'r1', template: 'T', paramText: 'y', pattern: '^(\\d+)$', replace: '$1年' },
				],
			}),
		),
	) as Record<string, any>;
	assert.deepEqual(json.operations[0].param, ['日期', 'date']);
	assert.equal(json.operations[1].separator, '、');
	assert.equal(json.operations[2].value, undefined);
	assert.equal(json.operations[3].pattern, '^(\\d+)$');
});

test('解码：往返后表单等价', () => {
	const original = form({
		summary: '说明',
		categories: '分类:A',
		operations: [{ ...emptyOperation('set', 1), id: 's1', template: 'T', paramText: 'a,b', value: 'v' }],
	});
	const decoded = decodeTemplateRuleset(encodeTemplateRuleset(original));
	assert.equal(decoded.summary, '说明');
	assert.equal(decoded.categories, '分类:A');
	assert.equal(decoded.operations[0].paramText, 'a,b');
	assert.equal(decoded.operations[0].action, 'set');
});

test('解码：读不懂的内容退回空表单而不是抛错', () => {
	assert.deepEqual(decodeTemplateRuleset('不是 json').operations, []);
	assert.deepEqual(decodeTemplateRuleset('[]').operations, []);
	assert.deepEqual(decodeTemplateRuleset('{"operations":[{"action":"未知动作"}]}').operations[0].action, 'add');
});

test('校验：空操作、无来源、标识非法与重复都会被拦下', () => {
	const issues = validateTemplateRulesetForm(
		form({
			pages: '',
			operations: [
				{ ...emptyOperation('remove', 1), id: 'dup', template: 'A' },
				{ ...emptyOperation('remove', 2), id: 'dup', template: 'B' },
				{ ...emptyOperation('remove', 3), id: 'bad id!', template: 'C|D' },
			],
		}),
	);
	assert.ok(issues.some((item) => item.includes('页面来源至少填一个')));
	assert.ok(issues.some((item) => item.includes('操作标识重复')));
	assert.ok(issues.some((item) => item.includes('只能由字母')));
	assert.ok(issues.some((item) => item.includes('不能包含花括号')));
});

test('校验：add 需要参数或原始片段，after 需要目标', () => {
	const issues = validateTemplateRulesetForm(
		form({
			operations: [{ ...emptyOperation('add', 1), id: 'a1', template: '维护', position: 'after', afterTemplate: '' }],
		}),
	);
	assert.ok(issues.some((item) => item.includes('参数或原始片段至少填一个')));
	assert.ok(issues.some((item) => item.includes('目标模板名')));
});

test('校验：非 add 需要参数名，正则必须合法', () => {
	const issues = validateTemplateRulesetForm(
		form({
			operations: [
				{ ...emptyOperation('set', 1), id: 's1', template: 'T', paramText: '', value: 'v' },
				{ ...emptyOperation('regexReplace', 2), id: 'r1', template: 'T', paramText: 'p', pattern: '(', replace: 'x' },
			],
		}),
	);
	assert.ok(issues.some((item) => item.includes('参数名必填')));
	assert.ok(issues.some((item) => item.includes('正则不合法')));
});

test('校验：完整表单通过', () => {
	assert.deepEqual(validateTemplateRulesetForm(form()), []);
});

test('操作摘要把模板名带出来', () => {
	const operation = { ...emptyOperation('set', 1), template: 'XX', paramText: 'a', value: '1' };
	assert.match(describeOperation(operation), /XX/);
	assert.equal(ACTION_OPTIONS.length, 6);
});

test('编码：筛选为空时不写键；非空时写入并去重', () => {
	const plain = JSON.parse(encodeTemplateRuleset(form())) as Record<string, any>;
	assert.equal('filterNamespaces' in plain.sources, false);
	assert.equal('filterCategories' in plain.sources, false);

	const filtered = JSON.parse(
		encodeTemplateRuleset(
			form({
				filterNamespaces: [0, 10, 0, -1],
				filterCategories: 'Category:X\n\nCategory:Y\nCategory:X',
			}),
		),
	) as Record<string, any>;
	assert.deepEqual(filtered.sources.filterNamespaces, [0, 10]);
	assert.deepEqual(filtered.sources.filterCategories, ['Category:X', 'Category:Y']);
});

test('解码：筛选字段往返；非法编号被忽略', () => {
	const original = form({ filterNamespaces: [0, 10], filterCategories: 'Category:X\nCategory:Y' });
	const decoded = decodeTemplateRuleset(encodeTemplateRuleset(original));
	assert.deepEqual(decoded.filterNamespaces, [0, 10]);
	assert.equal(decoded.filterCategories, 'Category:X\nCategory:Y');

	const bad = decodeTemplateRuleset(
		JSON.stringify({ sources: { filterNamespaces: [0, '1', -2, 4.5, 14], filterCategories: ['A', 2] } }),
	);
	assert.deepEqual(bad.filterNamespaces, [0, 14]);
	assert.equal(bad.filterCategories, 'A');
});

test('校验：命名空间筛选里的非法编号被拦下', () => {
	const issues = validateTemplateRulesetForm(form({ filterNamespaces: [-1] }));
	assert.ok(issues.some((item) => item.includes('命名空间筛选')));
});
