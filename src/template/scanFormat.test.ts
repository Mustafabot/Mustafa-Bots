// 扫描结果格式：文件名白名单、版本校验、列表排序、过期清理。
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BatchRuleset } from './batchRules.js';
import type { InstanceHit } from './batchTransform.js';
import {
	SCAN_NAME_PATTERN,
	listScanResults,
	pruneScanResults,
	readScanResult,
	scanFileName,
	shortHash,
	writeScanResult,
	type ScanResult,
} from './scanFormat.js';

const RULESET: BatchRuleset = {
	wiki: 'zh',
	sources: { pages: ['A'] },
	operations: [{ id: 'op1', action: 'set', template: 'T', param: 'a', value: '1' }],
	options: { interval: 1500 },
};

const HIT: InstanceHit = {
	key: 'op1#1',
	opId: 'op1',
	action: 'set',
	template: 'T',
	occurrence: 1,
	fingerprint: 'f'.repeat(40),
	param: 'a',
	before: '0',
	after: '1',
	line: 3,
	context: '{{T|a=0}}',
};

function makeResult(fingerprint: string, createdAt: number): ScanResult {
	return {
		version: 1,
		wiki: 'zh',
		fingerprint,
		createdAt,
		ruleset: RULESET,
		scanned: 2,
		pages: [{ title: 'A', revid: 1, instances: [HIT], additions: [], misses: [], nearMisses: [] }],
	};
}

function withTempDir(run: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), 'scanfmt-'));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('文件名带 tmpl_ 前缀与指纹前 12 位，且过白名单', () => {
	const name = scanFileName('zh', 'abcdef0123456789');
	assert.equal(name, 'tmpl_zh_abcdef012345.json');
	assert.ok(SCAN_NAME_PATTERN.test(name));
});

test('白名单拒绝穿越与其他前缀', () => {
	assert.equal(SCAN_NAME_PATTERN.test('../history.db'), false);
	assert.equal(SCAN_NAME_PATTERN.test('scan_zh_abcdef012345.json'), false);
	assert.equal(SCAN_NAME_PATTERN.test('tmpl_zh_abc.json'), false);
	assert.equal(SCAN_NAME_PATTERN.test('tmpl_zh_ABCDEF012345.json'), false);
});

test('写入返回文件名，读回内容一致', () => {
	withTempDir((dir) => {
		const name = writeScanResult(dir, makeResult('abcdef0123456789', 1000));
		assert.ok(readdirSync(dir).includes(name));
		const loaded = readScanResult(dir, name);
		assert.ok(loaded);
		assert.equal(loaded.scanned, 2);
		assert.equal(loaded.pages[0]!.instances[0]!.key, 'op1#1');
		assert.match(loaded.rulesetHash ?? '', /^[0-9a-f]{40}$/);
	});
});

test('旧扫描结果没有 rulesetHash 时读取补算', () => {
	withTempDir((dir) => {
		const result = makeResult('abcdef0123456789', 1000);
		delete result.rulesetHash;
		assert.equal('rulesetHash' in result, false);
		const name = scanFileName('zh', result.fingerprint);
		writeFileSync(join(dir, name), JSON.stringify(result));
		const loaded = readScanResult(dir, name);
		assert.ok(loaded);
		assert.match(loaded.rulesetHash ?? '', /^[0-9a-f]{40}$/);
	});
});

test('版本不符或不是 JSON 时读回 null', () => {
	withTempDir((dir) => {
		const name = 'tmpl_zh_abcdef012345.json';
		writeFileSync(join(dir, name), JSON.stringify({ version: 2, pages: [] }));
		assert.equal(readScanResult(dir, name), null);
		writeFileSync(join(dir, name), 'not json');
		assert.equal(readScanResult(dir, name), null);
	});
});

test('列表按创建时间倒序，并统计命中处数', () => {
	withTempDir((dir) => {
		writeScanResult(dir, makeResult('111111111111aaaa', 1000));
		writeScanResult(dir, makeResult('222222222222bbbb', 2000));
		const metas = listScanResults(dir);
		assert.equal(metas.length, 2);
		assert.equal(metas[0]!.createdAt, 2000);
		assert.equal(metas[0]!.hitCount, 1);
		assert.equal(metas[0]!.wiki, 'zh');
	});
});

test('过期文件在写入时被清理', () => {
	withTempDir((dir) => {
		const old = writeScanResult(dir, makeResult('111111111111aaaa', 1000));
		const oldPath = join(dir, old);
		const monthAgo = Date.now() / 1000 - 30 * 24 * 60 * 60;
		utimesSync(oldPath, monthAgo, monthAgo);
		writeScanResult(dir, makeResult('222222222222bbbb', 2000));
		assert.equal(readdirSync(dir).includes(old), false);
	});

	withTempDir((dir) => {
		const fresh = writeScanResult(dir, makeResult('333333333333cccc', 3000));
		pruneScanResults(dir);
		assert.ok(statSync(join(dir, fresh)).size > 0);
	});
});

test('shortHash 稳定且为 12 位十六进制', () => {
	assert.equal(shortHash('abc'), shortHash('abc'));
	assert.match(shortHash('abc'), /^[0-9a-f]{12}$/);
});
