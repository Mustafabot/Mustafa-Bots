/**
 * 批量模板编辑的变换核心：把一份 wikitext 按规则集改写成新文本，并产出「逐实例的改动明细」。
 *
 * 纯函数、不碰网络：扫描阶段与执行阶段都调它，所以预览与实际写入走的是同一段代码。
 *
 * 三条来自实测的约定：
 * - `setValue` 不传第三参时会自动沿用模板原有排版（单行追加、多行新起一行），因此不自己判断换行；
 * - 位置参数（按序号寻址）的值里必须把 `=` 转成 `{{=}}`，否则整条会被当成具名参数；
 * - 值里出现 `}}` 会把模板提前闭合，变换后必须重新解析并逐实例核对，核对不过就整页作废。
 */
import { createHash } from 'node:crypto';
import Parser from 'wikiparser-node';
import type { AstText } from 'wikiparser-node';
import { matchTemplateName, removeTokenWithLine } from '../utils/templateName.js';
import { paramCandidates, type BatchAction, type BatchOperation, type BatchRuleset } from './batchRules.js';

Parser.config = 'moegirl';

/** 单页最多保留的上下文字符数 */
const CONTEXT_LIMIT = 200;
/** 片段级上下文：命中所在行的原文 */
export interface ContextInfo {
	line: number;
	context: string;
}

/** 一个可勾选的「已有模板实例」改动 */
export interface InstanceHit {
	key: string;
	opId: string;
	action: BatchAction;
	/** 页面上实际写的模板名（原文，可能带前缀、可能大小写不同） */
	template: string;
	occurrence: number;
	fingerprint: string;
	param?: string;
	before?: string;
	after?: string;
	line: number;
	context: string;
}

/** 一个可勾选的「待插入」条目 */
export interface AdditionHit {
	key: string;
	opId: string;
	template: string;
	text: string;
	position: string;
	line: number;
	context: string;
}

/** 规则命中不了的原因 */
export type MissReason =
	| 'not-found'
	| 'param-not-found'
	| 'value-unchanged'
	| 'position-target-not-found'
	| 'removed-by-earlier-op'
	/** 扫描时勾选的实例在执行时已对不上（指纹不一致且找不到唯一匹配） */
	| 'instance-drift';

export interface MissHit {
	opId: string;
	reason: MissReason;
}

/** 变换结果 */
export interface TransformResult {
	text: string;
	changed: boolean;
	instances: InstanceHit[];
	additions: AdditionHit[];
	misses: MissHit[];
	warnings: string[];
	/** 自检没过时的原因；有值即整页作废，调用方不得写入 */
	invalid?: string;
}

export interface ApplyOptions {
	/** 只处理这些 key（扫描阶段不传，执行阶段传选中清单） */
	selection?: ReadonlySet<string>;
	/**
	 * 选中清单里记录的实例指纹：key → fingerprint。
	 * 只有执行阶段传；扫描阶段没有"当时长什么样"可言。
	 */
	expect?: ReadonlyMap<string, string>;
}

interface NodeMeta extends ContextInfo {
	node: Parser.TranscludeToken;
	name: string;
	occurrence: number;
}

/**
 * 基础变换入口。
 *
 * @param wikitext 页面当前正文
 * @param ruleset 规则集
 * @param options 选中范围等
 */
