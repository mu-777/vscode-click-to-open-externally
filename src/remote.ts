import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

export type RemoteMode = 'readonly' | 'writeBack';

/** 永続化するセッション情報 */
export interface SessionRecord {
  remoteUri: string;
  localPath: string;
  mode: RemoteMode;
  /** 最後に同期した時点のリモートの状態 */
  baseMtime: number;
  baseSize: number;
  baseHash: string;
  /** 最後に同期（ダウンロード/アップロード/競合処理）した時点のローカルのハッシュ */
  localHashAtSync: string;
}

const SESSIONS_KEY = 'remoteSessions';
const CHOICE_PREFIX = 'remoteChoice:';

export function sha256(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function tempRoot(): string {
  return path.join(os.tmpdir(), 'vscode-click-to-open-externally');
}

export function localPathFor(uri: vscode.Uri): string {
  const id = crypto.createHash('sha1').update(uri.toString()).digest('hex').slice(0, 12);
  return path.join(tempRoot(), id, path.posix.basename(uri.path));
}

/** 競合時に別名で保存するためのリモート URI */
export function conflictCopyUri(uri: vscode.Uri, now = new Date()): vscode.Uri {
  const base = path.posix.basename(uri.path);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(
    now.getHours()
  )}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return uri.with({ path: path.posix.join(path.posix.dirname(uri.path), `${stem} (local ${stamp})${ext}`) });
}

async function makeWritable(file: string): Promise<void> {
  try {
    await fs.promises.chmod(file, 0o644);
  } catch {
    /* 存在しない場合など */
  }
}

class Session {
  private watcher: fs.FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private busy = false;
  private rerun = false;
  private lastStat = '';

  constructor(public rec: SessionRecord, private readonly mgr: RemoteSessionManager) {}

  get uri(): vscode.Uri {
    return vscode.Uri.parse(this.rec.remoteUri);
  }

