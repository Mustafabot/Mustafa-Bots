/**
 * 批量模板编辑的断点：按页记录「已成功处理」。
 *
 * 指纹与规则集 + 展开后的页面清单绑定；指纹不符即整份作废。
 * 任务成功后**保留**断点（同一任务重跑等于空操作），要真正重来须 `--reset`。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const CHECKPOINT_DIR = 'data/checkpoint';

export interface Checkpoint {
	version: 1;
	fingerprint: string;
	done: string[];
}

/** 断点文件路径 */
export function checkpointPath(dir: string, wiki: string, fingerprint: string): string {
	return join(dir, `template_${wiki}_${fingerprint.slice(0, 12)}.json`);
}

/** 读断点；不存在、损坏或指纹不符一律返回空断点 */
export function loadCheckpoint(path: string, fingerprint: string): Checkpoint {
	if (!existsSync(path)) return { version: 1, fingerprint, done: [] };
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8')) as Checkpoint;
		if (parsed.version !== 1 || parsed.fingerprint !== fingerprint || !Array.isArray(parsed.done)) {
			return { version: 1, fingerprint, done: [] };
		}
		return { version: 1, fingerprint, done: [...new Set(parsed.done.filter((title) => typeof title === 'string'))] };
	} catch {
		return { version: 1, fingerprint, done: [] };
	}
}

/** 原子写断点（临时文件 + rename） */
export function saveCheckpoint(path: string, checkpoint: Checkpoint): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp`;
	writeFileSync(temp, JSON.stringify(checkpoint), 'utf8');
	renameSync(temp, path);
}

/** 清掉断点 */
export function clearCheckpoint(path: string): void {
	if (existsSync(path)) writeFileSync(path, JSON.stringify({ version: 1, fingerprint: '', done: [] }), 'utf8');
}
