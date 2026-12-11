import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeScanResult, type ScanResult } from '../replace/scanResult.js';
import { writeScanResult as writeTemplateScanResult, type ScanResult as TemplateScanResult } from '../template/scanFormat.js';
import { ScanStore, TemplateScanStore } from './scans.js';

function seed(dir: string): string {
	const hits = Array.from({ length: 5 }, (_, i) => ({
		title: `页面${i}`,
		hits: 1,
		matches: [{ line: 1, text: `页面${i} 有苹果`, match: '苹果', rule: 0 }],
	}));
	const result: ScanResult = {
		version: 1,
		wiki: 'zh',
		fingerprint: 'abcdef012345',
		namespaces: [0],
		rules: [{ from: '苹果', to: '梨' }],
		scanned: 10,
		createdAt: 1700000000000,
		hits,
	};
	return writeScanResult(dir, result);
}

test('列表返回元信息，分页返回命中页切片', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gui-scans-api-'));
	try {
		const name = seed(dir);
		const store = new ScanStore(dir);
		assert.equal(store.list().length, 1);
		assert.equal(store.list()[0].hitCount, 5);

		const page = store.page(name, 1, 2);
		assert.ok(page);
		assert.equal(page.total, 5);
		assert.equal(page.offset, 1);
		assert.equal(page.limit, 2);
		assert.deepEqual(page.hits.map((hit) => hit.title), ['页面1', '页面2']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('文件名走白名单，路径穿越一律当作不存在', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gui-scans-api-'));
	try {
		seed(dir);
		const store = new ScanStore(dir);
		assert.equal(store.page('../history.db', 0, 10), null);
		assert.equal(store.page('..\\history.db', 0, 10), null);
		assert.equal(store.page('/etc/passwd', 0, 10), null);
		assert.equal(store.page('scan_zh_../../../etc.json', 0, 10), null);
		assert.equal(store.page('别的名字.json', 0, 10), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('目录不存在时列表为空，不抛错', () => {
	const store = new ScanStore(join(tmpdir(), 'gui-scans-api-不存在的目录'));
	assert.deepEqual(store.list(), []);
});

/** 模板批处理的扫描结果：每页是「操作 × 模板实例」，与上面的字面命中结构完全不同 */
function seedTemplateScan(dir: string): string {
	const result: TemplateScanResult = {
		version: 1,
		wiki: 'zh',
		fingerprint: 'abcdef012345aaaa',
		createdAt: 1700000000000,
		ruleset: {
			wiki: 'zh',
			sources: { pages: ['页面A'] },
			operations: [{ id: 'op1', action: 'remove', template: 'T' }],
			options: { interval: 1500 },
		},
		scanned: 3,
		pages: [
			{
				title: '页面A',
				revid: 12,
				instances: [
					{
						key: 'op1#1',
						opId: 'op1',
						action: 'remove',
						template: 'T',
						occurrence: 1,
						fingerprint: 'f'.repeat(40),
						line: 2,
						context: '{{T}}',
					},
				],
				additions: [],
				misses: [],
				nearMisses: [],
			},
			{
				title: '页面B',
				revid: 13,
				instances: [],
				additions: [],
				misses: [{ opId: 'op1', reason: 'not-found' }],
				nearMisses: [{ template: 'Template:t', opId: 'op1' }],
			},
		],
	};
	return writeTemplateScanResult(dir, result);
}

test('模板扫描：列表统计命中处数，分页按页切片', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gui-tmpl-scans-'));
	try {
		const name = seedTemplateScan(dir);
		const store = new TemplateScanStore(dir);
		const metas = store.list();
		assert.equal(metas.length, 1);
		assert.equal(metas[0].hitCount, 1);
		assert.equal(metas[0].scanned, 3);

		const slice = store.page(name, 0, 1);
		assert.ok(slice);
		assert.equal(slice.total, 2);
		assert.equal(slice.pages.length, 1);
		assert.equal(slice.pages[0].title, '页面A');
		assert.equal(slice.meta.hitCount, 1);

		const second = store.page(name, 1, 1);
		assert.ok(second);
		assert.equal(second.pages[0].nearMisses[0].opId, 'op1');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('模板扫描：白名单只认 tmpl_ 前缀，普通 scan_ 文件名与穿越一律拒绝', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gui-tmpl-scans-'));
	try {
		const name = seedTemplateScan(dir);
		const store = new TemplateScanStore(dir);
		assert.ok(store.page(name, 0, 10));
		assert.equal(store.page('../history.db', 0, 10), null);
		assert.equal(store.page('scan_zh_abcdef012345.json', 0, 10), null);
		assert.equal(store.page('tmpl_zh_short.json', 0, 10), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('模板扫描：目录不存在时列表为空', () => {
	const store = new TemplateScanStore(join(tmpdir(), 'gui-tmpl-scans-不存在'));
	assert.deepEqual(store.list(), []);
});