export function applyOperations(wikitext: string, ruleset: BatchRuleset, options: ApplyOptions = {}): TransformResult {
	const result: TransformResult = { text: wikitext, changed: false, instances: [], additions: [], misses: [], warnings: [] };
	const lineStarts = buildLineStarts(wikitext);

	if (wikitext.trim() === '') {
		return applyOnEmptyPage(wikitext, ruleset, options, result);
	}

	const root = Parser.parse(wikitext);
	const metas = collectMetas(root, wikitext, lineStarts);
	const expectations = new Map<Parser.TranscludeToken, { param: string; value: string; template: string }>();
	const fingerprintCache = new Map<Parser.TranscludeToken, string>();

	for (const operation of ruleset.operations) {
		if (operation.action === 'add') {
			handleAdd(root, operation, metas, wikitext, lineStarts, options, result);
			continue;
		}
		const normalized = matchTemplateName(operation.template);
		const targets = metas.filter((meta) => meta.name === normalized);
		if (targets.length === 0) {
			result.misses.push({ opId: operation.id, reason: 'not-found' });
			continue;
		}
		// 同一轮里一个节点只处理一次：漂移重定位可能让两个 key 指向同一个节点
		const handled = new Set<Parser.TranscludeToken>();
		for (const meta of targets) {
			const key = instanceKey(operation.id, meta.occurrence);
			if (options.selection && !options.selection.has(key)) continue;
			if (!meta.node.isConnected) {
				result.misses.push({ opId: operation.id, reason: 'removed-by-earlier-op' });
				continue;
			}
			const target = options.expect === undefined ? meta : relocate(meta, targets, options.expect.get(key), fingerprintCache, result, operation.id);
			if (target === undefined) continue;
			if (handled.has(target.node)) {
				result.misses.push({ opId: operation.id, reason: 'instance-drift' });
				continue;
			}
			handled.add(target.node);
			applyToOne(operation, target, key, result, expectations);
		}
	}

	const text = root.toString();
	if (text === wikitext) {
		return result;
	}
	result.text = text;

	const invalid = verify(text, metas, expectations);
	if (invalid !== undefined) {
		result.invalid = invalid;
		result.changed = false;
		result.text = wikitext;
		return result;
	}
	result.changed = true;
	return result;
}

/** 空页面：只有 add 有意义 */
function applyOnEmptyPage(
	wikitext: string,
	ruleset: BatchRuleset,
	options: ApplyOptions,
	result: TransformResult,
): TransformResult {
	const additions: string[] = [];
	for (const operation of ruleset.operations) {
		if (operation.action !== 'add') {
			result.misses.push({ opId: operation.id, reason: 'not-found' });
			continue;
		}
		const key = additionKey(operation.id);
		if (options.selection && !options.selection.has(key)) continue;
		const text = buildAddText(operation);
		if (text === undefined) return result;
		additions.push(text);
		result.additions.push({ key, opId: operation.id, template: operation.template, text, position: operation.position ?? 'top', line: 1, context: '' });
	}
	if (additions.length === 0) return result;
	result.text = `${additions.join('\n')}\n`;
	result.changed = result.text !== wikitext;
	return result;
}

/**
 * 执行阶段的实例重定位。
 *
 * 扫描时勾的是「某页第几个 {{XX}}」，但扫描到你点执行之间页面可能被改过。判定顺序：
 * 1. 序号对得上、指纹也一致 —— 直接用；
 * 2. 序号漂了（别人在前头增删了同名模板），但指纹在同名实例里唯一 —— 用那一处；
 * 3. 匹配不到或匹配到多处 —— 记 `instance-drift` 跳过，宁可不动也不改错。
 */
function relocate(
	meta: NodeMeta,
	targets: NodeMeta[],
	expected: string | undefined,
	cache: Map<Parser.TranscludeToken, string>,
	result: TransformResult,
	opId: string,
): NodeMeta | undefined {
	// 老清单 / 手工清单没带指纹时退回按序号定位（与加指纹前的行为一致）
	if (expected === undefined) return meta;

	const fingerprintOf = (node: Parser.TranscludeToken): string => {
		const cached = cache.get(node);
		if (cached !== undefined) return cached;
		const value = templateFingerprint(node);
		cache.set(node, value);
		return value;
	};

	if (fingerprintOf(meta.node) === expected) return meta;

	const matched = targets.filter((item) => item.node.isConnected && item.node !== meta.node && fingerprintOf(item.node) === expected);
	if (matched.length === 1) return matched[0]!;
	result.misses.push({ opId, reason: 'instance-drift' });
	return undefined;
}

/** 收集全部模板节点并计算归一名字、同名序号、行号与上下文 */function collectMetas(root: Parser.Token, wikitext: string, lineStarts: number[]): NodeMeta[] {
	const nodes = root.querySelectorAll<Parser.TranscludeToken>('template');
	const counters = new Map<string, number>();
	return nodes.map((node) => {
		const name = matchTemplateName(node.name);
		const occurrence = (counters.get(name) ?? 0) + 1;
		counters.set(name, occurrence);
		const { line, context } = describePosition(wikitext, lineStarts, node.getAbsoluteIndex());
		return { node, name, occurrence, line, context };
	});
}

