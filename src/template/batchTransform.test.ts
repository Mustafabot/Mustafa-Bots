// 变换核心：六种操作、排版保持、落点、漂移重定位、变换后自检。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Parser from 'wikiparser-node';
import { parseBatchRuleset, type BatchRuleset } from './batchRules.js';
import { applyOperations, collectTemplateNames, instanceKey, templateFingerprint, type ApplyOptions, type TransformResult } from './batchTransform.js';

Parser.config = 'moegirl';

function rules(operations: unknown[]): BatchRuleset {
	return parseBatchRuleset(JSON.stringify({ wiki: 'zh', sources: { pages: ['X'] }, operations }));
}

function apply(text: string, operations: unknown[], options?: ApplyOptions): TransformResult {
	return applyOperations(text, rules(operations), options);
}

/** 取文本里第 n 个模板的参数指纹 */
function fingerprintAt(text: string, index: number): string {
	const node = Parser.parse(text).querySelectorAll<Parser.TranscludeToken>('template')[index]!;
	return templateFingerprint(node);
}

test('set 覆盖已有参数，保持单行', () => {
	const result = apply('{{T|a=1}}', [{ id: 's', action: 'set', template: 'T', param: 'a', value: '9' }]);
	assert.equal(result.text, '{{T|a=9}}');
	assert.equal(result.changed, true);
	assert.equal(result.instances[0]!.before, '1');
	assert.equal(result.instances[0]!.after, '9');
});

test('set 新建参数：单行追加、多行另起一行', () => {
	assert.equal(apply('{{T|a=1}}', [{ id: 's', action: 'set', template: 'T', param: 'b', value: '2' }]).text, '{{T|a=1|b=2}}');
	assert.equal(apply('{{T\n|a=1\n}}', [{ id: 's', action: 'set', template: 'T', param: 'b', value: '2' }]).text, '{{T\n|a=1\n|b=2\n}}');
});

test('set 新建参数：多行带缩进时补缩进并保留 }} 换行', () => {
	const result = apply('{{\n  T\n  | a = 1\n}}\n', [{ id: 's', action: 'set', template: 'T', param: 'c', value: '3' }]);
	assert.equal(result.text, '{{\n  T\n  | a = 1\n  |c=3\n}}\n');
});

test('set 保留参数值两侧的空白', () => {
	const result = apply('{{T | a = 1 }}', [{ id: 's', action: 'set', template: 'T', param: 'a', value: '9' }]);
	assert.equal(result.text, '{{T | a = 9 }}');
});

test('set 值为空串表示「存在的空参数」，不等于删除', () => {
	const result = apply('{{T|a=1}}', [{ id: 's', action: 'set', template: 'T', param: 'a', value: '' }]);
	assert.equal(result.text, '{{T|a=}}');
});

test('append 追加到现有值，带分隔符', () => {
	assert.equal(
		apply('{{T|k=a}}', [{ id: 's', action: 'append', template: 'T', param: 'k', value: 'b', separator: '、' }]).text,
		'{{T|k=a、b}}',
	);
});

test('append 到空值时不加分隔符', () => {
	assert.equal(apply('{{T|k=}}', [{ id: 's', action: 'append', template: 'T', param: 'k', value: 'b', separator: '、' }]).text, '{{T|k=b}}');
});

test('append 参数不存在时记未命中', () => {
	const result = apply('{{T|a=1}}', [{ id: 's', action: 'append', template: 'T', param: 'k', value: 'b' }]);
	assert.equal(result.changed, false);
	assert.deepEqual(result.misses, [{ opId: 's', reason: 'param-not-found' }]);
});

test('removeParam 删除具名参数', () => {
	assert.equal(apply('{{T|a=1|b=2}}', [{ id: 's', action: 'removeParam', template: 'T', param: 'a' }]).text, '{{T|b=2}}');
});

test('removeParam 删除匿名参数后，parser 会把后续参数改写为显式编号', () => {
	// 这是 wikiparser 为保住序号做的改写，语义正确但 diff 会变；行为固定下来免得日后惊讶
	assert.equal(apply('{{T|a|b}}', [{ id: 's', action: 'removeParam', template: 'T', param: '1' }]).text, '{{T|2=b}}');
});

