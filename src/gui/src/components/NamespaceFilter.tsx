// 模板批处理的命名空间筛选复选框：只做筛选，不带镜像同步入口。
import type { NamespaceInfo } from '../types';

interface NamespaceFilterProps {
	namespaces: NamespaceInfo[];
	selected: number[];
	onChange: (selected: number[]) => void;
	disabled?: boolean;
}

/** 命名空间复选框组（只列可承载页面的命名空间） */
export function NamespaceFilter({ namespaces, selected, onChange, disabled = false }: NamespaceFilterProps): React.JSX.Element {
	const selectedSet = new Set(selected);
	const toggle = (id: number, checked: boolean): void => {
		onChange(checked ? [...selected, id] : selected.filter((item) => item !== id));
	};
	const visible = namespaces.filter((ns) => ns.id >= 0);
	return (
		<div className="ns-grid">
			{visible.length === 0 && <p className="hint">正在加载命名空间…</p>}
			{visible.map((ns) => (
				<label className="ns-item" key={ns.id}>
					<input type="checkbox" checked={selectedSet.has(ns.id)} disabled={disabled} onChange={(event) => toggle(ns.id, event.target.checked)} />
					<span>{ns.label}</span>
				</label>
			))}
		</div>
	);
}
