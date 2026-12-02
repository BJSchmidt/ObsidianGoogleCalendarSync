// Minimal stand-in for the 'obsidian' module, which only exists inside the
// Obsidian app. Tests only call pure helpers, so empty classes are enough.
export class Notice { constructor(..._args: unknown[]) {} }
export class Plugin {}
export class PluginSettingTab {}
export class Modal {}
export class Setting {}
export class TFile {}
export class TFolder {}
export class ItemView {}
export class BasesView {}
export function normalizePath(p: string): string { return p; }