  startWatching(): void {
    if (this.rec.mode !== 'writeBack' || this.watcher || this.timer) {
      return;
    }
    const dir = path.dirname(this.rec.localPath);
    const name = path.basename(this.rec.localPath);
    try {
      // Office 等は「一時ファイルに書いてリネーム」で保存するため、ファイルではなくフォルダを監視する
      this.watcher = fs.watch(dir, (_ev, fname) => {
        const f = fname?.toString();
        if (!f || f === name) {
          this.schedule();
        }
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      /* ポーリングで補う */
    }
    const sec = vscode.workspace
      .getConfiguration('clickToOpenExternally')
      .get<number>('remote.pollIntervalSeconds', 3);
    this.lastStat = this.statKey();
    this.timer = setInterval(() => {
      const k = this.statKey();
      if (k !== this.lastStat) {
        this.lastStat = k;
        this.schedule();
      }
    }, Math.max(1, sec) * 1000);
  }

  stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.timer = undefined;
    if (this.debounce) {
      clearTimeout(this.debounce);
    }
    this.debounce = undefined;
  }

  private statKey(): string {
    try {
      const s = fs.statSync(this.rec.localPath);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return '';
    }
  }

  private schedule(): void {
    if (this.debounce) {
      clearTimeout(this.debounce);
    }
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.syncUp(false);
    }, 1500);
  }

  /** ローカルの変更をリモートへ書き戻す。force=true なら手動実行（結果を必ず通知）。 */
  async syncUp(force: boolean): Promise<void> {
    if (this.busy) {
      this.rerun = true;
      return;
    }
    this.busy = true;
    try {
      await this.doSyncUp(force);
    } finally {
      this.busy = false;
      if (this.rerun) {
        this.rerun = false;
        this.schedule();
      }
    }
  }

  private async doSyncUp(force: boolean): Promise<void> {
    let local: Uint8Array;
    try {
      local = await fs.promises.readFile(this.rec.localPath);
    } catch (e) {
      // 保存途中（ロック中・リネーム途中）の可能性があるので後で再試行
      if (!force) {
        this.schedule();
      } else {
        vscode.window.showErrorMessage(vscode.l10n.t('Cannot read the local file: {0}', (e as Error).message));
      }
      return;
    }
    const localHash = sha256(local);
    if (localHash === this.rec.localHashAtSync) {
      if (force) {
        vscode.window.showInformationMessage(vscode.l10n.t('{0}: no changes.', path.basename(this.rec.localPath)));
      }
      return;
    }

    const uri = this.uri;
    const name = path.basename(this.rec.localPath);

    // リモートが開いた後に変更されていないか確認（楽観的ロック）
    let conflict = false;
    let remoteGone = false;
    try {
      const st = await vscode.workspace.fs.stat(uri);
      if (st.mtime !== this.rec.baseMtime || st.size !== this.rec.baseSize) {
        const remote = await vscode.workspace.fs.readFile(uri);
        conflict = sha256(remote) !== this.rec.baseHash;
      }
    } catch (e) {
      if (e instanceof vscode.FileSystemError && e.code === 'FileNotFound') {
        remoteGone = true;
      } else {
        vscode.window.showErrorMessage(
          vscode.l10n.t('{0}: write-back is on hold because the remote file could not be checked ({1}). Run "Upload Local Changes Now" to retry.', name, (e as Error).message)
        );
        return;
      }
    }

    let target = uri;
    if (conflict || remoteGone) {
      const OVERWRITE = vscode.l10n.t('Overwrite');
      const SAVE_AS = vscode.l10n.t('Save as a Copy on the Remote');
      const RECREATE = vscode.l10n.t('Recreate');
      const msg = remoteGone
        ? vscode.l10n.t('{0}: the remote file has been deleted or moved.', name)
        : vscode.l10n.t('{0}: the remote file was changed by someone else after you opened it. Overwriting it will discard those changes.', name);
      const choice = await vscode.window.showWarningMessage(
        msg,
        {
          modal: true,
          detail: vscode.l10n.t('If you cancel, your changes stay only in the local copy ({0}), and you will be asked again the next time you save.', this.rec.localPath),
        },
        remoteGone ? RECREATE : OVERWRITE,
        SAVE_AS
      );
      if (choice === SAVE_AS) {
        target = conflictCopyUri(uri);
      } else if (choice !== OVERWRITE && choice !== RECREATE) {
        // 中止: この内容では再確認しない
        this.rec.localHashAtSync = localHash;
        await this.mgr.persist();
        return;
      }
    }

    try {
      await vscode.workspace.fs.writeFile(target, local);
    } catch (e) {
      vscode.window.showErrorMessage(vscode.l10n.t('{0}: write-back failed ({1}).', name, (e as Error).message));
      return;
    }

    this.rec.localHashAtSync = localHash;
    if (target.toString() === uri.toString()) {
      const st = await vscode.workspace.fs.stat(uri);
      this.rec.baseMtime = st.mtime;
      this.rec.baseSize = st.size;
      this.rec.baseHash = localHash;
      vscode.window.setStatusBarMessage(`$(cloud-upload) ${vscode.l10n.t('Wrote back {0}', name)}`, 4000);
    } else {
      vscode.window.showInformationMessage(
        vscode.l10n.t('Saved to the remote as {0}. The original file was not changed.', path.posix.basename(target.path))
      );
    }
    await this.mgr.persist();
  }

  /** ローカルに未送信の変更があるか */
  async hasUnsentChanges(): Promise<boolean> {
    if (this.rec.mode !== 'writeBack') {
      return false;
    }
    try {
      const data = await fs.promises.readFile(this.rec.localPath);
      return sha256(data) !== this.rec.localHashAtSync;
    } catch {
      return false;
    }
  }
}

export class RemoteSessionManager implements vscode.Disposable {
  private sessions = new Map<string, Session>();

  constructor(private readonly context: vscode.ExtensionContext) {
    const saved = context.globalState.get<SessionRecord[]>(SESSIONS_KEY, []);
    for (const rec of saved) {
      this.sessions.set(rec.remoteUri, new Session(rec, this));
    }
  }