test('regexReplace 支持 $1 与 /源/标志 写法', () => {
	assert.equal(
		apply('{{T|y=2024}}', [{ id: 's', action: 'regexReplace', template: 'T', param: 'y', pattern: '^(\\d{4})$', replace: '$1年' }]).text,
		'{{T|y=2024年}}',
	);
	assert.equal(
		apply('{{T|y=AB}}', [{ id: 's', action: 'regexReplace', template: 'T', param: 'y', pattern: '/^ab$/i', replace: 'ok' }]).text,
		'{{T|y=ok}}',
	);
});

test('regexReplace 值没变时记未命中', () => {
	const result = apply('{{T|y=1}}', [{ id: 's', action: 'regexReplace', template: 'T', param: 'y', pattern: '^1$', replace: '1' }]);
	assert.equal(result.changed, false);
	assert.deepEqual(result.misses, [{ opId: 's', reason: 'value-unchanged' }]);
});

test('位置参数值里的 = 转成 {{=}}，具名参数不转', () => {
	assert.equal(apply('{{T|旧}}', [{ id: 's', action: 'set', template: 'T', param: '1', value: 'a=b' }]).text, '{{T|a{{=}}b}}');
	assert.equal(apply('{{T|k=1}}', [{ id: 's', action: 'set', template: 'T', param: 'k', value: 'a=b' }]).text, '{{T|k=a=b}}');
});

test('值里的竖线转成 {{!}}', () => {
	assert.equal(apply('{{T|k=1}}', [{ id: 's', action: 'set', template: 'T', param: 'k', value: 'a|b' }]).text, '{{T|k=a{{!}}b}}');
});

test('值里出现 }} 会提前闭合模板，自检拦下并整页作废', () => {
	const result = apply('{{T|k=1}}', [{ id: 's', action: 'set', template: 'T', param: 'k', value: 'a}}b' }]);
	assert.equal(result.changed, false);
	assert.equal(result.text, '{{T|k=1}}');
	assert.match(result.invalid ?? '', /自检失败/);
});

test('remove 独占一行时连整行删除', () => {
	assert.equal(apply('A\n  {{T}}\nB', [{ id: 's', action: 'remove', template: 'T' }]).text, 'A\nB');
	assert.equal(apply('{{T}}\n正文', [{ id: 's', action: 'remove', template: 'T' }]).text, '正文');
});

test('add：页首、页尾（分类前）、紧跟指定模板', () => {
	assert.equal(
		apply('正文\n', [{ id: 'a', action: 'add', template: '维护', params: { 日期: '2026-12' }, position: 'top' }]).text,
		'{{维护|日期=2026-12}}\n正文\n',
	);
	assert.equal(
		apply('正文\n[[Category:A]]\n', [{ id: 'a', action: 'add', template: '维护', position: 'bottom' }]).text,
		'正文\n{{维护}}\n[[Category:A]]\n',
	);
	assert.equal(
		apply('A\n{{XX}}\nB\n', [{ id: 'a', action: 'add', template: '新增', position: 'after:XX' }]).text,
		'A\n{{XX}}\n{{新增}}\nB\n',
	);
});

test('add 的模板名按字面照抄（含命名空间前缀与大写形式）', () => {
	assert.equal(
		apply('正文\n', [{ id: 'a', action: 'add', template: 'Template:维护', position: 'top' }]).text,
		'{{Template:维护}}\n正文\n',
	);
	assert.equal(apply('正文\n', [{ id: 'a', action: 'add', template: 'foo', position: 'top' }]).text, '{{foo}}\n正文\n');
});

test('add after 找不到目标模板时记未命中', () => {
	const result = apply('A\nB\n', [{ id: 'a', action: 'add', template: 'X', position: 'after:不存在' }]);
	assert.equal(result.changed, false);
	assert.deepEqual(result.misses, [{ opId: 'a', reason: 'position-target-not-found' }]);
});

test('多个操作按声明顺序应用，同页合并为一次改写', () => {
	const result = apply('{{A}}\n正文\n{{B|x=1}}\n', [
		{ id: 'r', action: 'remove', template: 'A' },
		{ id: 's', action: 'set', template: 'B', param: 'x', value: '2' },
		{ id: 'a', action: 'add', template: 'C', position: 'bottom' },
	]);
	assert.equal(result.text, '正文\n{{B|x=2}}\n{{C}}\n');
	assert.equal(result.instances.length, 2);
	assert.equal(result.additions.length, 1);
});

