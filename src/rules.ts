import * as path from 'path';
import * as vscode from 'vscode';

export const VIEW_TYPE = 'clickToOpenExternally.open';

export interface Rule {
  extensions: string[];
  app: string;
  args?: string[];
}

/** ".xlsx" "xlsx" "*.xlsx" を "xlsx" にそろえる */
export function normalizeExt(ext: string): string {
  return ext.trim().toLowerCase().replace(/^\*?\./, '');
}

/** clickToOpenExternally.apps（Settings 画面で編集する { 拡張子: アプリ }）をルールにする */
export function appsToRules(apps: unknown): Rule[] {
  if (!apps || typeof apps !== 'object' || Array.isArray(apps)) {
    return [];
  }
  return Object.entries(apps as Record<string, unknown>)
    .filter((e): e is [string, string] => normalizeExt(e[0]) !== '' && typeof e[1] === 'string' && e[1].trim() !== '')
    .map(([ext, app]) => ({ extensions: [ext], app }));
}

/**
 * apps と rules を合わせたルール。findRule は同じ長さなら先のルールを採るので、
 * apps を rules より、apps の中ではワークスペース設定をユーザー設定より先に並べる
 * （".xlsx" と "xlsx" のように表記が違うキーはマージで上書きされないため、get ではなく inspect で順をつける）。
 */
export function getRules(): Rule[] {
  const cfg = vscode.workspace.getConfiguration('clickToOpenExternally');
  const a = cfg.inspect<unknown>('apps');
  const apps = [a?.workspaceFolderValue, a?.workspaceValue, a?.globalValue, a?.defaultValue].flatMap(appsToRules);
  const raw = cfg.get<unknown>('rules');
  const rules = Array.isArray(raw)
    ? raw.filter(
        (r): r is Rule => !!r && Array.isArray(r.extensions) && typeof r.app === 'string' && r.app.trim() !== ''
      )
    : [];
  return [...apps, ...rules];
}

/** 拡張子の一覧（正規化・重複除去済み） */
export function ruleExtensions(rules: Rule[]): string[] {
  const set = new Set<string>();
  for (const r of rules) {
    for (const e of r.extensions) {
      const n = normalizeExt(e);
      if (n) {
        set.add(n);
      }
    }
  }
  return [...set];
}

/**
 * ファイル名に一致するルールを返す。".tar.gz" のような複合拡張子も考慮し、長い一致を優先する。
 * 一致しなければ OS 既定アプリのルールを返す。
 */
export function findRule(fileName: string, rules: Rule[] = getRules()): Rule {
  const base = path.basename(fileName).toLowerCase();
  let best: { rule: Rule; len: number } | undefined;
  for (const r of rules) {
    for (const e of r.extensions) {
      const n = normalizeExt(e);
      if (n && base.endsWith('.' + n) && (!best || n.length > best.len)) {
        best = { rule: r, len: n.length };
      }
    }
  }
  return best?.rule ?? { extensions: [], app: 'default' };
}
