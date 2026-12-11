// 模板名归一共用函数：两套口径必须分得清——旧的（不补前缀、前缀小写）与新模块的（补 Template:、收敛别名）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Parser from 'wikiparser-node';
import { matchTemplateName, normalizeTemplateName, removeTokenWithLine } from './templateName.js';

Parser.config = 'moegirl';

test('normalizeTemplateName 保留既有语义：前缀转小写、不补 Template:', () => {
	assert.equal(normalizeTemplateName('Template:foo_bar'), 'template:Foo bar');
	assert.equal(normalizeTemplateName('模板:Foo'), '模板:Foo');
	assert.equal(normalizeTemplateName('Foo'), 'Foo');
	assert.equal(normalizeTemplateName('  Foo  '), 'Foo');
});

test('matchTemplateName 裸名补成 Template:，命名空间别名收敛', () => {
	assert.equal(matchTemplateName('维护'), 'Template:维护');
	assert.equal(matchTemplateName('Template:维护'), 'Template:维护');
	assert.equal(matchTemplateName('模板:维护'), 'Template:维护');
	assert.equal(matchTemplateName('t:foo_bar'), 'Template:Foo bar');
	assert.equal(matchTemplateName('msg:foo'), 'Template:Foo');
});

test('matchTemplateName 首字母不分大小写，其余敏感', () => {
	assert.equal(matchTemplateName('foo'), matchTemplateName('Foo'));
	assert.notEqual(matchTemplateName('FOO'), matchTemplateName('Foo'));
	assert.equal(matchTemplateName('foo_bar'), matchTemplateName('Foo bar'));
});

test('matchTemplateName 对非模板命名空间原样返回', () => {
	assert.equal(matchTemplateName('Module:Box'), 'Module:Box');
	assert.equal(matchTemplateName('模块:Box'), '模块:Box');
});

test('matchTemplateName 与 parser 归一结果对得上', () => {
	const texts = ['{{foo}}', '{{Foo}}', '{{模板:Foo}}', '{{T:Foo}}', '{{Foo_bar}}'];
	const names = texts.map((text) => Parser.parse(text).querySelectorAll<Parser.TranscludeToken>('template')[0]!.name);
	assert.deepEqual(names, ['Template:Foo', 'Template:Foo', 'Template:Foo', 'Template:Foo', 'Template:Foo_bar']);
	assert.equal(matchTemplateName(names[4]!), matchTemplateName('Foo bar'));
});

test('removeTokenWithLine：独占一行且带缩进时连整行删除', () => {
	const root = Parser.parse('A\n  {{T}}\nB');
	const token = root.querySelectorAll<Parser.TranscludeToken>('template')[0]!;
	removeTokenWithLine(token);
	assert.equal(root.toString(), 'A\nB');
});

test('removeTokenWithLine：文首模板删除后不留前导空行', () => {
	const root = Parser.parse('{{T}}\n正文');
	const token = root.querySelectorAll<Parser.TranscludeToken>('template')[0]!;
	removeTokenWithLine(token);
	assert.equal(root.toString(), '正文');
});

test('removeTokenWithLine：行内模板只删节点', () => {
	const root = Parser.parse('A {{T}} B');
	const token = root.querySelectorAll<Parser.TranscludeToken>('template')[0]!;
	removeTokenWithLine(token);
	assert.equal(root.toString(), 'A  B');
});
