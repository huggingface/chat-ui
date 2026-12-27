import { browser } from "$app/environment";
import { base } from "$app/paths";
import type { ReasoningEffort, StreamingMode } from "$lib/types/Settings";
import { applySettingsPatch, diffSettings, snapshotSettings } from "$lib/utils/settingsPatch";
import { getContext, setContext } from "svelte";
import { type Writable, writable, get } from "svelte/store";

type SettingsStore = {
	shareConversationsWithModelAuthors: boolean;
	welcomeModalSeen: boolean;
	welcomeModalSeenAt: Date | null;
	mlInternOnboardingSeen: boolean;
	activeModel: string;
	customPrompts: Record<string, string>;
	customPromptsEnabled: Record<string, boolean>;
	multimodalOverrides: Record<string, boolean>;
	toolsOverrides: Record<string, boolean>;
	artifactsOverrides: Record<string, boolean>;
	hidePromptExamples: Record<string, boolean>;
	providerOverrides: Record<string, string>;
	reasoningEffortOverrides: Record<string, ReasoningEffort>;
	reasoningOverrides: Record<string, boolean>;
	recentlySaved: boolean;
	streamingMode: StreamingMode;
	directPaste: boolean;
	hapticsEnabled: boolean;
	billingOrganization?: string;
	billingResourceGroup?: string;
};

type SettingsStoreWritable = Writable<SettingsStore> & {
	/** Saves now, unlike `set`; resolves to whether the server accepted the change. */
	instantSet: (settings: Partial<SettingsStore>) => Promise<boolean>;
	initValue: <K extends keyof SettingsStore>(
		key: K,
		nestedKey: string,
		value: string | boolean
	) => Promise<void>;
};

export function useSettingsStore() {
	return getContext<SettingsStoreWritable>("settings");
}

export function createSettingsStore(initialValue: Omit<SettingsStore, "recentlySaved">) {
	const baseStore = writable({ ...initialValue, recentlySaved: false });

	let timeoutId: NodeJS.Timeout;
	let showSavedOnNextSync = false;

	/**
	 * Last settings this tab knows to be stored: the loaded settings plus every
	 * change this tab has saved since. Saves send only the difference from it,
	 * so a tab never writes back stale copies of settings changed elsewhere.
	 */
	let baseline = snapshotSettings(initialValue);
	/** Serializes saves so each diff is computed after the previous save settled. */
	let saveQueue: Promise<unknown> = Promise.resolve();

	function enqueueSave(): Promise<boolean> {
		const run = saveQueue.then(() => saveChanges());
		saveQueue = run.catch(() => undefined);
		return run;
	}

	async function saveChanges(): Promise<boolean> {
		const patch = diffSettings(baseline, get(baseStore));
		if (Object.keys(patch).length === 0) return true;
		try {
			const response = await fetch(`${base}/settings`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ ...patch, partial: true }),
			});
			if (!response.ok) return false;
		} catch {
			return false;
		}
		baseline = applySettingsPatch(baseline, patch);
		return true;
	}

	function showSaved() {
		if (!showSavedOnNextSync) return;
		showSavedOnNextSync = false;
		// set savedRecently to true for 3s
		baseStore.update((s) => ({
			...s,
			recentlySaved: true,
		}));
		setTimeout(() => {
			baseStore.update((s) => ({
				...s,
				recentlySaved: false,
			}));
		}, 3000);
	}

	async function setSettings(settings: Partial<SettingsStore>) {
		baseStore.update((s) => ({
			...s,
			...settings,
		}));

		if (browser) {
			showSavedOnNextSync = true; // User edit, should show "Saved"
			clearTimeout(timeoutId);
			timeoutId = setTimeout(async () => {
				const saved = await enqueueSave();
				if (saved) showSaved();
				else showSavedOnNextSync = false;
			}, 300);
			// debounce server calls by 300ms
		}
	}

	async function initValue<K extends keyof SettingsStore>(
		key: K,
		nestedKey: string,
		value: string | boolean
	) {
		const currentStore = get(baseStore);
		const currentNestedObject = currentStore[key] as Record<string, string | boolean>;

		// Only initialize if undefined
		if (currentNestedObject?.[nestedKey] !== undefined) {
			return;
		}

		// Update the store
		const newNestedObject = {
			...(currentNestedObject || {}),
			[nestedKey]: value,
		};

		baseStore.update((s) => ({
			...s,
			[key]: newNestedObject,
		}));

		// Save to server (debounced) - note: we don't set showSavedOnNextSync
		if (browser) {
			clearTimeout(timeoutId);
			timeoutId = setTimeout(async () => {
				const saved = await enqueueSave();
				if (saved) showSaved();
				else showSavedOnNextSync = false;
			}, 300);
		}
	}
	async function instantSet(settings: Partial<SettingsStore>): Promise<boolean> {
		baseStore.update((s) => ({
			...s,
			...settings,
		}));

		if (!browser) return true;
		return enqueueSave();
	}

	const newStore = {
		subscribe: baseStore.subscribe,
		set: setSettings,
		instantSet,
		initValue,
		update: (fn: (s: SettingsStore) => SettingsStore) => {
			setSettings(fn(get(baseStore)));
		},
	} satisfies SettingsStoreWritable;

	setContext("settings", newStore);

	return newStore;
}
