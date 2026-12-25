/**
 * dsh-agy-cli — Plugins page settings panel (browser half).
 *
 * Attribution. Parts of this file are adapted, with their mechanism preserved,
 * from two MIT-licensed sources; the unchanged parts stay as close to the
 * originals as this plugin's data model allows:
 *   - dsh-zhihu-search/lib/client.js (MIT): the "plugins.bundle.config" card —
 *     useSyncExternalStore(form.subscribe, () => form.getSnapshot()),
 *     "status === 'ready' && writable" gating, commit only when dirty, ops shaped
 *     { op: 'set', path: [field], value } / { op: 'unset', path: [field] },
 *     await form.mutate(ops, snapshot.revision) with a falsy result throwing,
 *     the failure message rendered verbatim, snapshot.user?.[field] !== undefined
 *     driving a per-field Reset, and the inline style objects built on
 *     var(--dsw-alias-*) tokens.
 *   - amlyczz/dsh-agy-link/src/client/index.ts (MIT): the registration shape —
 *     "view === 'summary' → null", and the plugins.row.config key
 *     '<package name>#<row id>'.
 *
 * The quota block reuses this plugin's own routes (/plugins/agy-cli/status and
 * /plugins/agy-cli/pool/refresh-quota, both mounted by src/web/router.ts). It
 * keeps its own bounded fetch helpers instead of importing them from
 * client/index.ts on purpose: scripts/build-client.mjs fails the build on an
 * import cycle, and index.ts imports this module.
 */
import { modelFamilyOf } from '../common/pool-types.ts';
import { NS, zh } from './locales.ts';

type ReactLike = {
	createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
	useState: <S>(initial: S | (() => S)) => [S, (next: S | ((prev: S) => S)) => void];
	useEffect: (setup: () => void | (() => void), deps?: readonly unknown[]) => void;
	useRef: <S>(initial: S) => { current: S };
	useSyncExternalStore?: (subscribe: (onChange: () => void) => () => void, getSnapshot: () => unknown) => unknown;
};
const React = require('react') as ReactLike;
const h = React.createElement;

