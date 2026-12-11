// 扫描结果的「页面 × 实例」两级勾选树。
//
// 只有实例级动作能精确到「第几个 {{XX}}」；待插入（add）在页面里还不存在，
// 只能按「这条规则在这一页执行」勾选——所以两类条目在树上并列，key 不同。
import type { TemplateAdditionHit, TemplateInstanceHit, TemplatePageScan } from '../types';

interface TemplateScanTreeProps {
	pages: TemplatePageScan[];
	/** page → 已选中的 key 集合 */
	selected: Map<string, Set<string>>;
	onChange: (next: Map<string, Set<string>>) => void;
}

/** 一页里可勾选条目的总数 */
function pageItemCount(page: TemplatePageScan): number {
	return page.instances.length + page.additions.length;
}

/** 复制一份选中表，避免直接改 props 里的 Set */
function clone(map: Map<string, Set<string>>): Map<string, Set<string>> {
	return new Map([...map].map(([page, keys]) => [page, new Set(keys)]));
}

/** 某一页已选中的条数 */
function selectedInPage(selected: Map<string, Set<string>>, page: string): number {
	return selected.get(page)?.size ?? 0;
}

/** 实例一行 */
function InstanceRow(props: { hit: TemplateInstanceHit; checked: boolean; onToggle: () => void }): React.JSX.Element {
	const { hit, checked, onToggle } = props;
	return (
		<label className="tmpl-item">
			<input type="checkbox" checked={checked} onChange={onToggle} />
			<span className={`tmpl-badge tmpl-badge-${hit.action}`}>{hit.action}</span>
			<span className="tmpl-item-main">
				<strong>{hit.template}</strong>
				{hit.param !== undefined && <span className="tmpl-param">{hit.param}</span>}
				{hit.param !== undefined && (
					<span className="tmpl-diff">
						<code>{hit.before === undefined ? '（无此参数）' : JSON.stringify(hit.before)}</code> → <code>{JSON.stringify(hit.after ?? '')}</code>
					</span>
				)}
				<span className="tmpl-line">第 {hit.line} 行</span>
			</span>
			{hit.context !== '' && <span className="tmpl-ctx">{hit.context}</span>}
		</label>
	);
}

/** 待插入一行 */
function AdditionRow(props: { hit: TemplateAdditionHit; checked: boolean; onToggle: () => void }): React.JSX.Element {
	const { hit, checked, onToggle } = props;
	return (
		<label className="tmpl-item">
			<input type="checkbox" checked={checked} onChange={onToggle} />
			<span className="tmpl-badge tmpl-badge-add">add</span>
			<span className="tmpl-item-main">
				<strong>待插入</strong>
				<code className="tmpl-insert">{hit.text}</code>
				<span className="tmpl-line">{hit.position}</span>
			</span>
		</label>
	);
}

/** 两级勾选树 */
export function TemplateScanTree({ pages, selected, onChange }: TemplateScanTreeProps): React.JSX.Element {
	const total = pages.reduce((sum, page) => sum + pageItemCount(page), 0);
	const picked = pages.reduce((sum, page) => sum + Math.min(selectedInPage(selected, page.title), pageItemCount(page)), 0);

	const toggleItem = (page: string, key: string, checked: boolean): void => {
		const next = clone(selected);
		const keys = next.get(page) ?? new Set<string>();
		if (checked) keys.add(key);
		else keys.delete(key);
		if (keys.size === 0) next.delete(page);
		else next.set(page, keys);
		onChange(next);
	};

	const setPage = (page: TemplatePageScan, checked: boolean): void => {
		const next = clone(selected);
		if (checked) {
			next.set(page.title, new Set([...page.instances.map((hit) => hit.key), ...page.additions.map((hit) => hit.key)]));
		} else {
			next.delete(page.title);
		}
		onChange(next);
	};

	const setAll = (checked: boolean): void => {
		if (!checked) {
			onChange(new Map());
			return;
		}
		const next = new Map<string, Set<string>>();
		for (const page of pages) {
			next.set(page.title, new Set([...page.instances.map((hit) => hit.key), ...page.additions.map((hit) => hit.key)]));
		}
		onChange(next);
	};

	const invert = (): void => {
		const next = new Map<string, Set<string>>();
		for (const page of pages) {
			const all = [...page.instances.map((hit) => hit.key), ...page.additions.map((hit) => hit.key)];
			const current = selected.get(page.title) ?? new Set<string>();
			const rest = all.filter((key) => !current.has(key));
			if (rest.length > 0) next.set(page.title, new Set(rest));
		}
		onChange(next);
	};

	return (
		<div className="tmpl-tree">
			<div className="tmpl-tree-bar">
				<span className="hint">
					已选 {picked} / {total} 处（{pages.length} 页有命中）
				</span>
				<button type="button" onClick={() => setAll(true)}>
					全选
				</button>
				<button type="button" onClick={() => setAll(false)}>
					全不选
				</button>
				<button type="button" onClick={invert}>
					反选
				</button>
			</div>

			{pages.map((page) => {
				const pickedInPage = Math.min(selectedInPage(selected, page.title), pageItemCount(page));
				const all = pickedInPage === pageItemCount(page) && pageItemCount(page) > 0;
				return (
					<details className="tmpl-page" key={page.title} open>
						<summary>
							<input
								type="checkbox"
								checked={all}
								ref={(element) => {
									if (element) element.indeterminate = pickedInPage > 0 && !all;
								}}
								onChange={(event) => setPage(page, event.target.checked)}
								onClick={(event) => event.stopPropagation()}
							/>
							<span className="tmpl-page-title">{page.title}</span>
							<span className="hint">
								{pickedInPage} / {pageItemCount(page)}
							</span>
							{page.nearMisses.length > 0 && (
								<span className="tmpl-near">
									近失配：
									{page.nearMisses.map((miss) => `${miss.template}（规则 ${miss.opId}）`).join('、')}
								</span>
							)}
						</summary>

						<div className="tmpl-items">
							{page.additions.map((hit) => (
								<AdditionRow
									key={hit.key}
									hit={hit}
									checked={selected.get(page.title)?.has(hit.key) ?? false}
									onToggle={() => toggleItem(page.title, hit.key, !(selected.get(page.title)?.has(hit.key) ?? false))}
								/>
							))}
							{page.instances.map((hit) => (
								<InstanceRow
									key={hit.key}
									hit={hit}
									checked={selected.get(page.title)?.has(hit.key) ?? false}
									onToggle={() => toggleItem(page.title, hit.key, !(selected.get(page.title)?.has(hit.key) ?? false))}
								/>
							))}
							{page.misses.length > 0 && (
								<p className="hint tmpl-misses">
									未命中：
									{page.misses.map((miss) => `${miss.opId}（${miss.reason}）`).join('、')}
								</p>
							)}
						</div>
					</details>
				);
			})}
		</div>
	);
}
