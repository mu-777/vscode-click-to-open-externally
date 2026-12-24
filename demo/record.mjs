// README 用のデモ GIF を録画する（Linux + Xvfb 用。.github/workflows/demo.yml から実行する）
// 使い方: node demo/record.mjs <en|ja> <VS Code の実行ファイル> <開くフォルダ> <出力 GIF>
// VS Code の画面（DOM）から要素の位置を調べ、xdotool で本物のマウスを動かす。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [locale, code, workspace, outGif] = process.argv.slice(2);
const W = 1280;
const H = 720;
const CODE_W = 620; // 残りに LibreOffice を置く
const CAPTION_H = 64;
const PORT = 9222;
const work = path.resolve(path.dirname(outGif), `work-${locale}`);
fs.mkdirSync(work, { recursive: true });

// ラベルは拡張機能の翻訳ファイルから取る（文言を変えてもずれないように）
const nls = JSON.parse(fs.readFileSync(locale === 'ja' ? 'package.nls.ja.json' : 'package.nls.json', 'utf8'));
const bundle = JSON.parse(fs.readFileSync('l10n/bundle.l10n.ja.json', 'utf8'));
const t = (s) => (locale === 'ja' ? bundle[s] : s);
const captions =
  locale === 'ja'
    ? ['1. 右クリック →「外部アプリで開く」', '2.「常にこのアプリで開く」を選ぶ', '3. 次からは、クリックするだけ']
    : ['1. Right-click, then "Open in External App"', '2. Choose "Always Open with This App"', '3. From now on, just click'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();

async function until(what, fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) {
      return v;
    }
    if (Date.now() > end) {
      sh('import', '-window', 'root', path.join(work, 'error.png'));
      throw new Error(`timeout: ${what}`);
    }
    await sleep(100);
  }
}