  async persist(): Promise<void> {
    await this.context.globalState.update(
      SESSIONS_KEY,
      [...this.sessions.values()].map((s) => s.rec)
    );
  }

  /** リモートのファイルを一時フォルダにダウンロードし、ローカルパスを返す。キャンセル時は undefined。 */
  async prepare(uri: vscode.Uri, forcedMode?: RemoteMode): Promise<string | undefined> {
    const mode = forcedMode ?? (await this.resolveMode(uri));
    if (!mode) {
      return undefined;
    }
    const key = uri.toString();
    const existing = this.sessions.get(key);

    if (existing && (await existing.hasUnsentChanges())) {
      const USE_LOCAL = vscode.l10n.t('Open Local Copy');
      const UPLOAD = vscode.l10n.t('Write Back, Then Open');
      const DISCARD = vscode.l10n.t('Discard and Download Again');
      const c = await vscode.window.showWarningMessage(
        vscode.l10n.t('{0}: the local copy has changes that have not been written back to the remote.', path.posix.basename(uri.path)),
        { modal: true },
        USE_LOCAL,
        UPLOAD,
        DISCARD
      );
      if (c === USE_LOCAL) {
        existing.startWatching();
        return existing.rec.localPath;
      }
      if (c === UPLOAD) {
        await existing.syncUp(true);
        if (await existing.hasUnsentChanges()) {
          return undefined; // 書き戻しを中止した
        }
      } else if (c !== DISCARD) {
        return undefined;
      }
    }

    const st = await vscode.workspace.fs.stat(uri);
    const data = await vscode.workspace.fs.readFile(uri);
    const hash = sha256(data);
    const localPath = existing?.rec.localPath ?? localPathFor(uri);

    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
    await makeWritable(localPath);
    let reuseLocked = false;
    try {
      await fs.promises.writeFile(localPath, data);
    } catch (e) {
      // アプリが開いていてロックされている（Windows）等。既存ローカルが同内容ならそれを開く。
      try {
        const cur = await fs.promises.readFile(localPath);
        if (sha256(cur) === hash) {
          reuseLocked = true;
        } else {
          throw e;
        }
      } catch {
        throw new Error(
          vscode.l10n.t('Cannot update the temporary file (it may still be open in an app): {0}', (e as Error).message)
        );
      }
    }
    if (mode === 'readonly' && !reuseLocked) {
      // Windows では読み取り専用属性になる
      await fs.promises.chmod(localPath, 0o444);
    }

    existing?.stopWatching();
    const rec: SessionRecord = {
      remoteUri: key,
      localPath,
      mode,
      baseMtime: st.mtime,
      baseSize: st.size,
      baseHash: hash,
      localHashAtSync: hash,
    };
    const session = new Session(rec, this);
    this.sessions.set(key, session);
    session.startWatching();
    await this.persist();
    return localPath;
  }

