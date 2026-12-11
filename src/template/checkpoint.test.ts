// 断点：指纹不符即整份作废，成功后保留。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkpointPath, loadCheckpoint, saveCheckpoint } from './checkpoint.js';

function withTempDir(run: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), 'chk-'));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('断点文件名带站名与指纹前 12 位', () => {
	const path = checkpointPath('data/checkpoint', 'zh', 'abcdef0123456789');
	assert.match(path.replace(/\\/g, '/'), /template_zh_abcdef012345\.json$/);
});

test('断点不存在时返回空断点', () => {
	withTempDir((dir) => {
		const checkpoint = loadCheckpoint(join(dir, 'none.json'), 'fp');
		assert.deepEqual(checkpoint, { version: 1, fingerprint: 'fp', done: [] });
	});
});

test('写入后能读回，done 去重', () => {
	withTempDir((dir) => {
		const path = join(dir, 'c.json');
		saveCheckpoint(path, { version: 1, fingerprint: 'fp', done: ['A', 'B', 'A'] });
		const raw = JSON.parse(readFileSync(path, 'utf8')) as { done: string[] };
		assert.deepEqual(raw.done, ['A', 'B', 'A']);
		const loaded = loadCheckpoint(path, 'fp');
		assert.deepEqual(loaded.done, ['A', 'B']);
	});
});

test('指纹不符时整份作废', () => {
	withTempDir((dir) => {
		const path = join(dir, 'c.json');
		saveCheckpoint(path, { version: 1, fingerprint: 'old', done: ['A'] });
		const loaded = loadCheckpoint(path, 'new');
		assert.deepEqual(loaded, { version: 1, fingerprint: 'new', done: [] });
	});
});

test('文件损坏时退化为空断点而不是抛错', () => {
	withTempDir((dir) => {
		const path = join(dir, 'c.json');
		writeFileSync(path, '{ 坏掉的 json');
		assert.deepEqual(loadCheckpoint(path, 'fp').done, []);
	});
});