/** VS Code の画面で JavaScript を実行する関数を返す（Chrome DevTools Protocol） */
async function connect() {
  const page = await until('VS Code', async () => {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    return list.find((p) => p.type === 'page' && p.url.includes('workbench'));
  });
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const waiting = new Map();
  ws.onmessage = (m) => {
    const r = JSON.parse(m.data);
    waiting.get(r.id)?.(r);
    waiting.delete(r.id);
  };
  let id = 0;
  return async (expression) => {
    const r = await new Promise((resolve) => {
      waiting.set(++id, resolve);
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    return r.result?.result?.value;
  };
}

/** selector に一致し、表示文字列が text の要素の中心（画面座標）。右クリックメニューは shadow DOM の中にある */
const locate = (selector, text) => `(() => {
  const walk = (root) => {
    for (const e of root.querySelectorAll(${JSON.stringify(selector)})) {
      const r = e.getBoundingClientRect();
      if (e.textContent.trim() === ${JSON.stringify(text)} && r.width > 0) return r;
    }
    for (const e of root.querySelectorAll('*')) {
      const r = e.shadowRoot && walk(e.shadowRoot);
      if (r) return r;
    }
  };
  const r = walk(document);
  const k = devicePixelRatio;
  return r && [Math.round((r.x + Math.min(r.width / 2, 60)) * k), Math.round((r.y + r.height / 2) * k)];
})()`;

let pos = [420, H / 2];
async function moveTo([x, y]) {
  const [x0, y0] = pos;
  const n = 28;
  for (let i = 1; i <= n; i++) {
    const k = 0.5 - Math.cos((Math.PI * i) / n) / 2;
    sh('xdotool', 'mousemove', String(Math.round(x0 + (x - x0) * k)), String(Math.round(y0 + (y - y0) * k)));
    await sleep(14);
  }
  pos = [x, y];
  await sleep(350);
}
const click = (button = 1) => sh('xdotool', 'click', String(button));
const appOpen = () => /budget\.xlsx.*LibreOffice/.test(sh('wmctrl', '-l'));

const userData = path.join(work, 'user-data');
fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
fs.copyFileSync('demo/settings.json', path.join(userData, 'User', 'settings.json'));
if (locale !== 'en') {
  // 言語パックはユーザーデータのフォルダごとに登録される
  const log = sh(
    path.join(path.dirname(code), 'bin/code'),
    `--user-data-dir=${userData}`,
    `--extensions-dir=${process.env.DEMO_EXTENSIONS}`,
    '--install-extension',
    `MS-CEINTL.vscode-language-pack-${locale}`
  );
  console.log(log);
}
const startCode = () => spawn(
  code,
  [
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${process.env.DEMO_EXTENSIONS}`,
    `--locale=${locale}`,
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-workspace-trust',
    workspace,
  ],
  { stdio: 'inherit' }
);

if (locale !== 'en') {
  // 言語パックは一度起動すると有効になり、次の起動から表示が変わる
  const packs = path.join(userData, 'languagepacks.json');
  const first = startCode();
  await until('言語パックの登録', () => fs.existsSync(packs) && fs.readFileSync(packs, 'utf8').includes(`"${locale}"`));
  await sleep(5000);
  first.kill();
  await new Promise((r) => first.once('exit', r));
  await sleep(2000);
}

// LibreOffice を一度開いて閉じる。窓の位置を覚えさせ、初回だけのお知らせを録画に入れない
const budget = path.join(workspace, 'budget.xlsx');
spawn('xdg-open', [budget], { stdio: 'inherit' });
await until('LibreOffice', appOpen);
await sleep(3000);
sh('wmctrl', '-r', 'LibreOffice', '-b', 'remove,maximized_vert,maximized_horz');
sh('wmctrl', '-r', 'LibreOffice', '-e', `0,${CODE_W},0,${W - CODE_W - 2},${H - 24}`);
await sleep(1500);
sh('wmctrl', '-c', 'LibreOffice');
await until('LibreOffice の終了', () => !appOpen());
await sleep(2000);

const vscode = startCode();

let ffmpeg;
try {
  const evaluate = await connect();
  const find = (selector, text) => until(`${selector} "${text}"`, () => evaluate(locate(selector, text)));
  const FILE = '.explorer-folders-view .monaco-list-row';
  await find(FILE, 'budget.xlsx');
  sh('wmctrl', '-r', 'Visual Studio Code', '-b', 'remove,maximized_vert,maximized_horz');
  sh('wmctrl', '-r', 'Visual Studio Code', '-e', `0,0,0,${CODE_W},${H}`);
  sh('xdotool', 'mousemove', String(pos[0]), String(pos[1]));
  await sleep(6000); // 拡張機能の起動と、起動直後の通知が落ち着くのを待つ
  sh('import', '-window', 'root', path.join(work, 'start.png'));

  const video = path.join(work, 'screen.mkv');
  ffmpeg = spawn(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-f', 'x11grab', '-framerate', '25', '-video_size', `${W}x${H}`, '-i', process.env.DISPLAY]
      .concat(['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', video]),
    { stdio: ['pipe', 'inherit', 'inherit'] }
  );
  await until('ffmpeg', () => fs.existsSync(video));
  const t0 = Date.now();
  const marks = [0];
  const mark = () => marks.push((Date.now() - t0) / 1000);

  await sleep(1000);
  await moveTo(await find(FILE, 'budget.xlsx'));
  click(3);
  await moveTo(await find('.action-label', nls['command.openExternal']));
  await sleep(400);
  click();
  await until('アプリの起動（右クリック）', appOpen);
  await sleep(1800);

  mark();
  await moveTo(await find('.notification-toast .monaco-button', t('Always Open with This App')));
  await sleep(500);
  click();
  await sleep(1200);
  sh('wmctrl', '-c', 'LibreOffice');
  await until('アプリの終了', () => !appOpen());
  await sleep(500);

  mark();
  await sleep(500);
  await moveTo([pos[0], H / 2]);
  await moveTo(await find(FILE, 'budget.xlsx'));
  await sleep(300);
  click();
  await until('アプリの起動（クリック）', appOpen);
  await sleep(3000);
  mark();

  ffmpeg.stdin.write('q');
  await new Promise((r) => ffmpeg.once('exit', r));
  ffmpeg = undefined;
  console.log('marks', marks);

  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'User', 'settings.json'), 'utf8'));
  if (saved['clickToOpenExternally.apps']?.['.xlsx'] !== 'default') {
    throw new Error('アプリが設定に記憶されていない');
  }

  const font = sh('fc-match', '-f', '%{file}', 'Noto Sans CJK JP:bold');
  const draw = captions.map((c, i) => {
    const f = path.join(work, `caption${i}.txt`);
    fs.writeFileSync(f, c);
    return `drawtext=fontfile=${font}:textfile=${f}:fontsize=30:fontcolor=white:x=(w-tw)/2:y=${H}+(${CAPTION_H}-th)/2:enable='between(t,${marks[i]},${marks[i + 1]})'`;
  });
  const filter = [
    `pad=${W}:${H + CAPTION_H}:0:0:color=0x0a4fc4`,
    ...draw,
    'fps=12',
    'scale=1000:-1:flags=lanczos',
    'split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
  ].join(',');
  sh('ffmpeg', '-y', '-loglevel', 'error', '-i', video, '-t', String(marks.at(-1)), '-vf', filter, outGif);
  // 中身を確認するためのコマ一覧（1 秒ごと）
  sh('ffmpeg', '-y', '-loglevel', 'error', '-i', outGif, '-vf', 'fps=1,scale=480:-1,tile=4x6', '-frames:v', '1', path.join(work, 'frames.png'));
  console.log(outGif, fs.statSync(outGif).size);
} finally {
  ffmpeg?.kill();
  vscode.kill();
}
