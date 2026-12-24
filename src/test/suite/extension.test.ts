import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildLaunchCommand } from '../../launcher';
import { planAssociations } from '../../associations';
import { appsToRules, findRule, VIEW_TYPE } from '../../rules';
import { conflictCopyUri } from '../../remote';
import { addExtensionToRules, removeExtensionFromApps } from '../../remember';
import * as os from 'os';

// 拡張ホストが読み込んだものと同じモジュールインスタンス
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ext = require('../../extension') as typeof import('../../extension');

/** テスト用の最小インメモリ FS（リモートの代わり） */
class MemFS implements vscode.FileSystemProvider {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  onDidChangeFile = this.emitter.event;
  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }
  stat(uri: vscode.Uri): vscode.FileStat {
    const f = this.files.get(uri.path);
    if (!f) {
      if (uri.path === '/') {
        return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
      }
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return { type: vscode.FileType.File, ctime: 0, mtime: f.mtime, size: f.data.byteLength };
  }
  readDirectory(): [string, vscode.FileType][] {
    return [...this.files.keys()].map((k) => [k.slice(1), vscode.FileType.File]);
  }
  createDirectory(): void {}
  readFile(uri: vscode.Uri): Uint8Array {
    const f = this.files.get(uri.path);
    if (!f) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return f.data;
  }
  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    const prev = this.files.get(uri.path);
    this.files.set(uri.path, { data: content, mtime: (prev?.mtime ?? 1000) + 1 });
  }
  delete(uri: vscode.Uri): void {
    this.files.delete(uri.path);
  }
  rename(): void {}
  text(p: string): string | undefined {
    const f = this.files.get(p);
    return f ? Buffer.from(f.data).toString() : undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 10000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error('timeout');
    }
    await sleep(100);
  }
}