  private async resolveMode(uri: vscode.Uri): Promise<RemoteMode | undefined> {
    const setting = vscode.workspace
      .getConfiguration('clickToOpenExternally')
      .get<string>('remote.mode', 'ask');
    if (setting === 'readonly' || setting === 'writeBack') {
      return setting;
    }
    const remembered = this.context.globalState.get<RemoteMode>(CHOICE_PREFIX + uri.toString());
    if (remembered) {
      return remembered;
    }
    type Item = vscode.QuickPickItem & { mode: RemoteMode; remember: boolean };
    const items: Item[] = [
      {
        label: `$(lock) ${vscode.l10n.t('Open read-only')}`,
        description: vscode.l10n.t('Opens a read-only temporary copy. The remote file is not changed.'),
        mode: 'readonly',
        remember: false,
      },
      {
        label: `$(sync) ${vscode.l10n.t('Edit and write back')}`,
        description: vscode.l10n.t('Saving overwrites the remote file. You are warned only if someone else has changed it.'),
        mode: 'writeBack',
        remember: false,
      },
      {
        label: `$(lock) ${vscode.l10n.t("Read-only (don't ask again for this file)")}`,
        mode: 'readonly',
        remember: true,
      },
      {
        label: `$(sync) ${vscode.l10n.t("Write back (don't ask again for this file)")}`,
        mode: 'writeBack',
        remember: true,
      },
    ];
    const pick = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('{0} is a remote file', path.posix.basename(uri.path)),
      placeHolder: vscode.l10n.t('Select how to open it (Esc to cancel)'),
    });
    if (!pick) {
      return undefined;
    }
    if (pick.remember) {
      await this.context.globalState.update(CHOICE_PREFIX + uri.toString(), pick.mode);
    }
    return pick.mode;
  }

  async resetChoices(): Promise<number> {
    const keys = this.context.globalState.keys().filter((k) => k.startsWith(CHOICE_PREFIX));
    for (const k of keys) {
      await this.context.globalState.update(k, undefined);
    }
    return keys.length;
  }

  /** このウィンドウで接続中のリモートに属するか */
  private isReachable(uri: vscode.Uri): boolean {
    return (vscode.workspace.workspaceFolders ?? []).some(
      (f) => f.uri.scheme === uri.scheme && f.uri.authority === uri.authority
    );
  }

  /** 起動時: 未送信の変更を通知し、同期済みの一時ファイルを掃除する */
  async startup(): Promise<void> {
    const pending: Session[] = [];
    for (const [key, s] of [...this.sessions]) {
      if (!fs.existsSync(s.rec.localPath)) {
        this.sessions.delete(key);
        continue;
      }
      if (await s.hasUnsentChanges()) {
        if (this.isReachable(s.uri)) {
          pending.push(s);
        }
        continue;
      }
      // 同期済み・読み取り専用は削除（アプリで開いていて消せなければ次回）
      try {
        await makeWritable(s.rec.localPath);
        await fs.promises.rm(path.dirname(s.rec.localPath), { recursive: true, force: true });
        this.sessions.delete(key);
      } catch {
        if (s.rec.mode === 'readonly') {
          await fs.promises.chmod(s.rec.localPath, 0o444).catch(() => undefined);
        }
      }
    }
    await this.persist();

    for (const s of pending) {
      const name = path.posix.basename(s.uri.path);
      const UPLOAD = vscode.l10n.t('Write Back');
      const OPEN = vscode.l10n.t('Show Local Copy in Folder');
      const DISCARD = vscode.l10n.t('Discard');
      const c = await vscode.window.showWarningMessage(
        vscode.l10n.t('{0}: there are changes from last time that have not been written back to the remote.', name),
        UPLOAD,
        OPEN,
        DISCARD
      );
      if (c === UPLOAD) {
        await s.syncUp(true);
        s.startWatching();
      } else if (c === OPEN) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(s.rec.localPath));
      } else if (c === DISCARD) {
        await this.stop(s.rec.remoteUri);
      }
    }
  }

  writeBackSessions(): SessionRecord[] {
    return [...this.sessions.values()].filter((s) => s.rec.mode === 'writeBack').map((s) => s.rec);
  }

  allSessions(): SessionRecord[] {
    return [...this.sessions.values()].map((s) => s.rec);
  }

  async uploadNow(key: string): Promise<void> {
    await this.sessions.get(key)?.syncUp(true);
  }

  /** セッションを止めて一時ファイルを削除する */
  async stop(key: string): Promise<void> {
    const s = this.sessions.get(key);
    if (!s) {
      return;
    }
    s.stopWatching();
    await makeWritable(s.rec.localPath);
    await fs.promises
      .rm(path.dirname(s.rec.localPath), { recursive: true, force: true })
      .catch((e) =>
        vscode.window.showWarningMessage(vscode.l10n.t('Could not delete the temporary file: {0}', (e as Error).message))
      );
    this.sessions.delete(key);
    await this.persist();
  }

  dispose(): void {
    for (const s of this.sessions.values()) {
      s.stopWatching();
    }
  }
}