test('选中过滤：只跑勾选到的实例', () => {
	const result = apply('{{A}}\n{{B}}\n', [{ id: 'r1', action: 'remove', template: 'A' }, { id: 'r2', action: 'remove', template: 'B' }], {
		selection: new Set([instanceKey('r2', 1)]),
	});
	assert.equal(result.text, '{{A}}\n');
	assert.deepEqual(result.instances.map((hit) => hit.key), ['r2#1']);
});

test('漂移：序号错了但指纹在同名实例里唯一时，改到正确的那一个', () => {
	const text = '{{T|a=1}}\n{{T|a=2}}\n';
	const result = apply(text, [{ id: 's', action: 'set', template: 'T', param: 'a', value: '9' }], {
		selection: new Set([instanceKey('s', 1)]),
		expect: new Map([[instanceKey('s', 1), fingerprintAt(text, 1)]]),
	});
	assert.equal(result.text, '{{T|a=1}}\n{{T|a=9}}\n');
	assert.equal(result.instances[0]!.occurrence, 2);
});

test('漂移：指纹匹配不到时跳过并记 instance-drift，页面不动', () => {
	const result = apply('{{T|a=1}}\n', [{ id: 's', action: 'set', template: 'T', param: 'a', value: '9' }], {
		selection: new Set([instanceKey('s', 1)]),
		expect: new Map([[instanceKey('s', 1), 'deadbeef']]),
	});
	assert.equal(result.changed, false);
	assert.equal(result.text, '{{T|a=1}}\n');
	assert.deepEqual(result.misses, [{ opId: 's', reason: 'instance-drift' }]);
});

test('指纹：同文本同哈希，参数变化则不同', () => {
	assert.equal(fingerprintAt('{{T|a=1|b=2}}', 0), fingerprintAt('{{T|a=1|b=2}}', 0));
	assert.notEqual(fingerprintAt('{{T|a=1|b=2}}', 0), fingerprintAt('{{T|a=1|b=3}}', 0));
});

test('指纹对参数顺序敏感（顺序会影响 diff）', () => {
	assert.notEqual(fingerprintAt('{{T|a=1|b=2}}', 0), fingerprintAt('{{T|b=2|a=1}}', 0));
});

test('模板名按归一口径匹配：首字母不分大小写、其余敏感', () => {
	assert.equal(apply('{{hashtags|a=1}}', [{ id: 's', action: 'set', template: 'Hashtags', param: 'a', value: '2' }]).text, '{{hashtags|a=2}}');
	assert.equal(apply('{{Hashtags|a=1}}', [{ id: 's', action: 'set', template: 'hashtags', param: 'a', value: '2' }]).changed, true);
	assert.equal(apply('{{HASHTAGS|a=1}}', [{ id: 's', action: 'set', template: 'Hashtags', param: 'a', value: '2' }]).changed, false);
});

test('参数名多候选：首个存在的生效', () => {
	const result = apply('{{T|date=1}}', [{ id: 's', action: 'set', template: 'T', param: ['日期', 'date'], value: '2' }]);
	assert.equal(result.text, '{{T|date=2}}');
	assert.equal(result.instances[0]!.param, 'date');
});

test('注释与 nowiki 里的同名文本不动', () => {
	const text = '<!-- {{T|a=1}} -->\n<nowiki>{{T|a=1}}</nowiki>\n{{T|a=1}}\n';
	const result = apply(text, [{ id: 's', action: 'set', template: 'T', param: 'a', value: '2' }]);
	assert.equal(result.text, '<!-- {{T|a=1}} -->\n<nowiki>{{T|a=1}}</nowiki>\n{{T|a=2}}\n');
});

test('collectTemplateNames 返回归一后的模板名', () => {
	assert.deepEqual(collectTemplateNames('{{维护}}{{template:Foo}}{{X_a}}'), ['Template:维护', 'Template:Foo', 'Template:X a']);
	assert.deepEqual(collectTemplateNames('   '), []);
});
