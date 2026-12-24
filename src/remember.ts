import * as path from 'path';
import * as vscode from 'vscode';
import { preApproveAssociations, syncAssociations } from './associations';
import { findRule, getRules, normalizeExt, Rule } from './rules';

const NO_ASK_KEY = 'rememberNoAskExtensions';

/** ルールのキーにする拡張子（最後の 1 つ、正規化済み）。拡張子がなければ undefined */
export function extensionOf(uri: vscode.Uri): string | undefined {
  return normalizeExt(path.posix.extname(uri.path)) || undefined;
}

function launchArgs(r: Rule): string[] {
  return r.args && r.args.length > 0 ? r.args : ['${file}'];
}

/** 起動方法（アプリと引数）が同じか */
export function sameLaunch(a: Rule, b: Rule): boolean {
  return a.app.trim() === b.app.trim() && JSON.stringify(launchArgs(a)) === JSON.stringify(launchArgs(b));
}

export function appLabel(r: Rule): string {
  const app = r.app.trim();
  return app.toLowerCase() === 'default' ? vscode.l10n.t('OS default app') : app.split(/[\\/]/).pop() || app;
}

function isRuleLike(item: unknown): item is Rule {
  const r = item as Rule;
  return !!r && Array.isArray(r.extensions) && typeof r.app === 'string';
}

/** rules から ext を外した配列を返す。ext を外して空になったルールは削除する */
export function removeExtensionFromRules(raw: unknown[], ext: string): unknown[] {
  const n = normalizeExt(ext);
  return raw.flatMap((item) => {
    if (!isRuleLike(item)) {
      return [item];
    }
    const rest = item.extensions.filter((e) => typeof e !== 'string' || normalizeExt(e) !== n);
    if (rest.length === item.extensions.length) {
      return [item];
    }
    return rest.length > 0 ? [{ ...item, extensions: rest }] : [];
  });
}

/**
 * rules に「ext は target で開く」を反映した配列を返す。
 * ext は他のルールから外し、起動方法が同じルールがあればそこへ、なければ新しいルールとして追加する。
 * ext を外して空になったルールは削除する。ルールの他の項目はそのまま残す。
 */
export function addExtensionToRules(raw: unknown[], ext: string, target: Rule): unknown[] {
  const n = normalizeExt(ext);
  const out = removeExtensionFromRules(raw, n);
  const i = out.findIndex((item) => isRuleLike(item) && sameLaunch(item, target));
  if (i >= 0) {
    const r = out[i] as Rule;
    out[i] = { ...r, extensions: [...r.extensions, '.' + n] };
  } else {
    out.push({
      extensions: ['.' + n],
      app: target.app,
      ...(target.args && target.args.length > 0 ? { args: target.args } : {}),
    });
  }
  return out;
}

/** apps から ext（表記ゆれを含む）のキーを外した値を返す */
export function removeExtensionFromApps(apps: Record<string, unknown>, ext: string): Record<string, unknown> {
  const n = normalizeExt(ext);
  return Object.fromEntries(Object.entries(apps).filter(([k]) => normalizeExt(k) !== n));
}

type Scope = vscode.ConfigurationTarget.Global | vscode.ConfigurationTarget.Workspace;
const SCOPES: Scope[] = [vscode.ConfigurationTarget.Global, vscode.ConfigurationTarget.Workspace];

function scopeValue<T>(key: string, scope: Scope): T | undefined {
  const i = vscode.workspace.getConfiguration('clickToOpenExternally').inspect<T>(key);
  return scope === vscode.ConfigurationTarget.Workspace ? i?.workspaceValue : i?.globalValue;
}

/** ワークスペースで key を定義していればワークスペース、なければユーザー設定 */
function writeScope(key: string): Scope {
  return scopeValue(key, vscode.ConfigurationTarget.Workspace) !== undefined
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
}

/** ユーザー設定・ワークスペース設定の両方で、apps または rules から ext を外す */
async function removeExtensionEverywhere(key: 'apps' | 'rules', ext: string): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('clickToOpenExternally');
  for (const scope of SCOPES) {
    if (key === 'apps') {
      const cur = scopeValue<Record<string, unknown>>('apps', scope);
      if (cur && typeof cur === 'object') {
        const next = removeExtensionFromApps(cur, ext);
        if (Object.keys(next).length !== Object.keys(cur).length) {
          await cfg.update('apps', next, scope);
        }
      }
    } else {
      const cur = scopeValue<unknown[]>('rules', scope);
      if (Array.isArray(cur)) {
        const next = removeExtensionFromRules(cur, ext);
        if (JSON.stringify(next) !== JSON.stringify(cur)) {
          await cfg.update('rules', next, scope);
        }
      }
    }
  }
}

