// 模板批处理页：来源 → 操作 → 扫描 → 勾选 → 执行。
//
// 与文本替换页的区别：改动的单位是「模板实例」（某页第几个 {{XX}}），
// 所以扫描结果必须逐实例列出、逐实例勾选；执行时按页合并成一次编辑。
import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { LogView } from '../components/LogView';
import { NamespaceFilter } from '../components/NamespaceFilter';
import { ProgressPanel } from '../components/ProgressPanel';
import { TemplateScanTree } from '../components/TemplateScanTree';
import { useTaskRun, type TaskDoneInfo } from '../hooks/useTaskRun';
import {
	ACTION_OPTIONS,
	POSITION_OPTIONS,
	decodeTemplateRuleset,
	describeOperation,
	emptyOperation,
	emptyTemplateRuleset,
	encodeTemplateRuleset,
	validateTemplateRulesetForm,
	type TemplateOperationForm,
	type TemplateRulesetForm,
} from '../templateRulesetCodec';
import type { BatchAction, NamespaceInfo, TaskDescriptor, TemplateScanSlice } from '../types';

/** 一页最多取多少条命中（服务端上限 1000） */
const PAGE_LIMIT = 1000;

/** 模板批处理页 */
export function TemplateBatchPage(): React.JSX.Element {
	const [form, setForm] = useState<TemplateRulesetForm>(emptyTemplateRuleset);
	const [descriptor, setDescriptor] = useState<TaskDescriptor | null>(null);
	const [notice, setNotice] = useState<{ text: string; kind: 'info' | 'error' } | null>(null);
	const [slice, setSlice] = useState<TemplateScanSlice | null>(null);
	const [scanFile, setScanFile] = useState<string | null>(null);
	const [selected, setSelected] = useState<Map<string, Set<string>>>(new Map());
	const [resetCheckpoint, setResetCheckpoint] = useState(false);
	const [namespaces, setNamespaces] = useState<NamespaceInfo[]>([]);
	// JSON 原文面板：规则集是唯一来源，给一个能整体复制/粘贴的出口
	const [jsonOpen, setJsonOpen] = useState(false);
	const [jsonText, setJsonText] = useState('');

	const { task, events, busy, error, start, abort } = useTaskRun(handleDone);
	const running = task?.status === 'running';

	// 命名空间列表随站点切换重新拉取；筛选编号保留（编号在各站通用，名称以当前站为准）
	useEffect(() => {
		let alive = true;
		api.namespaces(form.wiki)
			.then((result) => {
				if (alive) setNamespaces(result.namespaces);
			})
			.catch((reason: unknown) => {
				if (alive) setNotice({ text: reason instanceof ApiError ? reason.message : '加载命名空间失败', kind: 'error' });
			});
		return () => {
			alive = false;
		};
	}, [form.wiki]);

	/** 扫描跑完后自动载入结果并全选，省掉一次点击 */
	function handleDone(info: TaskDoneInfo): void {
		if (info.resultFile === undefined) return;
		const name = info.resultFile;
		void api.templateScans
			.page(name, 0, PAGE_LIMIT)
			.then((result) => {
				setSlice(result);
				setScanFile(name);
				const all = new Map<string, Set<string>>();
				for (const page of result.pages) {
					all.set(page.title, new Set([...page.instances.map((hit) => hit.key), ...page.additions.map((hit) => hit.key)]));
				}
				setSelected(all);
			})
			.catch((reason: unknown) => {
				setNotice({ text: reason instanceof ApiError ? reason.message : '读取扫描结果失败', kind: 'error' });
			});
	}

	// 取描述符：运行按钮据此拼命令行（服务端会自动注入 --config-file 与进度开关）
	useEffect(() => {
		let alive = true;
		api.descriptors()
			.then((result) => {
				if (alive) setDescriptor(result.descriptors.find((item) => item.id === 'template-batch') ?? null);
			})
			.catch(() => {
				// 登录门已在 App 处理
			});
		return () => {
			alive = false;
		};
	}, []);

	/** 改一条操作 */
	const patchOperation = useCallback((index: number, patch: Partial<TemplateOperationForm>): void => {
		setForm((prev) => ({ ...prev, operations: prev.operations.map((item, i) => (i === index ? { ...item, ...patch } : item)) }));
	}, []);

	/** 移动一条操作 */
	const moveOperation = useCallback((index: number, delta: number): void => {
		setForm((prev) => {
			const next = [...prev.operations];
			const target = index + delta;
			if (target < 0 || target >= next.length) return prev;
			const [item] = next.splice(index, 1);
			next.splice(target, 0, item!);
			return { ...prev, operations: next };
		});
	}, []);

	/** 启动扫描 */
	const startScan = async (): Promise<void> => {
		if (descriptor === null) return;
		const problems = validateTemplateRulesetForm(form);
		if (problems.length > 0) {
			setNotice({ text: `先修好这些再扫描：${problems.join('；')}`, kind: 'error' });
			return;
		}
		setNotice(null);
		await start({ descriptorId: descriptor.id, values: { '--scan-only': true }, rulesetContent: encodeTemplateRuleset(form) });
	};

	/** 执行勾选的实例/页 */
	const startRun = async (dryRun: boolean): Promise<void> => {
		if (descriptor === null) return;
		if (slice === null) {
			setNotice({ text: '先扫描一次，勾选要改的实例后再执行。', kind: 'error' });
			return;
		}
		const items: Array<{ page: string; kind: 'instance' | 'addition'; opId: string; occurrence?: number; fingerprint?: string }> = [];
		// 扫描时的实例指纹：执行阶段据此判断「页面在勾选之后有没有被改过」
		const fingerprints = new Map<string, string>();
		for (const page of slice.pages) {
			for (const hit of page.instances) fingerprints.set(`${page.title}\u0000${hit.key}`, hit.fingerprint);
		}
		for (const [page, keys] of selected) {
			for (const key of keys) {
				const [opId, occurrence] = key.split('#');
				if (opId === undefined || occurrence === undefined) continue;
				if (occurrence === 'add') items.push({ page, kind: 'addition', opId });
				else items.push({ page, kind: 'instance', opId, occurrence: Number(occurrence), fingerprint: fingerprints.get(`${page}\u0000${key}`) });
			}
		}
		if (items.length === 0) {
			setNotice({ text: '还没有勾选任何一处。', kind: 'error' });
			return;
		}
		const values: Record<string, boolean> = {};
		if (dryRun) values['--dry-run'] = true;
		if (resetCheckpoint) values['--reset'] = true;
		setNotice(null);
		await start({
			descriptorId: descriptor.id,
			values,
			rulesetContent: encodeTemplateRuleset(form),
			submitInstances: {
				version: 1,
				wiki: form.wiki,
				scanFile: scanFile ?? undefined,
				fingerprint: slice.meta.fingerprint,
				rulesetHash: slice.meta.rulesetHash,
				items,
			},
		});
	};

	/** 载入最近一次扫描结果（刷新页面后可继续勾选） */
	const loadLatestScan = async (): Promise<void> => {
		try {
			const list = await api.templateScans.list();
			const latest = list.scans[0];
			if (latest === undefined) {
				setNotice({ text: '还没有扫描结果，先点「扫描」。', kind: 'error' });
				return;
			}
			const name = `tmpl_${latest.wiki}_${latest.fingerprint.slice(0, 12)}.json`;
			const result = await api.templateScans.page(name, 0, PAGE_LIMIT);
			setSlice(result);
			setScanFile(name);
			setSelected(new Map());
			setNotice({ text: `已载入 ${new Date(result.meta.createdAt).toLocaleString()} 的扫描结果。`, kind: 'info' });
		} catch (reason) {
			setNotice({ text: reason instanceof ApiError ? reason.message : '载入扫描结果失败', kind: 'error' });
		}
	};

	return (
		<section className="template-batch-page">
			<h3>页面来源</h3>
			<div className="field">
				<label htmlFor="tb-pages">显式页面（一行一个，可留空）</label>
				<textarea id="tb-pages" rows={3} value={form.pages} onChange={(event) => setForm((prev) => ({ ...prev, pages: event.target.value }))} />
			</div>
			<div className="tb-grid">
				<div className="field">
					<label htmlFor="tb-cats">分类（一行一个，只展开直属成员）</label>
					<textarea id="tb-cats" rows={2} value={form.categories} onChange={(event) => setForm((prev) => ({ ...prev, categories: event.target.value }))} />
				</div>
				<div className="field">
					<label htmlFor="tb-embedded">嵌入指定模板的页面（一行一个模板名）</label>
					<textarea id="tb-embedded" rows={2} value={form.embeddedIn} onChange={(event) => setForm((prev) => ({ ...prev, embeddedIn: event.target.value }))} />
				</div>
			</div>
			<div className="field">
				<label htmlFor="tb-exclude">排除页面（一行一个，从上面三个来源里扣掉）</label>
				<textarea id="tb-exclude" rows={2} value={form.excludePages} onChange={(event) => setForm((prev) => ({ ...prev, excludePages: event.target.value }))} />
			</div>
			<h3>筛选（可选，扫描前生效）</h3>
			<p className="hint">筛选在收集页面之后、抓取正文之前执行：被筛掉的页面不会扫描，也不计入扫过页数；不设筛选则保持原样。</p>
			<div className="field">
				<label>命名空间（不勾选 = 不限）</label>
				<NamespaceFilter
					namespaces={namespaces}
					selected={form.filterNamespaces}
					disabled={running}
					onChange={(filterNamespaces) => setForm((prev) => ({ ...prev, filterNamespaces }))}
				/>
			</div>
			<div className="field">
				<label htmlFor="tb-filter-cats">分类筛选（一行一个，只保留属于所列任一分类的页面；留空不限）</label>
				<textarea
					id="tb-filter-cats"
					rows={2}
					value={form.filterCategories}
					onChange={(event) => setForm((prev) => ({ ...prev, filterCategories: event.target.value }))}
				/>
				<span className="hint">只展开直属成员，不含子分类与文件；与上面的分类来源取交集。</span>
			</div>
			<div className="tb-grid">
				<div className="field">
					<label htmlFor="tb-wiki">目标站点</label>
					<select id="tb-wiki" value={form.wiki} onChange={(event) => setForm((prev) => ({ ...prev, wiki: event.target.value === 'cm' ? 'cm' : 'zh' }))}>
						<option value="zh">萌娘百科</option>
						<option value="cm">共享站</option>
					</select>
				</div>
				<div className="field">
					<label htmlFor="tb-interval">编辑间隔（毫秒）</label>
					<input id="tb-interval" type="number" min={0} value={form.interval} onChange={(event) => setForm((prev) => ({ ...prev, interval: Number(event.target.value) }))} />
				</div>
				<div className="field">
					<label htmlFor="tb-summary">编辑摘要（留空则自动生成）</label>
					<input id="tb-summary" type="text" value={form.summary} onChange={(event) => setForm((prev) => ({ ...prev, summary: event.target.value }))} />
				</div>
			</div>

			<h3>操作（按顺序逐页应用）</h3>
			<p className="hint">
				模板名按字面写进页面：写 <code>维护</code> 就生成 <code>{'{{维护}}'}</code>，写 <code>Template:维护</code> 就保留前缀。匹配时首字母不分大小写、其余敏感，不展开重定向别名。
			</p>
			{form.operations.map((operation, index) => (
				<div className="tmpl-op" key={operation.id}>
					<div className="tmpl-op-head">
						<select
							value={operation.action}
							onChange={(event) => patchOperation(index, { action: event.target.value as BatchAction })}
							aria-label="操作类型"
						>
							{ACTION_OPTIONS.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
						<input
							type="text"
							placeholder="模板名"
							value={operation.template}
							onChange={(event) => patchOperation(index, { template: event.target.value })}
							aria-label="模板名"
						/>
						<span className="hint tmpl-op-summary">{describeOperation(operation)}</span>
						<button type="button" disabled={index === 0} onClick={() => moveOperation(index, -1)}>
							上移
						</button>
						<button type="button" disabled={index === form.operations.length - 1} onClick={() => moveOperation(index, 1)}>
							下移
						</button>
						<button type="button" onClick={() => setForm((prev) => ({ ...prev, operations: prev.operations.filter((_, i) => i !== index) }))}>
							删除
						</button>
					</div>

					{operation.action === 'add' && (
						<div className="tmpl-op-body">
							<textarea
								rows={2}
								placeholder="参数：每行一个 键=值（留空则插入无参模板）"
								value={operation.paramsText}
								onChange={(event) => patchOperation(index, { paramsText: event.target.value })}
							/>
							<input
								type="text"
								placeholder="或直接粘贴现成 wikitext（如 {{维护|日期=2026-12}}）"
								value={operation.raw}
								onChange={(event) => patchOperation(index, { raw: event.target.value })}
							/>
							<div className="tmpl-op-row">
								<select value={operation.position} onChange={(event) => patchOperation(index, { position: event.target.value })} aria-label="落点">
									{POSITION_OPTIONS.map((option) => (
										<option key={option.value} value={option.value}>
											{option.label}
										</option>
									))}
								</select>
								{operation.position === 'after' && (
									<input
										type="text"
										placeholder="紧跟哪个模板之后"
										value={operation.afterTemplate}
										onChange={(event) => patchOperation(index, { afterTemplate: event.target.value })}
									/>
								)}
							</div>
						</div>
					)}

					{operation.action !== 'add' && operation.action !== 'remove' && (
						<div className="tmpl-op-body">
							<div className="tmpl-op-row">
								<input
									type="text"
									placeholder="参数名（逗号分隔表示多候选，首个命中生效）"
									value={operation.paramText}
									onChange={(event) => patchOperation(index, { paramText: event.target.value })}
								/>
								{(operation.action === 'set' || operation.action === 'append') && (
									<input
										type="text"
										placeholder="值"
										value={operation.value}
										onChange={(event) => patchOperation(index, { value: event.target.value })}
									/>
								)}
								{operation.action === 'append' && (
									<input
										type="text"
										placeholder="追加分隔符（可空）"
										value={operation.separator}
										onChange={(event) => patchOperation(index, { separator: event.target.value })}
									/>
								)}
							</div>
							{operation.action === 'regexReplace' && (
								<div className="tmpl-op-row">
									<input
										type="text"
										placeholder="正则（可写 /源/标志）"
										value={operation.pattern}
										onChange={(event) => patchOperation(index, { pattern: event.target.value })}
									/>
									<input
										type="text"
										placeholder="替换串（$1 可用）"
										value={operation.replace}
										onChange={(event) => patchOperation(index, { replace: event.target.value })}
									/>
								</div>
							)}
						</div>
					)}
				</div>
			))}
			<div className="tb-actions">
				<button type="button" onClick={() => setForm((prev) => ({ ...prev, operations: [...prev.operations, emptyOperation('add', prev.operations.length + 1)] }))}>
					添加操作
				</button>
				<button
					type="button"
					onClick={() => {
						setJsonText(encodeTemplateRuleset(form));
						setJsonOpen((open) => !open);
					}}
				>
					{jsonOpen ? '收起 JSON' : '查看 / 导入 JSON'}
				</button>
			</div>

			{jsonOpen && (
				<div className="field">
					<label htmlFor="tb-json">规则集 JSON（可直接粘贴替换，导入后按表单继续编辑）</label>
					<textarea id="tb-json" rows={12} value={jsonText} onChange={(event) => setJsonText(event.target.value)} />
					<div className="tb-actions">
						<button type="button" onClick={() => setForm(decodeTemplateRuleset(jsonText))}>
							按这段 JSON 覆盖表单
						</button>
						<button type="button" onClick={() => setJsonText(encodeTemplateRuleset(form))}>
							用表单重新生成
						</button>
					</div>
				</div>
			)}

			{notice !== null && <p className={notice.kind === 'error' ? 'error' : 'hint'}>{notice.text}</p>}
			{error !== null && <p className="error">{error}</p>}

			<h3>扫描与执行</h3>
			<div className="tb-actions">
				<button type="button" disabled={running || busy || descriptor === null} onClick={() => void startScan()}>
					扫描
				</button>
				<button type="button" disabled={running || busy} onClick={() => void loadLatestScan()}>
					载入最近扫描
				</button>
				<label>
					<input type="checkbox" checked={resetCheckpoint} disabled={running} onChange={(event) => setResetCheckpoint(event.target.checked)} />
					丢弃断点
				</label>
				<button type="button" disabled={running || busy || slice === null} onClick={() => void startRun(true)}>
					空跑选中
				</button>
				<button type="button" className="primary" disabled={running || busy || slice === null} onClick={() => void startRun(false)}>
					执行选中
				</button>
			</div>

			<ProgressPanel task={task} events={events} onAbort={() => void abort()} aborting={busy && running} />

			{slice !== null && (
				<>
					<p className="hint">
						扫描于 {new Date(slice.meta.createdAt).toLocaleString()}，扫过 {slice.meta.scanned} 页，{slice.meta.hitCount} 处命中。
						执行按页合并成一次编辑，逐页结果与 diff 到<a href="#/history">历史页</a>看。
					</p>
					<TemplateScanTree pages={slice.pages} selected={selected} onChange={setSelected} />
				</>
			)}

			<LogView events={events} />
		</section>
	);
}
