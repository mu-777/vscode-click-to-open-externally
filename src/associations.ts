import * as vscode from 'vscode';
import { getRules, ruleExtensions, VIEW_TYPE } from './rules';

const MANAGED_KEY = 'managedAssociationPatterns';

type Assoc = Record<string, string>;

function readGlobalAssociations(): Assoc {
  const inspected = vscode.workspace
    .getConfiguration('workbench')
    .inspect<Assoc>('editorAssociations');
  return { ...(inspected?.globalValue ?? {}) };
}

export interface AssociationPlan {
  add: string[];
  /** 既存の別エディタ指定を上書きするもの */
  overwrite: { pattern: string; current: string }[];
  remove: string[];
  next: Assoc;
}

export function planAssociations(
  current: Assoc,
  managed: string[],
  extensions: string[]
): AssociationPlan {
  const desired = new Set(extensions.map((e) => `*.${e}`));
  const next: Assoc = { ...current };
  const add: string[] = [];
  const overwrite: { pattern: string; current: string }[] = [];
  const remove: string[] = [];

  for (const p of desired) {
    if (next[p] === VIEW_TYPE) {
      continue;
    }
    if (next[p] !== undefined) {
      overwrite.push({ pattern: p, current: next[p] });
    } else {
      add.push(p);
    }
    next[p] = VIEW_TYPE;
  }
  // 以前この拡張機能が登録し、rules から消えたもの（値が変わっていなければ削除）
  for (const p of managed) {
    if (!desired.has(p) && next[p] === VIEW_TYPE) {
      remove.push(p);
      delete next[p];
    }
  }
  return { add, overwrite, remove, next };
}

async function writeAssociations(
  context: vscode.ExtensionContext,
  next: Assoc,
  managed: string[]
): Promise<void> {
  await vscode.workspace
    .getConfiguration('workbench')
    .update('editorAssociations', next, vscode.ConfigurationTarget.Global);
  await context.globalState.update(MANAGED_KEY, managed);
}

/** ユーザーが別の操作（「常にこのアプリで開く」）で同意済みのパターン。確認ダイアログを省く */
const preApproved = new Set<string>();

export function preApproveAssociations(patterns: string[]): void {
  for (const p of patterns) {
    preApproved.add(p);
  }
}

let queue: Promise<void> = Promise.resolve();

/**
 * rules と editorAssociations を同期する。差分がある場合は確認を出す。
 * 設定変更イベントと明示呼び出しが重なっても順に処理する。
 * @param interactive コマンドから呼ばれた場合 true（差分なしでも結果を通知）
 */
export function syncAssociations(context: vscode.ExtensionContext, interactive = false): Promise<void> {
  const run = queue.then(() => doSync(context, interactive));
  queue = run.catch(() => undefined);
  return run;
}

async function doSync(context: vscode.ExtensionContext, interactive: boolean): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('clickToOpenExternally');
  if (!interactive && !cfg.get<boolean>('autoAssociate', true)) {
    return;
  }
  let managed = context.globalState.get<string[]>(MANAGED_KEY, []);
  const exts = ruleExtensions(getRules());
  let plan = planAssociations(readGlobalAssociations(), managed, exts);
  const newManaged = exts.map((e) => `*.${e}`);

  // 同意済みのものは先に確認なしで登録し、残りの差分だけを確認する
  const approved = [...plan.add, ...plan.overwrite.map((o) => o.pattern)].filter((p) => preApproved.has(p));
  if (approved.length > 0) {
    const next = readGlobalAssociations();
    for (const p of approved) {
      preApproved.delete(p);
      next[p] = VIEW_TYPE;
    }
    managed = [...new Set([...managed, ...approved])];
    await writeAssociations(context, next, managed);
    plan = planAssociations(readGlobalAssociations(), managed, exts);
  }

  if (plan.add.length === 0 && plan.overwrite.length === 0 && plan.remove.length === 0) {
    await context.globalState.update(MANAGED_KEY, newManaged);
    if (interactive) {
      vscode.window.showInformationMessage(vscode.l10n.t('editorAssociations already matches apps / rules.'));
    }
    return;
  }

  const lines: string[] = [];
  if (plan.add.length) {
    lines.push(vscode.l10n.t('Add: {0}', plan.add.join(', ')));
  }
  if (plan.overwrite.length) {
    lines.push(vscode.l10n.t('Overwrite: {0}', plan.overwrite.map((o) => vscode.l10n.t('{0} (currently {1})', o.pattern, o.current)).join(', ')));
  }
  if (plan.remove.length) {
    lines.push(vscode.l10n.t('Remove: {0}', plan.remove.join(', ')));
  }
  const APPLY = vscode.l10n.t('Apply');
  const DISABLE = vscode.l10n.t('Turn Off Auto Sync');
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t('Click to Open Externally will update workbench.editorAssociations in your user settings.'),
    { modal: true, detail: lines.join('\n') },
    APPLY,
    DISABLE
  );
  if (choice === APPLY) {
    await writeAssociations(context, plan.next, newManaged);
  } else if (choice === DISABLE) {
    await cfg.update('autoAssociate', false, vscode.ConfigurationTarget.Global);
  }
}

/** この拡張機能が登録した関連付けをすべて削除する */
export async function removeAssociations(context: vscode.ExtensionContext): Promise<void> {
  const managed = context.globalState.get<string[]>(MANAGED_KEY, []);
  const plan = planAssociations(readGlobalAssociations(), managed, []);
  if (plan.remove.length === 0) {
    vscode.window.showInformationMessage(vscode.l10n.t('There are no associations to remove.'));
    return;
  }
  await writeAssociations(context, plan.next, []);
  const cfg = vscode.workspace.getConfiguration('clickToOpenExternally');
  if (cfg.get<boolean>('autoAssociate', true)) {
    await cfg.update('autoAssociate', false, vscode.ConfigurationTarget.Global);
  }
  vscode.window.showInformationMessage(
    vscode.l10n.t('Associations removed: {0}. Auto sync has been turned off.', plan.remove.length)
  );
}