/** 行号与行内原文 */
function describePosition(wikitext: string, lineStarts: number[], index: number): ContextInfo {
	let low = 0;
	let high = lineStarts.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (lineStarts[mid]! <= index) low = mid;
		else high = mid - 1;
	}
	const start = lineStarts[low]!;
	const nextStart = lineStarts[low + 1] ?? wikitext.length + 1;
	let line = wikitext.slice(start, Math.min(nextStart - 1, wikitext.length));
	line = line.replace(/\r$/, '');
	if (line.length > CONTEXT_LIMIT) {
		line = `${line.slice(0, CONTEXT_LIMIT / 2)}…${line.slice(-CONTEXT_LIMIT / 2)}`;
	}
	return { line: low + 1, context: line.trim() };
}

function buildLineStarts(text: string): number[] {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '\n') starts.push(i + 1);
	}
	return starts;
}

/** 对一个已有模板实例应用一条操作 */
function applyToOne(
	operation: BatchOperation,
	meta: NodeMeta,
	key: string,
	result: TransformResult,
	expectations: Map<Parser.TranscludeToken, { param: string; value: string; template: string }>,
): void {
	const token = meta.node;
	const hit: InstanceHit = {
		key,
		opId: operation.id,
		action: operation.action,
		template: operation.template,
		occurrence: meta.occurrence,
		fingerprint: templateFingerprint(token),
		line: meta.line,
		context: meta.context,
	};

	if (operation.action === 'remove') {
		hit.before = token.toString();
		removeTokenWithLine(token);
		result.instances.push(hit);
		result.changed = true;
		return;
	}

	const candidates = paramCandidates(operation);
	const chosen = candidates.find((candidate) => token.hasArg(candidate));
	const actual = chosen ?? candidates[0]!;
	const positional = /^\d+$/.test(actual);
	hit.param = actual;

	switch (operation.action) {
		case 'set': {
			const before = token.getValue(actual);
			const value = escapeValue(operation.value ?? '', positional);
			hit.before = before;
			hit.after = value;
			if (before === value) {
				result.misses.push({ opId: operation.id, reason: 'value-unchanged' });
				return;
			}
			const isNew = chosen === undefined;
			if (isNew) {
				// 新增参数：把模板原本「`}}` 前那个换行」挪到新参数之后，否则收尾会被拽到行尾
				const closing = /\n[ \t]*(?=\}\}$)/.exec(token.toString())?.[0] ?? '';
				token.setValue(actual, value);
				fixNewArgumentIndent(token);
				if (closing !== '') appendToLastText(token, closing);
			} else {
				const { lead, tail } = paramWhitespace(token, chosen);
				token.setValue(chosen, `${lead}${value}${tail}`);
			}
			expectations.set(token, { param: actual, value: value.trim(), template: operation.template });
			result.instances.push(hit);
			result.changed = true;
			return;
		}
		case 'append': {
			if (chosen === undefined) {
				result.misses.push({ opId: operation.id, reason: 'param-not-found' });
				return;
			}
			const before = token.getValue(chosen) ?? '';
			const separator = operation.separator ?? '';
			const combined = before === '' ? (operation.value ?? '') : `${before}${separator}${operation.value ?? ''}`;
			const value = escapeValue(combined, positional);
			hit.before = before;
			hit.after = value;
			if (before === value) {
				result.misses.push({ opId: operation.id, reason: 'value-unchanged' });
				return;
			}
			const { lead, tail } = paramWhitespace(token, chosen);
			token.setValue(chosen, `${lead}${value}${tail}`);
			expectations.set(token, { param: chosen, value: value.trim(), template: operation.template });
			result.instances.push(hit);
			result.changed = true;
			return;
		}
		case 'removeParam': {
			if (chosen === undefined) {
				result.misses.push({ opId: operation.id, reason: 'param-not-found' });
				return;
			}
			hit.before = token.getValue(chosen);
			hit.after = '';
			const existed = candidates.filter((candidate) => token.hasArg(candidate));
			for (const candidate of existed) token.removeArg(candidate);
			result.instances.push(hit);
			result.changed = true;
			return;
		}
		case 'regexReplace': {
			if (chosen === undefined) {
				result.misses.push({ opId: operation.id, reason: 'param-not-found' });
				return;
			}
			const before = token.getValue(chosen) ?? '';
			const pattern = compilePattern(operation.pattern ?? '');
			const replaced = before.replace(pattern.regexp, operation.replace ?? '');
			const value = escapePreservingMagic(replaced, positional);
			hit.before = before;
			hit.after = value;
			if (before === value) {
				result.misses.push({ opId: operation.id, reason: 'value-unchanged' });
				return;
			}
			const { lead, tail } = paramWhitespace(token, chosen);
			token.setValue(chosen, `${lead}${value}${tail}`);
			expectations.set(token, { param: chosen, value: value.trim(), template: operation.template });
			result.instances.push(hit);
			result.changed = true;
			return;
		}
		default:
			return;
	}
}

