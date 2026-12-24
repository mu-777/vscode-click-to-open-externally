import { spawn, SpawnOptions } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Rule } from './rules';

export interface LaunchCommand {
  command: string;
  args: string[];
  options: SpawnOptions;
}

function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

function substitute(arg: string, file: string, platform: NodeJS.Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return arg
    .replace(/\$\{file\}/g, file)
    .replace(/\$\{fileBasename\}/g, p.basename(file))
    .replace(/\$\{fileDirname\}/g, p.dirname(file));
}

/** cmd.exe に渡す 1 引数を二重引用符で囲む（cmd では引用符内の " を "" にする） */
function cmdQuote(s: string): string {
  return '"' + s.replace(/"/g, '""') + '"';
}

/** 起動コマンドを組み立てる（テスト可能にするため副作用なし） */
export function buildLaunchCommand(
  rule: Rule,
  file: string,
  platform: NodeJS.Platform = process.platform
): LaunchCommand {
  const base: SpawnOptions = { detached: true, stdio: 'ignore', windowsHide: false };
  const app = expandHome(rule.app.trim());
  const args = (rule.args && rule.args.length > 0 ? rule.args : ['${file}']).map((a) =>
    substitute(a, file, platform)
  );

  if (app.toLowerCase() === 'default') {
    if (platform === 'win32') {
      // start の第1引数はウィンドウタイトル。空タイトルを渡してからパスを渡す。
      return {
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', `"start "" ${cmdQuote(file)}"`],
        options: { ...base, windowsVerbatimArguments: true },
      };
    }
    if (platform === 'darwin') {
      return { command: 'open', args: [file], options: base };
    }
    return { command: 'xdg-open', args: [file], options: base };
  }

  if (platform === 'darwin') {
    // パスでない名前（"Microsoft Excel"）や .app バンドルは open -a で起動する
    const isBundle = app.toLowerCase().endsWith('.app') || !app.includes('/');
    if (isBundle) {
      return { command: 'open', args: ['-a', app, ...args], options: base };
    }
  }

  if (platform === 'win32' && /\.(bat|cmd)$/i.test(app)) {
    // Node はセキュリティ上 .bat/.cmd を shell なしで起動できないため cmd.exe 経由にする
    const line = [cmdQuote(app), ...args.map(cmdQuote)].join(' ');
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      options: { ...base, windowsVerbatimArguments: true },
    };
  }

  return { command: app, args, options: base };
}

/** 外部アプリを起動する。プロセス起動に失敗した場合は reject する（アプリ内部のエラーは検知しない）。 */
export function launch(rule: Rule, file: string): Promise<void> {
  const cmd = buildLaunchCommand(rule, file);
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      const child = spawn(cmd.command, cmd.args, cmd.options);
      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(vscode.l10n.t('Failed to start {0} ({1})', cmd.command, err.message)));
        }
      });
      child.once('spawn', () => {
        if (!settled) {
          settled = true;
          child.unref();
          resolve();
        }
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