suite('unit', () => {
  test('findRule: 拡張子の大小・ドット有無・最長一致', () => {
    const rules = [
      { extensions: ['.PNG', 'jpg'], app: 'viewer' },
      { extensions: ['gz'], app: 'gz' },
      { extensions: ['.tar.gz'], app: 'tar' },
    ];
    assert.strictEqual(findRule('/a/B.png', rules).app, 'viewer');
    assert.strictEqual(findRule('/a/b.JPG', rules).app, 'viewer');
    assert.strictEqual(findRule('/a/b.tar.gz', rules).app, 'tar');
    assert.strictEqual(findRule('/a/b.gz', rules).app, 'gz');
    assert.strictEqual(findRule('/a/b.txt', rules).app, 'default');
  });

  test('appsToRules: 表記ゆれ・空の値、apps が rules より優先', () => {
    const apps = appsToRules({ '.XLSX': 'excel', '*.pdf': 'default', csv: '', '': 'x', bad: 1 });
    assert.deepStrictEqual(apps, [
      { extensions: ['.XLSX'], app: 'excel' },
      { extensions: ['*.pdf'], app: 'default' },
    ]);
    assert.deepStrictEqual(appsToRules(['x']), []);
    const merged = [...apps, { extensions: ['xlsx', 'csv'], app: 'other' }];
    assert.strictEqual(findRule('/a/b.xlsx', merged).app, 'excel');
    assert.strictEqual(findRule('/a/b.pdf', merged).app, 'default');
    assert.strictEqual(findRule('/a/b.csv', merged).app, 'other');
    assert.deepStrictEqual(removeExtensionFromApps({ '.XLSX': 'a', xlsx: 'b', pdf: 'c' }, 'xlsx'), { pdf: 'c' });
  });

  test('buildLaunchCommand: OS 別', () => {
    const def = { extensions: [], app: 'default' };
    const w = buildLaunchCommand(def, 'C:\\a b\\x&y.xlsx', 'win32');
    assert.strictEqual(w.command, 'cmd.exe');
    assert.deepStrictEqual(w.args, ['/d', '/s', '/c', '"start "" "C:\\a b\\x&y.xlsx""']);
    assert.deepStrictEqual(buildLaunchCommand(def, '/x.png', 'darwin').args, ['/x.png']);
    assert.strictEqual(buildLaunchCommand(def, '/x.png', 'linux').command, 'xdg-open');

    const mac = buildLaunchCommand({ extensions: [], app: 'Microsoft Excel' }, '/x.xlsx', 'darwin');
    assert.deepStrictEqual([mac.command, ...mac.args], ['open', '-a', 'Microsoft Excel', '/x.xlsx']);

    const exe = buildLaunchCommand(
      { extensions: [], app: 'C:\\P\\EXCEL.EXE', args: ['/r', '${file}', '${fileBasename}'] },
      'C:\\d\\f.xlsx',
      'win32'
    );
    assert.deepStrictEqual([exe.command, ...exe.args], ['C:\\P\\EXCEL.EXE', '/r', 'C:\\d\\f.xlsx', 'f.xlsx']);

    const bat = buildLaunchCommand({ extensions: [], app: 'C:\\t\\run.bat' }, 'C:\\d\\f.txt', 'win32');
    assert.deepStrictEqual(bat.args, ['/d', '/s', '/c', '""C:\\t\\run.bat" "C:\\d\\f.txt""']);
  });

  test('planAssociations: 追加・上書き・削除・ユーザー変更は保護', () => {
    const cur = { '*.png': 'imagePreview.previewEditor', '*.old': VIEW_TYPE, '*.mine': 'other', '*.keep': VIEW_TYPE };
    const p = planAssociations(cur, ['*.old', '*.mine', '*.keep'], ['png', 'xlsx', 'keep']);
    assert.deepStrictEqual(p.add, ['*.xlsx']);
    assert.deepStrictEqual(p.overwrite, [{ pattern: '*.png', current: 'imagePreview.previewEditor' }]);
    assert.deepStrictEqual(p.remove, ['*.old']);
    assert.strictEqual(p.next['*.mine'], 'other');
    assert.strictEqual(p.next['*.old'], undefined);
  });

  test('addExtensionToRules: 他のルールから外し、同じ起動方法のルールへまとめる', () => {
    const rules = [
      { extensions: ['.png', '.JPG'], app: 'viewer', note: 'keep' },
      { extensions: ['.xlsx'], app: 'excel' },
      { extensions: ['.csv'], app: 'excel', args: ['/r', '${file}'] },
    ];
    // jpg を excel（引数なし）へ移す。大文字小文字は区別しない
    assert.deepStrictEqual(addExtensionToRules(rules, 'jpg', { extensions: [], app: 'excel' }), [
      { extensions: ['.png'], app: 'viewer', note: 'keep' },
      { extensions: ['.xlsx', '.jpg'], app: 'excel' },
      { extensions: ['.csv'], app: 'excel', args: ['/r', '${file}'] },
    ]);
    // 移した結果空になったルールは消え、該当がなければ新規ルール
    assert.deepStrictEqual(addExtensionToRules(rules, '.xlsx', { extensions: [], app: 'default' }), [
      rules[0],
      rules[2],
      { extensions: ['.xlsx'], app: 'default' },
    ]);
  });

  test('翻訳: 日本語の訳し漏れと使われていない訳がない', () => {
    const root = path.resolve(__dirname, '../../../');
    const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
    // l10n.t の第 1 引数は必ず文字列リテラルで書く（変数やテンプレートだと翻訳を引けない）
    const used = new Set<string>();
    for (const f of fs.readdirSync(path.join(root, 'src')).filter((n) => n.endsWith('.ts'))) {
      const src = read(`src/${f}`);
      const calls = src.split('l10n.t(').length - 1;
      const literals = [...src.matchAll(/l10n\.t\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")/g)].map((m) => m[1]);
      assert.strictEqual(literals.length, calls, `${f}: 文字列リテラルでない l10n.t がある`);
      literals.forEach((l) => used.add(l.startsWith('"') ? JSON.parse(l) : l.slice(1, -1)));
    }
    const bundle = JSON.parse(read('l10n/bundle.l10n.ja.json')) as Record<string, string>;
    assert.deepStrictEqual(Object.keys(bundle).sort(), [...used].sort());
    const holes = (s: string) => (s.match(/\{\d+\}/g) ?? []).sort().join();
    for (const [en, ja] of Object.entries(bundle)) {
      assert.strictEqual(holes(ja), holes(en), `{0} などの過不足: ${en}`);
    }

    const keys = [...new Set([...read('package.json').matchAll(/"%([\w.]+)%"/g)].map((m) => m[1]))].sort();
    assert.ok(keys.length > 0);
    assert.deepStrictEqual(Object.keys(JSON.parse(read('package.nls.json'))).sort(), keys);
    assert.deepStrictEqual(Object.keys(JSON.parse(read('package.nls.ja.json'))).sort(), keys);
  });

  test('conflictCopyUri', () => {
    const u = conflictCopyUri(vscode.Uri.parse('memfs:/dir/a.pptx'), new Date(2026, 0, 2, 3, 4, 5));
    assert.strictEqual(u.path, '/dir/a (local 20260102-030405).pptx');
  });
});

suite('integration', () => {
  const launched: string[] = [];
  const memfs = new MemFS();
  const origWarn = vscode.window.showWarningMessage;
  let warnAnswer: string | undefined;
  let warnCount = 0;

  suiteSetup(async () => {
    const e = vscode.extensions.getExtension('mu-777.click-to-open-externally')!;
    await e.activate();
    ext.hooks.launch = async (_rule, file) => {
      launched.push(file);
    };
    vscode.workspace.registerFileSystemProvider('memfs', memfs, { isCaseSensitive: true });
    (vscode.window as any).showWarningMessage = async (..._a: unknown[]) => {
      warnCount++;
      return warnAnswer;
    };
    await vscode.workspace
      .getConfiguration('clickToOpenExternally')
      .update('rules', [{ extensions: ['.xyz', '.pptx'], app: 'default' }], vscode.ConfigurationTarget.Workspace);
  });
  suiteTeardown(async () => {
    (vscode.window as any).showWarningMessage = origWarn;
    await vscode.workspace.getConfiguration('clickToOpenExternally').update('rules', undefined, vscode.ConfigurationTarget.Workspace);
    await vscode.workspace.getConfiguration('clickToOpenExternally').update('remote.mode', undefined, vscode.ConfigurationTarget.Workspace);
  });

  test('カスタムエディタで開くと外部起動し、タブを閉じる', async () => {
    const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'sample.xyz');
    launched.length = 0;
    await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    await waitFor(() => launched.length === 1);
    assert.strictEqual(launched[0], uri.fsPath);
    await sleep(800);
    const open = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputCustom);
    assert.strictEqual(open.length, 0, 'タブが残っている');
  });

  test('editorAssociations 自動登録 → 通常の open（ダブルクリック相当）で外部起動', async () => {
    const origInfo = vscode.window.showInformationMessage;
    (vscode.window as any).showInformationMessage = async () => 'Apply';
    try {
      // Settings 画面の apps の拡張子も登録される
      await vscode.workspace
        .getConfiguration('clickToOpenExternally')
        .update('apps', { '.ApP1': 'default' }, vscode.ConfigurationTarget.Workspace);
      await vscode.commands.executeCommand('clickToOpenExternally.syncAssociations');
    } finally {
      (vscode.window as any).showInformationMessage = origInfo;
    }
    const assoc = vscode.workspace.getConfiguration('workbench').inspect<Record<string, string>>('editorAssociations')!.globalValue!;
    assert.strictEqual(assoc['*.xyz'], VIEW_TYPE);
    assert.strictEqual(assoc['*.pptx'], VIEW_TYPE);
    assert.strictEqual(assoc['*.app1'], VIEW_TYPE);

    const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'sample.xyz');
    launched.length = 0;
    await vscode.commands.executeCommand('vscode.open', uri);
    await waitFor(() => launched.length === 1);
    await sleep(800);
    const open = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputCustom);
    assert.strictEqual(open.length, 0);

    await vscode.commands.executeCommand('clickToOpenExternally.removeAssociations');
    const after = vscode.workspace.getConfiguration('workbench').inspect<Record<string, string>>('editorAssociations')!.globalValue ?? {};
    assert.strictEqual(after['*.xyz'], undefined);
    // autoAssociate がオフの間に消す（削除確認のダイアログを出さない）
    await vscode.workspace.getConfiguration('clickToOpenExternally').update('apps', undefined, vscode.ConfigurationTarget.Workspace);
    await vscode.workspace.getConfiguration('clickToOpenExternally').update('autoAssociate', undefined, vscode.ConfigurationTarget.Global);
  });

  test('右クリックで開いて「常にこのアプリで開く」→ apps と editorAssociations に確認なしで登録', async () => {
    const cfg = () => vscode.workspace.getConfiguration('clickToOpenExternally');
    await cfg().update('autoAssociate', true, vscode.ConfigurationTarget.Workspace);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'eo-')), 'a.qqq');
    fs.writeFileSync(file, 'x');
    const messages: string[] = [];
    const origInfo = vscode.window.showInformationMessage;
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      messages.push(msg);
      return msg.startsWith('Open .qqq') ? 'Always Open with This App' : undefined;
    };
    try {
      // ルールのある拡張子では聞かない
      await vscode.commands.executeCommand(
        'clickToOpenExternally.openExternal',
        vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'sample.xyz')
      );
      launched.length = 0;
      await vscode.commands.executeCommand('clickToOpenExternally.openExternal', vscode.Uri.file(file));
      assert.strictEqual(launched.length, 1);
      const assoc = () =>
        vscode.workspace.getConfiguration('workbench').inspect<Record<string, string>>('editorAssociations')!
          .globalValue ?? {};
      await waitFor(() => assoc()['*.qqq'] === VIEW_TYPE);
      // 引数なしのアプリは Settings 画面に出る apps へ（apps 未定義ならユーザー設定）。rules には書かない
      assert.strictEqual(cfg().inspect<Record<string, string>>('apps')!.globalValue!['.qqq'], 'default');
      const rules = cfg().inspect<{ extensions: string[]; app: string }[]>('rules')!.workspaceValue!;
      assert.ok(!rules.some((r) => r.extensions.includes('.qqq')));
      // 記憶するかの確認は .qqq だけ。.qqq の関連付けは確認ダイアログに含めない
      assert.deepStrictEqual(
        messages.filter((m) => m.startsWith('Open .')),
        ['Open .qqq files with "OS default app" from now on?']
      );
    } finally {
      // 後片付けで出る同期の確認ダイアログには「閉じる」で答える
      (vscode.window as any).showInformationMessage = async () => undefined;
      await vscode.commands.executeCommand('clickToOpenExternally.removeAssociations');
      await cfg().update('autoAssociate', undefined, vscode.ConfigurationTarget.Workspace);
      await cfg().update('apps', undefined, vscode.ConfigurationTarget.Global);
      await cfg().update('rules', [{ extensions: ['.xyz', '.pptx'], app: 'default' }], vscode.ConfigurationTarget.Workspace);
      await cfg().update('autoAssociate', undefined, vscode.ConfigurationTarget.Global);
      await sleep(500);
      (vscode.window as any).showInformationMessage = origInfo;
    }
  });

  test('リモート: 読み取り専用で一時ファイルを開く', async () => {
    memfs.writeFile(vscode.Uri.parse('memfs:/ro.xyz'), Buffer.from('remote-ro'));
    launched.length = 0;
    await vscode.commands.executeCommand('clickToOpenExternally.openRemoteReadonly', vscode.Uri.parse('memfs:/ro.xyz'));
    assert.strictEqual(launched.length, 1);
    const local = launched[0];
    assert.strictEqual(path.basename(local), 'ro.xyz');
    assert.strictEqual(fs.readFileSync(local, 'utf8'), 'remote-ro');
    assert.strictEqual(fs.statSync(local).mode & 0o222, 0, '読み取り専用になっていない');
  });

  test('リモート: 書き戻し（競合なしは無警告で上書き）', async () => {
    const uri = vscode.Uri.parse('memfs:/doc.pptx');
    memfs.writeFile(uri, Buffer.from('v1'));
    launched.length = 0;
    warnCount = 0;
    await vscode.commands.executeCommand('clickToOpenExternally.openRemoteWriteBack', uri);
    const local = launched[0];
    assert.strictEqual(fs.readFileSync(local, 'utf8'), 'v1');

    // Office のように「別名に書いてリネーム」で保存
    fs.writeFileSync(local + '.tmp', 'v2-local');
    fs.renameSync(local + '.tmp', local);
    await waitFor(() => memfs.text('/doc.pptx') === 'v2-local');
    assert.strictEqual(warnCount, 0);
  });

  test('リモート: 他者の変更があると警告し、別名保存を選べる', async () => {
    const uri = vscode.Uri.parse('memfs:/doc.pptx');
    // 前テストのセッションを継続。リモートを他者が変更
    memfs.writeFile(uri, Buffer.from('other-user'));
    const local = launched[0];
    warnCount = 0;
    warnAnswer = 'Save as a Copy on the Remote';
    fs.writeFileSync(local, 'v3-local');
    await waitFor(() => [...memfs.files.keys()].some((k) => k.startsWith('/doc (local ')));
    assert.strictEqual(warnCount, 1);
    assert.strictEqual(memfs.text('/doc.pptx'), 'other-user', '他者の変更が消えた');
    const copy = [...memfs.files.keys()].find((k) => k.startsWith('/doc (local '))!;
    assert.strictEqual(memfs.text(copy), 'v3-local');

    // キャンセル時は上書きしない
    warnAnswer = undefined;
    warnCount = 0;
    fs.writeFileSync(local, 'v4-local');
    await waitFor(() => warnCount === 1);
    await sleep(500);
    assert.strictEqual(memfs.text('/doc.pptx'), 'other-user');

    // 上書きを選ぶと上書き
    warnAnswer = 'Overwrite';
    fs.writeFileSync(local, 'v5-local');
    await waitFor(() => memfs.text('/doc.pptx') === 'v5-local');
  });

  test('リモート: 未送信の変更がある状態で再度開くと確認する', async () => {
    const uri = vscode.Uri.parse('memfs:/doc.pptx');
    await vscode.workspace.getConfiguration('clickToOpenExternally').update('remote.mode', 'writeBack', vscode.ConfigurationTarget.Workspace);
    warnAnswer = '__never__'; // 書き戻しの競合確認は出させない
    memfs.writeFile(uri, Buffer.from('other-again'));
    const local = launched[0];
    // 監視より先に再オープン（未送信状態を作る）
    warnAnswer = 'Open Local Copy';
    fs.writeFileSync(local, 'unsent');
    launched.length = 0;
    await vscode.commands.executeCommand('clickToOpenExternally.openExternal', uri);
    assert.strictEqual(launched.length, 1);
    assert.strictEqual(fs.readFileSync(launched[0], 'utf8'), 'unsent');
  });
});