/** 处理 `add`：算出落点并插入文本节点 */
function handleAdd(
	root: Parser.Token,
	operation: BatchOperation,
	metas: NodeMeta[],
	wikitext: string,
	lineStarts: number[],
	options: ApplyOptions,
	result: TransformResult,
): void {
	const key = additionKey(operation.id);
	if (options.selection && !options.selection.has(key)) return;
	const text = buildAddText(operation);
	if (text === undefined) {
		result.misses.push({ opId: operation.id, reason: 'value-unchanged' });
		return;
	}
	const position = operation.position ?? 'top';
	const addition: AdditionHit = {
		key,
		opId: operation.id,
		template: operation.template,
		text,
		position,
		line: 1,
		context: '',
	};

	if (position === 'top') {
		const first = root.firstChild;
		if (first === undefined) {
			result.warnings.push(`操作 ${operation.id}：页面为空，按文首处理`);
			return;
		}
		first.before(`${text}\n`);
		const { line, context } = describePosition(wikitext, lineStarts, 0);
		addition.line = line;
		addition.context = `文首（原第一行：${context}）`;
	} else if (position === 'bottom') {
		const anchor = findBottomAnchor(root);
		if (anchor !== undefined) {
			anchor.before(`${text}\n`);
		} else {
			const last = root.lastChild;
			if (last === undefined) return;
			const current = root.toString();
			last.after(current.endsWith('\n') ? `${text}\n` : `\n${text}`);
		}
		addition.line = 1;
		addition.context = '文末（分类与语言链接之前）';
	} else {
		const target = position.slice('after:'.length).trim();
		const normalized = matchTemplateName(target);
		const meta = metas.find((item) => item.name === normalized && item.node.isConnected);
		if (meta === undefined) {
			result.misses.push({ opId: operation.id, reason: 'position-target-not-found' });
			return;
		}
		const ownLine = isOwnLine(meta.node);
		if (!ownLine) {
			result.warnings.push(`操作 ${operation.id}：目标模板 ${target} 不独占一行，插入会换行`);
		}
		meta.node.after(`\n${text}`);
		addition.line = meta.line;
		addition.context = `紧跟 ${meta.node.toString().slice(0, 60)} 之后`;
	}

	result.additions.push(addition);
	result.changed = true;
}

/** 文末插入点：第一个顶层分类或语言链接；没有则 undefined */
function findBottomAnchor(root: Parser.Token): Parser.Token | undefined {
	const candidates = [
		...root.querySelectorAll('category'),
		...root.querySelectorAll('link'),
	].filter((node) => node.parentNode?.type === 'root');
	if (candidates.length === 0) return undefined;
	candidates.sort((left, right) => left.getAbsoluteIndex() - right.getAbsoluteIndex());
	return candidates[0];
}

