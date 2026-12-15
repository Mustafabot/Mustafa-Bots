/**
 * 批量模板编辑的扫描结果格式：落 `data/gui/scans/tmpl_<wiki>_<指纹12>.json`。
 *
 * 与文本替换的 `scan_*.json` 分开：后者绑定「字面 from→to 规则」，
 * 本格式绑定「操作 × 模板实例」，两者语义对不上，混用会让界面无从区分。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rulesetHash, type BatchRuleset } from './batchRules.js';
import type { AdditionHit, InstanceHit, MissHit } from './batchTransform.js';

/** 扫描结果目录 */
export const SCAN_DIR = 'data/gui/scans';
/** 保留天数，超期在下次写入时清理 */
export const SCAN_TTL_DAYS = 14;
/** 文件名白名单（读外部输入前必须过一遍） */
export const SCAN_NAME_PATTERN = /^tmpl_[a-z]+_[0-9a-f]{12}\.json$/;

/** 「与规则名仅非首字母大小写不同」的未命中提示 */
export interface NearMiss {
	template: string;
	opId: string;
}

/** 单页扫描结果 */
export interface PageScan {
	title: string;
	revid: number | null;
	instances: InstanceHit[];
	additions: AdditionHit[];
	misses: MissHit[];
	nearMisses: NearMiss[];
}

/** 扫描结果文件 */
export interface ScanResult {
	version: 1;
	wiki: 'zh' | 'cm';
	fingerprint: string;
	/** 规则集自身（不含页面清单）的指纹，选中清单据此校验规则集是否变更；旧结果读取时补算 */
	rulesetHash?: string;
	createdAt: number;
	ruleset: BatchRuleset;
	scanned: number;
	pages: PageScan[];
}

/** 列表用的元信息（不含逐页明细） */
export type ScanResultMeta = Omit<ScanResult, 'pages' | 'ruleset'> & { hitCount: number };

/** 扫描结果文件名 */
export function scanFileName(wiki: 'zh' | 'cm', fingerprint: string): string {
	return `tmpl_${wiki}_${fingerprint.slice(0, 12)}.json`;
}

/** 写扫描结果，顺带清理过期文件，返回文件名 */
export function writeScanResult(dir: string, result: ScanResult): string {
	mkdirSync(dir, { recursive: true });
	pruneScanResults(dir);
	const withHash = ensureRulesetHash(result);
	const name = scanFileName(result.wiki, result.fingerprint);
	writeFileSync(join(dir, name), JSON.stringify(withHash), 'utf8');
	return name;
}

/** 补算规则集指纹：新结果由写入方带上，旧结果读取时也能拿到 */
function ensureRulesetHash(result: ScanResult): ScanResult {
	if (typeof result.rulesetHash === 'string' && result.rulesetHash !== '') return result;
	if (result.ruleset === null || typeof result.ruleset !== 'object') return result;
	return { ...result, rulesetHash: rulesetHash({ ...result.ruleset, wiki: result.wiki }) };
}

/** 读扫描结果；格式版本不符或文件不存在返回 null */
export function readScanResult(dir: string, name: string): ScanResult | null {
	if (!SCAN_NAME_PATTERN.test(name)) return null;
	let text: string;
	try {
		text = readFileSync(join(dir, name), 'utf8');
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(text) as ScanResult;
		if (parsed.version !== 1 || !Array.isArray(parsed.pages)) return null;
		return ensureRulesetHash(parsed);
	} catch {
		return null;
	}
}

/** 列出扫描结果（新在前） */
export function listScanResults(dir: string): ScanResultMeta[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const metas: ScanResultMeta[] = [];
	for (const name of names) {
		if (!SCAN_NAME_PATTERN.test(name)) continue;
		const result = readScanResult(dir, name);
		if (result === null) continue;
		const { pages, ruleset, ...rest } = result;
		void ruleset;
		metas.push({ ...rest, hitCount: pages.reduce((sum, page) => sum + page.instances.length + page.additions.length, 0) });
	}
	metas.sort((left, right) => right.createdAt - left.createdAt);
	return metas;
}

/** 删除超过保留期的扫描结果 */
export function pruneScanResults(dir: string, ttlDays: number = SCAN_TTL_DAYS): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	const deadline = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
	for (const name of names) {
		if (!SCAN_NAME_PATTERN.test(name)) continue;
		const path = join(dir, name);
		try {
			if (statSync(path).mtimeMs < deadline) rmSync(path, { force: true });
		} catch {
			/* 清理失败不影响主流程 */
		}
	}
}

/** 由页面标题与操作算出稳定的哈希，用于断点标签等 */
export function shortHash(value: string): string {
	return createHash('sha1').update(value).digest('hex').slice(0, 12);
}
