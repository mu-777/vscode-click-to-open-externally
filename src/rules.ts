import * as path from 'path';
import * as vscode from 'vscode';

export const VIEW_TYPE = 'externalOpener.open';

export interface Rule {
  extensions: string[];
  app: string;
  args?: string[];
}

export function normalizeExt(ext: string): string {
  const e = ext.trim().toLowerCase();
  return e.startsWith('.') ? e.slice(1) : e;
}

export function getRules(): Rule[] {
  const raw = vscode.workspace.getConfiguration('externalOpener').get<unknown>('rules');
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (r): r is Rule =>
      !!r && Array.isArray(r.extensions) && typeof r.app === 'string' && r.app.trim() !== ''
  );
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
