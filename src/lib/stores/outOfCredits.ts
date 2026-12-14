import { writable } from "svelte/store";
import type { OutOfCreditsFlag } from "$lib/utils/outOfCredits";

/** the last turn hit an out of credits 402 and nothing has streamed since */
export const outOfCredits = writable<OutOfCreditsFlag | null>(null);