/** 開くアプリを選ぶ。キャンセル時は undefined */
export async function pickApp(uri: vscode.Uri): Promise<Rule | undefined> {
  const current = findRule(uri.path);
  type Item = vscode.QuickPickItem & { rule?: Rule; browse?: boolean };
  const items: Item[] = [];
  const add = (r: Rule, note?: string) => {
    if (items.some((i) => i.rule && sameLaunch(i.rule, r))) {
      return;
    }
    const app = r.app.trim();
    const desc = app.toLowerCase() === 'default' ? '' : app;
    items.push({ label: appLabel(r), description: [note, desc].filter(Boolean).join(' — '), rule: r });
  };
  add(current, current.extensions.length > 0 ? vscode.l10n.t('Current setting') : undefined);
  add({ extensions: [], app: 'default' });
  for (const r of getRules()) {
    add(r);
  }
  items.push({ label: `$(folder-opened) ${vscode.l10n.t('Browse...')}`, browse: true });

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: vscode.l10n.t('Select an app to open {0}', path.posix.basename(uri.path)),
  });
  if (!pick) {
    return undefined;
  }
  if (pick.rule) {
    return pick.rule;
  }

  const platform = process.platform;
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: vscode.l10n.t('Open with This App'),
    defaultUri:
      platform === 'darwin'
        ? vscode.Uri.file('/Applications')
        : platform === 'win32'
          ? vscode.Uri.file(process.env.ProgramFiles ?? 'C:\\Program Files')
          : undefined,
    filters: platform === 'win32' ? { [vscode.l10n.t('Apps')]: ['exe', 'bat', 'cmd'], [vscode.l10n.t('All files')]: ['*'] } : undefined,
  });
  return picked?.[0] ? { extensions: [], app: picked[0].fsPath } : undefined;
}

/**
 * ext → rule を設定に書き込み、editorAssociations も確認なしで登録する。
 * 引数なしなら apps（Settings 画面に出る）、引数ありなら rules に書き、もう一方からは ext を外す。
 * 書き込み先は、その設定をワークスペースで定義していればワークスペース、なければユーザー設定。
 */
export async function rememberApp(context: vscode.ExtensionContext, ext: string, rule: Rule): Promise<void> {
  const n = normalizeExt(ext);
  const cfg = vscode.workspace.getConfiguration('clickToOpenExternally');
  const autoAssociate = cfg.get<boolean>('autoAssociate', true);
  if (autoAssociate) {
    preApproveAssociations([`*.${n}`]);
  }
  // 新しい対応を先に書く（先に外すと、間の同期で関連付けの削除確認が出るため）
  if (rule.args && rule.args.length > 0) {
    const scope = writeScope('rules');
    const base = scopeValue<unknown[]>('rules', scope);
    await cfg.update('rules', addExtensionToRules(Array.isArray(base) ? base : [], n, rule), scope);
    await removeExtensionEverywhere('apps', n);
  } else {
    const scope = writeScope('apps');
    const base = scopeValue<Record<string, unknown>>('apps', scope);
    const next = { ...removeExtensionFromApps(base && typeof base === 'object' ? base : {}, n), ['.' + n]: rule.app };
    await cfg.update('apps', next, scope);
    await removeExtensionEverywhere('rules', n);
  }
  if (autoAssociate) {
    await syncAssociations(context);
  } else {
    vscode.window.showInformationMessage(
      vscode.l10n.t('Added a setting to open .{0} files with "{1}". Because autoAssociate is off, clicking a file will not open it in the app.', n, appLabel(rule))
    );
  }
}

/**
 * 右クリックで開いた後、「今後この拡張子はこのアプリで開くか」を通知で聞く。
 * 既に同じアプリが設定されている拡張子や、拡張子のないファイルでは聞かない。
 * @param allowNoAsk 「この拡張子は聞かない」を出し、その選択を尊重する（アプリを選ばずに開いた場合）
 */
export async function offerRemember(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  rule: Rule,
  allowNoAsk: boolean
): Promise<void> {
  const ext = extensionOf(uri);
  if (!ext) {
    return;
  }
  const current = findRule(uri.path);
  if (current.extensions.length > 0 && sameLaunch(current, rule)) {
    return;
  }
  const noAsk = context.globalState.get<string[]>(NO_ASK_KEY, []);
  if (allowNoAsk && noAsk.includes(ext)) {
    return;
  }
  const ALWAYS = vscode.l10n.t('Always Open with This App');
  const NO_ASK = vscode.l10n.t("Don't Ask for This File Type");
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t('Open .{0} files with "{1}" from now on?', ext, appLabel(rule)),
    ALWAYS,
    ...(allowNoAsk ? [NO_ASK] : [])
  );
  if (choice === ALWAYS) {
    await rememberApp(context, ext, rule);
  } else if (choice === NO_ASK) {
    await context.globalState.update(NO_ASK_KEY, [...noAsk, ext]);
  }
}

/** 「この拡張子は聞かない」をリセットし、件数を返す */
export async function resetNoAsk(context: vscode.ExtensionContext): Promise<number> {
  const n = context.globalState.get<string[]>(NO_ASK_KEY, []).length;
  await context.globalState.update(NO_ASK_KEY, undefined);
  return n;
}
