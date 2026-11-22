import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import type { ThemeColor } from "../theme/schema";

/** Canonical display ordering of built-in model roles. */
export type ModelRole =
	| "default"
	| "smol"
	| "slow"
	| "vision"
	| "plan"
	| "commit"
	| "tiny"
	| "memory"
	| "task"
	| "advisor"
	| "widget"
	| "image"
	| "web"
	| "speech"
	| "dictation"
	| "judge";

export const MODEL_ROLE_IDS: ModelRole[] = [
	"default",
	"smol",
	"slow",
	"vision",
	"plan",
	"commit",
	"tiny",
	"memory",
	"task",
	"advisor",
	"widget",
	"image",
	"web",
	"speech",
	"dictation",
	"judge",
];

export const CHAT_MODEL_ROLE_IDS: ModelRole[] = [
	"default",
	"smol",
	"slow",
	"vision",
	"plan",
	"commit",
	"tiny",
	"memory",
	"task",
	"advisor",
	"widget",
];

export const KIND_ROLE_IDS: ModelRole[] = ["image", "web", "speech", "dictation", "judge"];

/** Role metadata shown in model selectors. */
export interface ModelBrowserRoleInfo {
	tag?: string;
	name: string;
	color?: ThemeColor;
	hidden?: boolean;
	section: "chat" | "kind";
	accepts(model: Model): boolean;
}

/** Role lookup used for scoped model resolution. */
export interface ModelRoleLookup {
	getModelRole(role: string): string | undefined;
}

/** Read-only catalog surface consumed by model browsers. */
export interface ModelBrowserRegistry {
	getError(): unknown;
	getAvailable(kind?: ModelKind | "all"): Model[];
	getAll(kind?: ModelKind | "all"): Model[];
}
