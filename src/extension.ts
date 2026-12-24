import * as path from 'path';
import * as vscode from 'vscode';
import { removeAssociations, syncAssociations } from './associations';
import { launch } from './launcher';
import { RemoteMode, RemoteSessionManager } from './remote';
import { extensionOf, offerRemember, pickApp, resetNoAsk } from './remember';
import { findRule, Rule, VIEW_TYPE } from './rules';

let remote: RemoteSessionManager;

/** テストから起動処理を差し替えるためのフック */
export const hooks = { launch };

async function openInVSCode(uri: vscode.Uri): Promise<void> {
  try {
    // 「エディターを選択して開く」ピッカー（組み込みの Open With...）
    await vscode.commands.executeCommand('explorer.openWith', uri);
  } catch {
    await vscode.commands.executeCommand('vscode.openWith', uri, 'default');
  }
}

/**
 * ファイルを外部アプリで開く。成功したら true。
 * @param forcedMode リモートのファイルを開くモード（省略時は設定に従う）
 * @param rule 使うアプリ（省略時は rules から選ぶ）
 */
export async function openExternally(uri: vscode.Uri, forcedMode?: RemoteMode, rule?: Rule): Promise<boolean> {
  try {
    let localPath: string | undefined;
    if (uri.scheme === 'file') {
      localPath = uri.fsPath;
    } else {
      localPath = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: vscode.l10n.t('Downloading {0}', path.posix.basename(uri.path)),
        },
        () => remote.prepare(uri, forcedMode)
      );
      if (!localPath) {
        return false; // キャンセル
      }
    }
    await hooks.launch(rule ?? findRule(localPath), localPath);
    return true;
  } catch (e) {
    const FALLBACK = vscode.l10n.t('Open in VS Code');
    const c = await vscode.window.showErrorMessage(
      vscode.l10n.t('Could not open the file in an external app: {0}', (e as Error).message),
      FALLBACK
    );
    if (c === FALLBACK) {
      await openInVSCode(uri);
    }
    return false;
  }
}

function findOwnTab(uri: vscode.Uri): vscode.Tab | undefined {
  for (const g of vscode.window.tabGroups.all) {
    for (const t of g.tabs) {
      if (
        t.input instanceof vscode.TabInputCustom &&
        t.input.viewType === VIEW_TYPE &&
        t.input.uri.toString() === uri.toString()
      ) {
        return t;
      }
    }
  }
  return undefined;
}

