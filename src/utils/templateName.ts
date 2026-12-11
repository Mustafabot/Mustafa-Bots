/**
 * 模板名归一与模板节点删除的公共实现。
 *
 * 这里有两个名字函数，别混用：
 * - `normalizeTemplateName`：既有语义，`UserboxCleanup` 与 `LinkReplace` 一直在用。
 *   命名空间前缀转小写、`_` 转空格、主体首字母大写，**不补 `Template:` 前缀**。
 * - `matchTemplateName`：批量模板编辑用的匹配键。额外把 `模板:` / `T:` 等命名空间别名
 *   收敛成 `Template:`，裸名补前缀，空白与 `_` 折叠成一个空格。
 *
 * 两者都只用于「判断是不是同一个模板」，**不要拿来生成 wikitext**：
 * 输出一律用配置里的字面名，任何归一写进页面都会制造无意义的 diff。
 */
import type { AstText } from 'wikiparser-node';
import type Parser from 'wikiparser-node';

/** 命名空间别名（小写，不含冒号后部分） */
const NAMESPACE_ALIASES = new Set(['template', '模板', 't', 'msg']);

/** MediaWiki 标题归一：下划线转空格、去首尾空白、首字母大写 */
function normalizeTitle(title: string): string {
	const cleaned = title.trim().replace(/_/g, ' ');
	return cleaned ? cleaned[0]!.toUpperCase() + cleaned.slice(1) : cleaned;
}

/** 既有语义的模板名归一：命名空间前缀小写、主体按 normalizeTitle 处理 */
export function normalizeTemplateName(name: string): string {
	const colon = name.indexOf(':');
	if (colon === -1) return normalizeTitle(name);
	return `${name.slice(0, colon).replace(/_/g, ' ').trim().toLowerCase()}:${normalizeTitle(name.slice(colon + 1))}`;
}

/**
 * 批量模板编辑的匹配键。
 *
 * 与 `normalizeTemplateName` 的差别只有两点：把命名空间别名收敛成 `Template:`，
 * 以及裸名补成 `Template:<名>`（`{{Foo}}` 与 `Template:Foo` 是同一个模板）。
 * 主体大小写不敏感只体现在首字母（与站点 `case: first-letter` 一致），其余字符保持敏感。
 */
export function matchTemplateName(name: string): string {
	const collapsed = name.replace(/[\s_]+/g, ' ').trim();
	const colon = collapsed.indexOf(':');
	if (colon === -1) return `Template:${capitalize(collapsed)}`;
	const prefix = collapsed.slice(0, colon).trim().toLowerCase();
	const rest = collapsed.slice(colon + 1).trim();
	if (!NAMESPACE_ALIASES.has(prefix)) {
		// 非模板命名空间（如 `Module:`）：原样返回，不参与模板匹配
		return `${collapsed.slice(0, colon).trim()}:${rest}`;
	}
	return `Template:${capitalize(rest)}`;
}

/** 首字母大写（只动第一个字符，其余保持原样） */
function capitalize(text: string): string {
	if (text === '') return text;
	return text[0]!.toUpperCase() + text.slice(1);
}

/**
 * 删除一个模板节点；模板独占一行（行首允许空白缩进）时连整行一起删。
 *
 * 原生 `remove(true)` 有两处残留，这里一并处理：
 * - 行首缩进会留一行空白；
 * - 模板位于文档最开头时会留下一个前导换行。
 */
export function removeTokenWithLine(token: Parser.TranscludeToken): void {
	const prev = token.previousSibling;
	const next = token.nextSibling;

	// 1) 删掉行首缩进，让原生 ownLine 判定成立
	if (prev?.type === 'text') {
		const text = prev as AstText;
		const data = text.data ?? '';
		const lastNewline = data.lastIndexOf('\n');
		const indent = data.slice(lastNewline + 1);
		if (indent !== '' && indent.trim() === '') {
			text.deleteData(lastNewline + 1, indent.length);
		}
	}

	const atDocumentStart = prev === undefined || (prev.type === 'text' && (prev as AstText).data === '');

	token.remove(true);

	// 2) 文档最开头的模板被删后，紧随其后的换行是多余的
	if (atDocumentStart && next?.type === 'text') {
		const text = next as AstText;
		if ((text.data ?? '').startsWith('\n')) {
			text.deleteData(0, 1);
		}
	}
}