// Host controls: their colours come from the host's own theme tokens, so dark and
// light both stay readable without this file carrying a second copy of the palette.
// CommonJS on purpose — scripts/build-client.mjs keeps `@deepseek-ai/*` external and
// resolves it through the host `require` at runtime.
type PrimitiveComponent = (props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
type UiPrimitives = { Button: PrimitiveComponent; Input: PrimitiveComponent; SegmentedControl: PrimitiveComponent };
const { Button, Input, SegmentedControl } = require('@deepseek-ai/dsh-client-ui-primitives') as UiPrimitives;

const win = globalThis as unknown as {
	location?: { origin?: string };
	fetch?: (url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
};

export type Translate = (key: string, params?: Record<string, unknown>) => string;

// zh is the key source (locales.ts declares AgyLocaleKey = keyof typeof zh), so a
// key typo here falls back to the key text instead of throwing at render.
const fallbackTranslate: Translate = (key) => (zh as Record<string, string>)[key] ?? key;

// ---- settings form service (host: configForms) -----------------------------

interface BundleFormSnapshot {
	status?: string;
	writable?: boolean;
	revision?: number;
	/** Effective merged value of the plugin Config. */
	value?: Record<string, unknown>;
	/** Only the fields the user explicitly overrode in the profile patch. */
	user?: Record<string, unknown>;
	error?: { message?: string } | null;
}

interface BundleForm {
	getSnapshot(): BundleFormSnapshot;
	subscribe(onChange: () => void): () => void;
	mutate(ops: Array<Record<string, unknown>>, revision?: number): Promise<boolean> | boolean;
}

export const BUNDLE_NAME = 'dsh-agy-cli';
export const ENTRY_ID = 'dsh-agy-cli';
/** plugins.row.config keys are '<package name>#<row id>'; both are dsh-agy-cli. */
export const ROW_SLOT_KEY = 'dsh-agy-cli#dsh-agy-cli';

// ---- plugin status (quota block) -------------------------------------------

interface FamilyQuota {
	updatedAt?: number;
	remainingFraction?: number;
	resetTime?: string;
	weeklyFraction?: number;
	weeklyResetTime?: string;
}

interface QuotaAccount {
	alias?: string;
	email?: string;
	quotas?: Record<string, FamilyQuota>;
}

interface AgyStatusPayload {
	defaultModel?: string;
	quotaError?: 'unauthorized' | 'forbidden' | 'network' | 'timeout' | null;
	auth?: { message?: string };
	pool?: { accounts?: QuotaAccount[] };
}

const STATUS_ENDPOINT = '/plugins/agy-cli/status';
const REFRESH_ENDPOINT = '/plugins/agy-cli/pool/refresh-quota';
const base = win.location?.origin ?? '';
// The server's /status path waits up to 12 s for quota alone plus the model
// discovery budget. The old 5 s client cutoff aborted a cold open with
// "读不到额度状态" while the refresh button (no cutoff) succeeded.
const STATUS_TIMEOUT_MS = 30_000;

/** Same bounded read as client/index.ts getStatus(): a hung request must never pin the card in "loading". */
async function readStatus(timeoutMs = STATUS_TIMEOUT_MS): Promise<AgyStatusPayload | null> {
	try {
		const init: Record<string, unknown> = {};
		if (typeof AbortSignal !== 'undefined' && typeof (AbortSignal as { timeout?: unknown }).timeout === 'function') {
			init.signal = (AbortSignal as { timeout: (ms: number) => unknown }).timeout(timeoutMs);
		}
		const res = await win.fetch?.(base + STATUS_ENDPOINT, init);
		if (!res || !res.ok) return null;
		return (await res.json()) as AgyStatusPayload;
	} catch {
		return null;
	}
}

/** Mirrors client/index.ts postJson: an HTTP failure is surfaced, never toasted as success. */
async function postJson(path: string, body: Record<string, unknown>): Promise<any> {
	try {
		const res = await win.fetch?.(base + path, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		if (!res) return null;
		try {
			const payload = await res.json();
			if (!res.ok && payload !== null && typeof payload === 'object') {
				return { ok: false, ...(payload as Record<string, unknown>) };
			}
			return payload;
		} catch {
			return { ok: res.ok };
		}
	} catch {
		return null;
	}
}

// ---- styles (same tokens as the zhihu card) --------------------------------

const S = {
	panel: { display: 'flex', flexDirection: 'column', gap: 4 },
	form: { display: 'flex', flexDirection: 'column' },
	note: { margin: '12px 0 0', fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
	readOnly: { margin: '12px 0 0', fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
	group: { display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
	groupTitle: { margin: 0, fontSize: 13, fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
	groupBody: { display: 'flex', flexDirection: 'column', gap: 4 },
	summary: { cursor: 'pointer', fontSize: 13, fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
	field: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 0' },
	head: { display: 'flex', alignItems: 'center', gap: 8 },
	label: { flex: 1, minWidth: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
	badges: { display: 'inline-flex', alignItems: 'center', gap: 8 },
	toggleRow: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, fontSize: 13, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
	toggleLabel: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.5 },
	hint: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
	overridden: { fontSize: 11, lineHeight: 1.4, padding: '1px 6px', borderRadius: 4, color: 'var(--dsw-alias-label-secondary)', border: '0.5px solid var(--dsw-alias-border-l2)' },
	checkbox: { width: 16, height: 16, margin: 0, cursor: 'pointer', accentColor: 'var(--dsw-alias-brand-primary, #2563eb)' },
	reset: {
		fontSize: 11,
		lineHeight: 1.4,
		padding: '2px 8px',
		borderRadius: 4,
		cursor: 'pointer',
		color: 'var(--dsw-alias-label-secondary)',
		background: 'transparent',
		border: '0.5px solid var(--dsw-alias-border-l2)',
	},
	resetDisabled: { opacity: 0.5, cursor: 'default' },
	footer: { display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start', padding: '12px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
	failed: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'pre-wrap' },
	saved: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
	quota: { display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
	quotaHead: { display: 'flex', alignItems: 'center', gap: 8 },
	quotaTitle: { flex: 1, margin: 0, fontSize: 13, fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
	refresh: {
		fontSize: 11,
		lineHeight: 1.4,
		padding: '3px 10px',
		borderRadius: 5,
		cursor: 'pointer',
		color: 'var(--dsw-alias-label-secondary)',
		background: 'transparent',
		border: '0.5px solid var(--dsw-alias-border-l2)',
	},
	quotaAccount: { fontSize: 12.5, fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
	quotaLine: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, lineHeight: 1.5 },
	quotaLabel: { minWidth: 72, fontSize: 11.5, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
	barBg: { flex: 1, height: 6, borderRadius: 3, background: 'var(--dsw-alias-bg-layer-1)', border: '0.5px solid var(--dsw-alias-border-l2)', overflow: 'hidden' },
	barFill: { height: '100%', borderRadius: 3 },
	pct: { minWidth: 42, textAlign: 'right', fontSize: 12, fontWeight: 700, color: 'var(--dsw-alias-label-primary)' },
	resetText: { minWidth: 92, textAlign: 'right', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' },
	quotaFoot: { margin: 0, fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
	quotaBlock: { display: 'flex', flexDirection: 'column', gap: 4 },
} as const;

// ---- field schema (mirrors the Config in src/provider/config.ts) -----------

type FieldKind = 'boolean' | 'text' | 'number' | 'select';

interface FieldDef {
	readonly field: string;
	readonly kind: FieldKind;
	readonly options?: readonly string[];
}

interface GroupDef {
	readonly id: string;
	readonly fields: readonly FieldDef[];
	readonly advanced?: boolean;
}

const GROUPS: readonly GroupDef[] = [
	{ id: 'connection', fields: [{ field: 'enabled', kind: 'boolean' }] },
	{
		id: 'model',
		fields: [
			{ field: 'model', kind: 'text' },
			{ field: 'sessionMode', kind: 'select', options: ['resume', 'full'] },
			{ field: 'imageInput', kind: 'select', options: ['off', 'experimental'] },
			{ field: 'toolPolicy', kind: 'select', options: ['reject', 'agy-owned', 'dsh-owned'] },
		],
	},
	{
		id: 'limits',
		fields: [
			{ field: 'idleTimeoutMs', kind: 'number' },
			{ field: 'timeoutMs', kind: 'number' },
			{ field: 'maxConcurrent', kind: 'number' },
		],
	},
	{
		id: 'advanced',
		advanced: true,
		fields: [
			{ field: 'modelDiscovery', kind: 'select', options: ['auto', 'off'] },
			{ field: 'mcpBridge', kind: 'boolean' },
			{ field: 'promptContentLimitBytes', kind: 'number' },
			{ field: 'maxOutputBytes', kind: 'number' },
		],
	},
];

function fieldLabelKey(groupId: string, field: string): string {
	return 'bundle.' + groupId + '.' + field;
}

// ---- shared helpers --------------------------------------------------------

/** zhihu card shape: subscribe/getSnapshot through useSyncExternalStore. */
function useFormSnapshot(form: BundleForm): BundleFormSnapshot {
	const useSync = React.useSyncExternalStore;
	if (typeof useSync === 'function') {
		return useSync(
			(onChange: () => void) => form.subscribe(onChange),
			() => form.getSnapshot(),
		) as BundleFormSnapshot;
	}
	// Fallback for a host React without useSyncExternalStore.
	const [snapshot, setSnapshot] = React.useState<BundleFormSnapshot>(() => form.getSnapshot());
	React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form]);
	return snapshot;
}

function percentOf(fraction: number | undefined): number {
	if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return -1;
	return Math.max(0, Math.min(100, Math.round(fraction * 100)));
}

/** Same thresholds as renderQuotaBar in client/index.ts (index.ts:1077-1098). */
function tierOf(percent: number): { bar: string; text: string } {
	if (percent < 0) return { bar: 'var(--dsw-alias-border-l2, #cbd5e1)', text: 'var(--dsw-alias-label-tertiary)' };
	if (percent <= 20) return { bar: 'linear-gradient(90deg, #dc2626, #ef4444)', text: '#b91c1c' };
	if (percent <= 50) return { bar: 'linear-gradient(90deg, #d97706, #f59e0b)', text: '#b45309' };
	return { bar: 'linear-gradient(90deg, #059669, #10b981)', text: '#047857' };
}

function remainingText(t: Translate, iso: string | undefined): string {
	if (typeof iso !== 'string' || iso.trim() === '') return '';
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return '';
	const minutes = Math.max(0, Math.round((at - Date.now()) / 60000));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const mins = minutes % 60;
	if (days > 0) return days + t('duration.day') + ' ' + hours + t('duration.hour');
	if (hours > 0) return hours + t('duration.hour') + ' ' + mins + t('duration.minute');
	return mins + t('duration.minute');
}

function clockText(ms: number): string {
	try {
		return new Date(ms).toLocaleTimeString();
	} catch {
		return String(ms);
	}
}

function pickQuotaFamily(account: QuotaAccount | undefined, defaultModel: string | undefined): string | undefined {
	const quotas = account?.quotas ?? {};
	const preferred = defaultModel === undefined ? 'unknown' : modelFamilyOf(defaultModel);
	for (const key of [preferred, 'google', 'anthropic', 'openai']) {
		if (key === 'unknown') continue;
		if (quotas[key] !== undefined) return key;
	}
	return Object.keys(quotas)[0];
}

// ---- quota block -----------------------------------------------------------

function QuotaLine(props: { t: Translate; label: string; percent: number; resetAt: string | undefined }): unknown {
	const { t, label, percent, resetAt } = props;
	const tier = tierOf(percent);
	const remaining = remainingText(t, resetAt);
	return h('div', { style: S.quotaLine },
		h('span', { style: S.quotaLabel }, label),
		h('div', { style: S.barBg },
			h('div', { style: { ...S.barFill, width: (percent < 0 ? 100 : percent) + '%', background: tier.bar } }),
		),
		h('span', { style: { ...S.pct, color: tier.text } }, percent < 0 ? '—' : percent + '%'),
		remaining === '' ? null : h('span', { style: S.resetText }, '↻ ' + remaining),
	);
}

function QuotaSection(props: { t: Translate }): unknown {
	const { t } = props;
	const [status, setStatus] = React.useState<AgyStatusPayload | null>(null);
	const [loading, setLoading] = React.useState(true);
	const [busy, setBusy] = React.useState(false);
	const [failure, setFailure] = React.useState('');
	const [refreshedAt, setRefreshedAt] = React.useState<number | null>(null);
	const [elapsed, setElapsed] = React.useState(0);
	const alive = React.useRef(true);
	const seq = React.useRef(0);

	const sync = async (force: boolean): Promise<void> => {
		const run = ++seq.current;
		setBusy(true);
		setFailure('');
		try {
			if (force) {
				const result = await postJson(REFRESH_ENDPOINT, {});
				if (!alive.current || run !== seq.current) return;
				if (result === null || result.ok === false) {
					setFailure(t('bundle.quota.refreshFailed'));
					return;
				}
			}
			let payload = await readStatus();
			if (!alive.current || run !== seq.current) return;
			// A cold /status can miss even the widened deadline. Fall back to
			// the same forced-refresh path the button uses before declaring
			// the quota unreadable.
			if (payload === null && !force) {
				const result = await postJson(REFRESH_ENDPOINT, {});
				if (!alive.current || run !== seq.current) return;
				if (result === null || result.ok === false) {
					setFailure(t('bundle.quota.refreshFailed'));
					return;
				}
				payload = await readStatus();
				if (!alive.current || run !== seq.current) return;
			}
			if (payload === null) setFailure(t('bundle.quota.unavailable'));
			else { setStatus(payload); setRefreshedAt(Date.now()); }
		} finally {
			if (alive.current && run === seq.current) {
				setLoading(false);
				setBusy(false);
			}
		}
	};

	React.useEffect(() => {
		alive.current = true;
		void sync(false);
		return () => { alive.current = false; };
	}, []);

	React.useEffect(() => {
		if (!loading && !busy) return;
		const started = Date.now();
		setElapsed(0);
		const timer = (globalThis as any).setInterval(() => {
			if (alive.current) setElapsed(Math.floor((Date.now() - started) / 1000));
		}, 1000);
		return () => { (globalThis as any).clearInterval(timer); };
	}, [loading, busy]);

	const account = status?.pool?.accounts?.[0];
	const family = pickQuotaFamily(account, status?.defaultModel);
	const info = family === undefined ? undefined : account?.quotas?.[family];
	const pct5h = percentOf(info?.remainingFraction);
	const pctWeekly = percentOf(info?.weeklyFraction);
	const expired = status?.quotaError === 'unauthorized';
	const quotaFailed = status?.quotaError !== undefined && status?.quotaError !== null;
	const hasQuota = pct5h >= 0 || pctWeekly >= 0;
	const syncing = loading || busy;
	const syncNote = syncing
		? h('p', { style: S.note, role: 'status' }, t('bundle.quota.syncing', { seconds: elapsed }))
		: null;
	const quotaFootTime = info?.updatedAt ?? refreshedAt;
	const quotaErrorText = (quotaFailed && typeof status?.auth?.message === 'string' && status.auth.message !== '')
		? status.auth.message
		: t('bundle.quota.refreshFailed');
	const accountText = account === undefined
		? t('bundle.quota.noAccount')
		: (typeof account.alias === 'string' && account.alias.trim() !== ''
			? account.alias
			: (typeof account.email === 'string' && account.email.trim() !== '' ? account.email : t('bundle.quota.noAccount')));

	let body: unknown;
	if (failure !== '') {
		body = h('p', { style: S.failed, role: 'alert' }, failure);
	} else if (status === null) {
		body = syncing
			? syncNote
			: h('p', { style: S.note }, t('bundle.quota.unavailable'));
	} else if (expired) {
		body = h('p', { style: S.note }, t('bundle.quota.expired'));
	} else if (quotaFailed && !hasQuota) {
		body = h('p', { style: S.failed, role: 'alert' }, quotaErrorText);
	} else {
		body = h('div', { style: S.quotaBlock },
			quotaFailed ? h('p', { style: S.failed, role: 'alert' }, quotaErrorText) : null,
			syncNote,
			h('span', { style: S.quotaAccount }, accountText),
			h(QuotaLine, { t, label: t('bundle.quota.fiveHour'), percent: pct5h, resetAt: info?.resetTime }),
			h(QuotaLine, { t, label: t('bundle.quota.weekly'), percent: pctWeekly, resetAt: info?.weeklyResetTime }),
			h('p', { style: S.quotaFoot }, t('bundle.quota.lastRefreshed', { time: quotaFootTime === null || quotaFootTime === undefined ? t('bundle.quota.never') : clockText(quotaFootTime) })),
		);
	}

	return h('section', { style: S.quota },
		h('div', { style: S.quotaHead },
			h('h4', { style: S.quotaTitle }, t('bundle.quota.title')),
			h('button', {
				type: 'button',
				style: busy ? { ...S.refresh, ...S.resetDisabled } : S.refresh,
				disabled: busy,
				onClick: () => { void sync(true); },
			}, busy ? t('bundle.quota.refreshing') : t('bundle.quota.refresh')),
		),
		body,
	);
}

// ---- settings card ---------------------------------------------------------

function BundleConfigSection(props: { form: BundleForm; t: Translate }): unknown {
	const { form, t } = props;
	const snapshot = useFormSnapshot(form);
	const [draft, setDraft] = React.useState<Record<string, unknown>>({});
	const [saving, setSaving] = React.useState(false);
	const [failed, setFailed] = React.useState('');
	const [saved, setSaved] = React.useState(false);

	const status = typeof snapshot.status === 'string' ? snapshot.status : 'loading';
	const writable = status === 'ready' && snapshot.writable === true;
	const configured = (snapshot.value ?? {}) as Record<string, unknown>;
	const overridden = (snapshot.user ?? {}) as Record<string, unknown>;
	const statusError = snapshot.error !== null && snapshot.error !== undefined
		&& typeof snapshot.error === 'object' && typeof snapshot.error.message === 'string'
		? snapshot.error.message
		: '';

	const has = (field: string): boolean => Object.prototype.hasOwnProperty.call(draft, field);
	const current = (field: string): unknown => (has(field) ? draft[field] : configured[field]);
	const stage = (field: string, value: unknown): void => {
		setSaved(false);
		setDraft((previous) => ({ ...previous, [field]: value }));
	};

	const save = async (): Promise<void> => {
		setSaving(true);
		setFailed('');
		setSaved(false);
		try {
			const ops: Array<Record<string, unknown>> = [];
			for (const group of GROUPS) {
				for (const def of group.fields) {
					if (!has(def.field)) continue;
					const raw = draft[def.field];
					const unset = { op: 'unset', path: [def.field] };
					if (def.kind === 'boolean') {
						ops.push({ op: 'set', path: [def.field], value: raw === true });
						continue;
					}
					if (def.kind === 'select') {
						if (typeof raw === 'string' && raw !== '') ops.push({ op: 'set', path: [def.field], value: raw });
						else ops.push(unset);
						continue;
					}
					if (def.kind === 'number') {
						if (raw === '' || raw === undefined || raw === null) {
							ops.push(unset);
							continue;
						}
						const parsed = Number(raw);
						if (!Number.isFinite(parsed)) throw new Error(t('bundle.invalidNumber') + ' (' + def.field + ' = ' + String(raw) + ')');
						ops.push({ op: 'set', path: [def.field], value: parsed });
						continue;
					}
					const text = typeof raw === 'string' ? raw.trim() : '';
					if (text === '') ops.push(unset);
					else ops.push({ op: 'set', path: [def.field], value: text });
				}
			}
			if (ops.length === 0) {
				setDraft({});
				return;
			}
			const accepted = await form.mutate(ops, snapshot.revision);
			if (accepted === false) throw new Error(t('bundle.saveRejected'));
			setDraft({});
			setSaved(true);
		} catch (error) {
			setFailed(error instanceof Error ? error.message : String(error));
		} finally {
			setSaving(false);
		}
	};

	const renderField = (group: GroupDef, def: FieldDef): unknown => {
		const id = 'agy-cli-bundle-' + def.field;
		const value = current(def.field);
		const isOverridden = overridden[def.field] !== undefined;
		const disabled = !writable || saving;
		const label = t(fieldLabelKey(group.id, def.field));
		const hint = t(fieldLabelKey(group.id, def.field) + '.hint');
		const resetButton = isOverridden
			? h('button', {
				type: 'button',
				style: disabled ? { ...S.reset, ...S.resetDisabled } : S.reset,
				disabled,
				title: t('bundle.resetHint'),
				onClick: () => stage(def.field, undefined),
			}, t('bundle.reset'))
			: null;

		if (def.kind === 'boolean') {
			return h('div', { key: def.field, style: S.field },
				h('div', { style: S.toggleRow },
					h('label', { style: S.toggleLabel, htmlFor: id }, label),
					h('span', { style: S.badges },
						resetButton,
						h('input', {
							id,
							type: 'checkbox',
							checked: value === true,
							disabled,
							style: S.checkbox,
							onChange: (event: any) => stage(def.field, event?.target?.checked === true),
						}),
					),
				),
				h('p', { style: S.hint }, hint),
			);
		}

		let control: unknown;
		if (def.kind === 'select') {
			const options = def.options ?? [];
			const selected = typeof value === 'string' && options.indexOf(value) !== -1 ? value : '';
			const segments: Array<{ value: string; label: string }> = options.map((option) => ({
				value: option,
				label: t('bundle.opt.' + option),
			}));
			// The old <select> only offered an empty option when the current value was
			// not a candidate. Keep it: SegmentedControl derives the selection
			// indicator from options.findIndex, so -1 sends the indicator off-screen
			// and makes the whole tablist unreachable by keyboard.
			if (selected === '') segments.unshift({ value: '', label: '—' });
			control = h(SegmentedControl, {
				id,
				value: selected,
				options: segments,
				label,
				disabled,
				onChange: (next: string) => stage(def.field, next),
			});
		} else {
			control = h(Input, {
				id,
				type: def.kind === 'number' ? 'number' : 'text',
				value: typeof value === 'number' ? String(value) : (typeof value === 'string' ? value : ''),
				disabled,
				spellCheck: false,
				onChange: (event: any) => stage(def.field, event?.target?.value ?? ''),
			});
		}

		return h('div', { key: def.field, style: S.field },
			h('div', { style: S.head },
				// A tablist has no single control for htmlFor to point at, so the select
			// fields carry their title as aria-label inside SegmentedControl.
			def.kind === 'select'
				? h('span', { style: S.label }, label)
				: h('label', { style: S.label, htmlFor: id }, label),
				isOverridden ? h('span', { style: S.overridden }, t('bundle.overridden')) : null,
				resetButton,
			),
			control,
			h('p', { style: S.hint }, hint),
		);
	};

	const renderGroup = (group: GroupDef): unknown => {
		const fields = group.fields.map((def) => renderField(group, def));
		if (group.advanced === true) {
			return h('details', { key: group.id, style: S.group },
				h('summary', { style: S.summary }, t('bundle.' + group.id + '.title')),
				h('div', { style: S.groupBody }, fields),
			);
		}
		return h('section', { key: group.id, style: S.group },
			h('h4', { style: S.groupTitle }, t('bundle.' + group.id + '.title')),
			h('div', { style: S.groupBody }, fields),
		);
	};

	const dirty = Object.keys(draft).length > 0;
	const footer = h('div', { style: S.footer },
		failed === '' ? null : h('p', { style: S.failed, role: 'alert' }, failed),
		saved ? h('p', { style: S.saved, role: 'status' }, t('bundle.saved')) : null,
		h(Button, {
			variant: 'primary',
			size: 'sm',
			disabled: !dirty || saving,
			onClick: () => { void save(); },
		}, saving ? t('bundle.saving') : t('bundle.save')),
	);

	return h('div', { style: S.panel },
		h(QuotaSection, { t }),
		writable
			? h('div', { style: S.form }, GROUPS.map(renderGroup), footer)
			: h('div', { style: S.form },
				h('p', { style: status === 'loading' ? S.note : S.readOnly, role: 'status' },
					t(status === 'loading' ? 'bundle.loading' : 'bundle.readOnly')),
				statusError === '' ? null : h('p', { style: S.failed, role: 'alert' }, statusError),
			),
	);
}

// ---- registration ----------------------------------------------------------

function registerSlot(ctx: any, slotName: string, key: string, Component: (seat?: any) => unknown): void {
	try {
		ctx.slots.inject(slotName, () => ctx.slots.register({ name: slotName, key, locale: NS }, Component));
	} catch (error) {
		// An unknown slot on an older host must not abort the other registration.
		console.warn('[dsh-agy-cli] slot registration skipped for ' + slotName + ':', error);
	}
}

/**
 * Registers this bundle's Plugins-page detail panel: the host renders the
 * description from package.json, this module adds the quota block and the group
 * settings form. Quiet degradation: without a configForms service the inject
 * callback never runs, so nothing is registered and the client keeps working.
 */
export function installBundleConfig(ctx: any): void {
	if (ctx === null || ctx === undefined) return;
	if (typeof ctx.inject !== 'function') return;
	if (ctx.slots === undefined || ctx.slots === null || typeof ctx.slots.inject !== 'function') return;
	ctx.inject(['configForms'], (scoped: any) => {
		let resolved: BundleForm | undefined;
		try {
			const candidate = scoped?.configForms?.get?.(ENTRY_ID);
			if (candidate !== null && candidate !== undefined && typeof candidate.getSnapshot === 'function') {
				resolved = candidate as BundleForm;
			}
		} catch (error) {
			console.warn('[dsh-agy-cli] config form unavailable:', error);
			resolved = undefined;
		}
		if (resolved === undefined) return;
		const form: BundleForm = resolved;
		// Both slots render the same card; the list row must stay compact, so a
		// summary view renders nothing (dsh-agy-link shape).
		const Component = (seat?: any): unknown => {
			if (seat !== null && seat !== undefined && seat.view === 'summary') return null;
			const t: Translate = typeof seat?.t === 'function' ? (seat.t as Translate) : fallbackTranslate;
			return h(BundleConfigSection, { form, t });
		};
		registerSlot(ctx, 'plugins.bundle.config', BUNDLE_NAME, Component);
		registerSlot(ctx, 'plugins.row.config', ROW_SLOT_KEY, Component);
	});
}