/** 模板是否独占一行（行首允许空白缩进） */
function isOwnLine(token: Parser.TranscludeToken): boolean {
	const prev = token.previousSibling;
	const next = token.nextSibling;
	const prevText = prev?.type === 'text' ? (prev as AstText).data ?? '' : undefined;
	const nextText = next?.type === 'text' ? (next as AstText).data ?? '' : undefined;
	const startsLine = prevText === undefined || prevText.endsWith('\n') || prevText.trim() === '';
	const endsLine = nextText === undefined || nextText.startsWith('\n') || nextText.trim() === '';
	return startsLine && endsLine;
}

/** 拼出 `add` 的 wikitext；模板名按字面照抄（不补前缀、不改大小写） */
function buildAddText(operation: BatchOperation): string | undefined {
	if (operation.raw !== undefined) return operation.raw;
	const entries = Object.entries(operation.params ?? {});
	const parts = [`{{${operation.template}`];
	for (const [key, value] of entries) {
		parts.push(`|${key}=${escapeValue(value, false)}`);
	}
	parts.push('}}');
	const text = parts.join('');
	if (text === `{{${operation.template}}}` && entries.length === 0) {
		return text;
	}
	return text;
}

/** 新参数若是多行模板里的成员，补上与上一个参数相同的缩进 */
function fixNewArgumentIndent(token: Parser.TranscludeToken): void {
	const children = token.childNodes as unknown as Array<{
		type: string;
		toString(): string;
		childNodes?: Array<{ type: string; data?: string }>;
	}>;
	const last = children[children.length - 1];
	if (last === undefined || last.type !== 'parameter') return;
	const previous = children[children.length - 2];
	if (previous === undefined || previous.type !== 'parameter') return;
	// 缩进取自模板名节点尾部：多行模板写作 `\n  T\n  `，尾段就是参数的缩进
	const indent = lastIndent(children[0]?.toString() ?? '');
	if (indent === '') return;
	// 上一个参数的尾部空白挂在它的最后一个子节点（parameter-value）上
	const valueNode = previous.childNodes?.[previous.childNodes.length - 1];
	const tail = lastTextNode(valueNode as unknown);
	if (tail === undefined || !tail.data.endsWith('\n')) return;
	tail.insertData(tail.data.length, indent);
}

interface TextLike {
	data: string;
	insertData(offset: number, text: string): void;
}

/** 一路取最后一个子节点里的文本节点（`parameter-value` 只是容器，真正的 `\n` 在最里层） */
function lastTextNode(node: unknown): TextLike | undefined {
	let current = node as { data?: unknown; childNodes?: readonly unknown[] } | undefined;
	while (current !== undefined) {
		if (typeof current.data === 'string') return current as TextLike;
		const children = current.childNodes;
		if (!Array.isArray(children) || children.length === 0) return undefined;
		current = children[children.length - 1] as typeof current;
	}
	return undefined;
}

/** 文本最后一行前面的缩进 */
function lastIndent(data: string): string {
	const newline = data.lastIndexOf('\n');
	const tail = data.slice(newline + 1);
	return tail.trim() === '' ? tail : '';
}

/**
 * 参数节点自带的尾部空白。
 *
 * `setValue` 整段替换参数值时会把这个空白一并吃掉，多行模板因此变成
 * `|a=1|b=2` 这种挤压形态。取出原样再拼回去，diff 才只剩值本身。
 */
function trailingWhitespace(raw: string): string {
	const newline = /([ \t]*\n[ \t]*)$/.exec(raw);
	if (newline) return newline[1]!;
	const spaces = /[ \t]+$/.exec(raw);
	return spaces ? spaces[0] : '';
}

/** 参数值自带的首尾空白：改值时原样保留，diff 才只剩值本身 */
function paramWhitespace(token: Parser.TranscludeToken, key: string): { lead: string; tail: string } {
	const arg = token.getArg(key);
	if (arg === undefined) return { lead: '', tail: '' };
	const data = lastTextNode(arg)?.data ?? '';
	return { lead: /^[ \t]*/.exec(data)?.[0] ?? '', tail: trailingWhitespace(data) };
}

