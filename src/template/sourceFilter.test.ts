// 扫描前筛选：命名空间前缀识别、分类名归一、组合过滤语义。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	buildNamespaceIndex,
	filterTitles,
	namespaceIdOfTitle,
	normalizeCategoryTitle,
	type SiteinfoNamespace,
	type SiteinfoNamespaceAlias,
} from './sourceFilter.js';

const namespaces: SiteinfoNamespace[] = [
	{ id: 0, name: '', canonical: '' },
	{ id: 2, name: '用户', canonical: 'User' },
	{ id: 4, name: 'Project', canonical: 'Project' },
	{ id: 10, name: '模板', canonical: 'Template' },
	{ id: 14, name: '分类', canonical: 'Category' },
];
const aliases: SiteinfoNamespaceAlias[] = [
	{ id: 4, alias: 'WP' },
	{ id: 10, alias: 'T' },
];

test('命名空间识别：本地化名、canonical 名、别名、大小写、下划线与前导冒号', () => {
	const index = buildNamespaceIndex(namespaces, aliases);
	assert.equal(namespaceIdOfTitle('页面A', index), 0);
	assert.equal(namespaceIdOfTitle('模板:X', index), 10);
	assert.equal(namespaceIdOfTitle('template:x', index), 10);
	assert.equal(namespaceIdOfTitle('T:x', index), 10);
	assert.equal(namespaceIdOfTitle('t:x', index), 10);
	assert.equal(namespaceIdOfTitle('模板_:X', index), 10);
	assert.equal(namespaceIdOfTitle('分类:X', index), 14);
	assert.equal(namespaceIdOfTitle('category:X', index), 14);
	assert.equal(namespaceIdOfTitle(':模板:X', index), 10);
	assert.equal(namespaceIdOfTitle('WP:沙盒', index), 4);
	assert.equal(namespaceIdOfTitle('不是命名空间:X', index), 0);
});

test('分类名归一：三种前缀、全角冒号、前导冒号与空输入', () => {
	assert.equal(normalizeCategoryTitle('XX'), 'Category:XX');
	assert.equal(normalizeCategoryTitle(' Category:XX '), 'Category:XX');
	assert.equal(normalizeCategoryTitle('分类：XX'), 'Category:XX');
	assert.equal(normalizeCategoryTitle('Cat: XX'), 'Category:XX');
	assert.equal(normalizeCategoryTitle(':分类:X'), 'Category:X');
	assert.equal(normalizeCategoryTitle('   '), '');
	assert.equal(normalizeCategoryTitle('Category:'), '');
});

test('filterTitles：无筛选原样返回，维度之间 AND，维度内部 OR，保持顺序', () => {
	const all = ['页面A', '模板:X', '分类:Y', '用户:Z'];
	assert.deepEqual(filterTitles(all, {}), all);

	const index = buildNamespaceIndex(namespaces, aliases);
	const nsFilter = { namespaces: { allowed: new Set([0, 10]), idOf: (title: string) => namespaceIdOfTitle(title, index) } };
	assert.deepEqual(filterTitles(all, nsFilter), ['页面A', '模板:X']);

	const categoryFilter = { categoryMembers: new Set(['模板:X', '用户:Z']) };
	assert.deepEqual(filterTitles(all, categoryFilter), ['模板:X', '用户:Z']);

	assert.deepEqual(filterTitles(all, { ...nsFilter, ...categoryFilter }), ['模板:X']);

	// 筛选启用但没有成员：空集合不是「不筛」
	assert.deepEqual(filterTitles(all, { categoryMembers: new Set<string>() }), []);
});