async function closeOwnTab(uri: vscode.Uri): Promise<void> {
  // タブ登録より先に resolve が呼ばれる場合があるので数回試す
  for (let i = 0; i < 10; i++) {
    const tab = findOwnTab(uri);
    if (tab) {
      await vscode.window.tabGroups.close(tab);
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

class ExternalEditorProvider implements vscode.CustomReadonlyEditorProvider {
  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => undefined };
  }

  async resolveCustomEditor(
    document: vscode.CustomDocument,
    panel: vscode.WebviewPanel
  ): Promise<void> {
    const name = path.posix.basename(document.uri.path);
    const message = vscode.l10n.t('Opening {0} in an external app…', name);
    panel.webview.html = `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:1em">${message
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')}</body></html>`;
    const uri = document.uri;
    // タブを先に閉じる（ダウンロードやダイアログの間も残さない）
    void closeOwnTab(uri);
    await openExternally(uri);
  }
}

function targets(uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] {
  if (uris && uris.length > 0) {
    return uris;
  }
  if (uri instanceof vscode.Uri) {
    return [uri];
  }
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input as { uri?: vscode.Uri } | undefined;
  return tab?.uri ? [tab.uri] : [];
}

/**
 * 右クリックから開く。開けたら、拡張子ごとに 1 回だけ「今後このアプリで開くか」を聞く。
 * @param rule アプリを選んで開いた場合のアプリ
 */
async function openFromMenu(
  context: vscode.ExtensionContext,
  uris: vscode.Uri[],
  mode?: RemoteMode,
  rule?: Rule
): Promise<void> {
  const offered = new Set<string>();
  for (const t of uris) {
    if (!(await openExternally(t, mode, rule))) {
      continue;
    }
    const ext = extensionOf(t);
    if (ext && !offered.has(ext)) {
      offered.add(ext);
      void offerRemember(context, t, rule ?? findRule(t.path), !rule);
    }
  }
}

export function activate(context: vscode.ExtensionContext): void {
  remote = new RemoteSessionManager(context);
  context.subscriptions.push(remote);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new ExternalEditorProvider(), {
      supportsMultipleEditorsPerDocument: true,
    }),

    vscode.commands.registerCommand('clickToOpenExternally.openExternal', (u?: vscode.Uri, us?: vscode.Uri[]) =>
      openFromMenu(context, targets(u, us))
    ),
    vscode.commands.registerCommand('clickToOpenExternally.openWithApp', async (u?: vscode.Uri, us?: vscode.Uri[]) => {
      const ts = targets(u, us);
      if (ts.length === 0) {
        return;
      }
      const rule = await pickApp(ts[0]);
      if (rule) {
        await openFromMenu(context, ts, undefined, rule);
      }
    }),
    vscode.commands.registerCommand('clickToOpenExternally.openRemoteReadonly', (u?: vscode.Uri, us?: vscode.Uri[]) =>
      openFromMenu(context, targets(u, us), 'readonly')
    ),
    vscode.commands.registerCommand('clickToOpenExternally.openRemoteWriteBack', (u?: vscode.Uri, us?: vscode.Uri[]) =>
      openFromMenu(context, targets(u, us), 'writeBack')
    ),
    vscode.commands.registerCommand('clickToOpenExternally.openInVSCode', async (u?: vscode.Uri) => {
      const [t] = targets(u);
      if (t) {
        await openInVSCode(t);
      }
    }),

    vscode.commands.registerCommand('clickToOpenExternally.uploadNow', async () => {
      const list = remote.writeBackSessions();
      if (list.length === 0) {
        vscode.window.showInformationMessage(vscode.l10n.t('No files are being written back.'));
        return;
      }
      const pick = await vscode.window.showQuickPick(
        list.map((r) => ({ label: path.basename(r.localPath), description: r.remoteUri, key: r.remoteUri })),
        { placeHolder: vscode.l10n.t('Select a file to upload') }
      );
      if (pick) {
        await remote.uploadNow(pick.key);
      }
    }),
    vscode.commands.registerCommand('clickToOpenExternally.stopSession', async () => {
      const list = remote.allSessions();
      if (list.length === 0) {
        vscode.window.showInformationMessage(vscode.l10n.t('There are no temporary files.'));
        return;
      }
      const pick = await vscode.window.showQuickPick(
        list.map((r) => ({
          label: path.basename(r.localPath),
          description: `${r.mode === 'writeBack' ? vscode.l10n.t('Write back') : vscode.l10n.t('Read-only')} — ${r.remoteUri}`,
          key: r.remoteUri,
        })),
        { placeHolder: vscode.l10n.t('Select a file to stop and delete its temporary copy (changes not yet uploaded will be lost)') }
      );
      if (pick) {
        await remote.stop(pick.key);
      }
    }),

    vscode.commands.registerCommand('clickToOpenExternally.syncAssociations', () => syncAssociations(context, true)),
    vscode.commands.registerCommand('clickToOpenExternally.removeAssociations', () => removeAssociations(context)),
    vscode.commands.registerCommand('clickToOpenExternally.resetPrompts', async () => {
      const n = (await remote.resetChoices()) + (await resetNoAsk(context));
      vscode.window.showInformationMessage(vscode.l10n.t("\"Don't ask again\" choices reset: {0}", n));
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('clickToOpenExternally.apps') ||
        e.affectsConfiguration('clickToOpenExternally.rules') ||
        e.affectsConfiguration('clickToOpenExternally.autoAssociate')
      ) {
        void syncAssociations(context);
      }
    })
  );

  void syncAssociations(context);
  void remote.startup();
}

export function deactivate(): void {
  /* 一時ファイルの掃除は次回起動時に行う（アプリが開いている可能性があるため） */
}