/** 往最后一个文本子节点补字（把模板原本的收尾换行挪到新参数之后） */
function appendToLastText(token: Parser.TranscludeToken, text: string): void {
	const children = token.childNodes as unknown as Array<{ type: string }>;
	const last = children[children.length - 1];
	if (last === undefined || last.type !== 'parameter') return;
	const node = lastTextNode(last);
	if (node !== undefined) node.insertData(node.data.length, text);
}

/** 参数值转义：`|` 一律转 `{{!}}`；位置参数再把 `=` 转 `{{=}}` */
function escapeValue(value: string, positional: boolean): string {
	let out = value.replace(/\|/g, '{{!}}');
	if (positional) out = out.replace(/=/g, '{{=}}');
	return out;
}

/** 保留既有 `{{!}}` / `{{=}}` 的转义（正则替换用） */
function escapePreservingMagic(value: string, positional: boolean): string {
	const pipe = '\u0001';
	const equal = '\u0002';
	let out = value.replace(/\{\{!\}\}/g, pipe).replace(/\{\{=\}\}/g, equal);
	out = out.replace(/\|/g, '{{!}}');
	if (positional) out = out.replace(/=/g, '{{=}}');
	return out.replace(new RegExp(pipe, 'g'), '{{!}}').replace(new RegExp(equal, 'g'), '{{=}}');
}

/** `pattern` 支持 `/源/标志` 写法，也支持裸正则源码 */
function compilePattern(pattern: string): { regexp: RegExp } {
	const match = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
	if (match) return { regexp: new RegExp(match[1]!, match[2]!) };
	return { regexp: new RegExp(pattern) };
}

/** 模板参数指纹：归一名字 + 参数键值序列（值 trim，保持原顺序） */
export function templateFingerprint(token: Parser.TranscludeToken): string {
	const parts = token.getAllArgs().map((arg) => `${arg.name ?? ''}\u001e${(arg.value ?? '').trim()}`);
	return createHash('sha1').update(`${matchTemplateName(token.name)}\u001f${parts.join('\u001f')}`).digest('hex');
}

/** 实例 key：页面内唯一 */
export function instanceKey(opId: string, occurrence: number): string {
	return `${opId}#${occurrence}`;
}

/** 待插入条目的 key */
export function additionKey(opId: string): string {
	return `${opId}#add`;
}

/**
 * 变换后自检：重新解析新文本，逐实例核对归一名字、序号与参数值。
 *
 * 这一步专治「值里含 `}}` 把模板提前闭合」这类问题——现象是新文本仍能解析，
 * 但目标模板的参数值已经变了，只看字符串是看不出来的。
 */
function verify(
	text: string,
	metas: NodeMeta[],
	expectations: Map<Parser.TranscludeToken, { param: string; value: string; template: string }>,
): string | undefined {
	if (expectations.size === 0) return undefined;

	const root = Parser.parse(text);
	const grouped = new Map<string, Parser.TranscludeToken[]>();
	for (const node of root.querySelectorAll<Parser.TranscludeToken>('template')) {
		const name = matchTemplateName(node.name);
		const list = grouped.get(name) ?? [];
		list.push(node);
		grouped.set(name, list);
	}

	// 按「值是否落到了同名的某个实例上」核对，而不是按序号：
	// 同页既有删除又有插入时序号会整体平移，按序号比会误报。
	for (const meta of metas) {
		const expectation = expectations.get(meta.node);
		if (expectation === undefined) continue;
		const candidates = grouped.get(meta.name) ?? [];
		const matched = candidates.some((node) => node.getValue(expectation.param) === expectation.value);
		if (!matched) {
			const actualValues = candidates.map((node) => node.getValue(expectation.param));
			return `自检失败：${meta.name} 的 ${expectation.param} 期望 ${JSON.stringify(expectation.value)}，实际 ${JSON.stringify(actualValues)}`;
		}
	}
	return undefined;
}

/** 供扫描阶段做近失配检测：页面里出现过的全部模板名（已归一） */
export function collectTemplateNames(wikitext: string): string[] {
	if (wikitext.trim() === '') return [];
	const root = Parser.parse(wikitext);
	return root.querySelectorAll<Parser.TranscludeToken>('template').map((node) => matchTemplateName(node.name));
}
