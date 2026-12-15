/**
 * 批量模板编辑的扫描前筛选：命名空间与分类。
 *
 * 这里的函数都是纯函数，不访问网络；siteinfo 与分类成员的抓取在 BatchTemplate.ts。
 * 筛选只做包含：命名空间命中列表内、分类命中成员并集内，才保留标题。
 */

/** siteinfo 的命名空间条目（formatversion=2 用 name，旧写法用 `*`） */
export interface SiteinfoNamespace {
	id: number;
	name?: string;
	'*'?: string;
	canonical?: string;
}

/** siteinfo 的命名空间别名条目 */
export interface SiteinfoNamespaceAlias {
	id: number;
	alias?: string;
	'*'?: string;
}

/** 前缀归一：下划线视作空格、空白折叠、去首尾、大小写不敏感 */
function normalizePrefix(value: string): string {
	return value.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 把 siteinfo 的命名空间（本地化名 + canonical 名）与别名编成「归一小写前缀 → 编号」索引。
 * 主命名空间没有前缀，不进索引；查不到前缀时按主命名空间 0 处理。
 */
export function buildNamespaceIndex(
	namespaces: Iterable<SiteinfoNamespace>,
	aliases: Iterable<SiteinfoNamespaceAlias> = [],
): Map<string, number> {
	const index = new Map<string, number>();
	for (const info of namespaces) {
		for (const raw of [info.name, info['*'], info.canonical]) {
			if (typeof raw === 'string' && raw.trim() !== '') index.set(normalizePrefix(raw), info.id);
		}
	}
	for (const item of aliases) {
		const raw = item.alias ?? item['*'];
		if (typeof raw === 'string' && raw.trim() !== '') index.set(normalizePrefix(raw), item.id);
	}
	return index;
}

/** 取标题所在的命名空间编号；无前缀或前缀不是本站命名空间时视作主命名空间 */
export function namespaceIdOfTitle(title: string, index: ReadonlyMap<string, number>): number {
	const normalized = title.trim().replace(/^:/, '');
	const colon = normalized.indexOf(':');
	if (colon <= 0) return 0;
	return index.get(normalizePrefix(normalized.slice(0, colon))) ?? 0;
}

/** 分类前缀：分类 / Category / Cat，半角或全角冒号，冒号前后允许空白 */
const CATEGORY_PREFIX = /^(?:分类|category|cat)\s*[:：]\s*/iu;

/** 分类名归一为 `Category:<名>`；空输入返回空串 */
export function normalizeCategoryTitle(raw: string): string {
	const trimmed = raw.trim().replace(/^:/, '').trim();
	if (trimmed === '') return '';
	const name = trimmed.replace(CATEGORY_PREFIX, '').trim();
	if (name === '') return '';
	return `Category:${name}`;
}

/** 扫描前筛选条件；字段为 undefined 表示不启用该维度筛选 */
export interface TitleFilters {
	/** 命名空间筛选：白名单 + 由标题取编号的函数 */
	namespaces?: {
		allowed: ReadonlySet<number>;
		idOf: (title: string) => number;
	};
	/** 分类筛选：允许的页面标题并集；空集合表示筛选生效但没有任何页面能命中 */
	categoryMembers?: ReadonlySet<string>;
}

/** 按命名空间 / 分类筛选标题：两个维度之间 AND，同一维度内 OR；保持原顺序 */
export function filterTitles(titles: readonly string[], filters: TitleFilters): string[] {
	return titles.filter((title) => {
		if (filters.namespaces !== undefined && !filters.namespaces.allowed.has(filters.namespaces.idOf(title))) return false;
		if (filters.categoryMembers !== undefined && !filters.categoryMembers.has(title)) return false;
		return true;
	});
}
