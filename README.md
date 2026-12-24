# Click to Open Externally

**Click a file in the VS Code Explorer. It opens in your favorite desktop app.**

Excel for `.xlsx`, PowerPoint for `.pptx`, your image viewer for `.png`. Pick an app for each file type, then click to open.

![Right-click a spreadsheet, choose "Always Open with This App", and from then on a click opens it in the app](images/demo.gif)

[日本語の説明はこちら](https://github.com/mu-777/vscode-click-to-open-externally/blob/main/README.ja.md)

- **Just click.** No right-click menu or shortcut needed once an extension is set up.
- **It remembers.** Open a file from the right-click menu once, choose **Always Open with This App**, and you are done.
- **Works on remotes.** With SSH, WSL, and Dev Containers, the file is downloaded and opened on your own PC. If you want, saving it uploads your changes, with a warning if someone else has changed the file in the meantime.

## Quick start

1. Right-click a file in the Explorer and select **Open in External App**. To use an app other than the OS default, select **Open in External App (Choose App)...**.
2. When asked whether to open that file type with the app from now on, select **Always Open with This App**.
3. From now on, click any file with that extension to open it in the app.

To open such a file inside VS Code instead, right-click it and select **Open in VS Code**.

## Settings

Search for "Click to Open Externally" in the Settings editor (`Ctrl+,` / `Cmd+,`). Under **Apps**, select **Add Item** and enter an extension and an app.

| App value | Opens the file with |
|---|---|
| `default` | The OS default app |
| Path to an executable, e.g. `C:\Program Files\Microsoft Office\root\Office16\EXCEL.EXE` | That app |
| macOS app name, e.g. `Microsoft PowerPoint` | That app (`open -a`) |

Extensions are case-insensitive, and the leading dot is optional. For compound extensions such as `.tar.gz`, the longest match wins.

| Setting | Default | Description |
|---|---|---|
| `clickToOpenExternally.apps` | `{}` | The app for each extension |
| `clickToOpenExternally.rules` | `[]` | Apps that need launch arguments (see below) |
| `clickToOpenExternally.autoAssociate` | `true` | Keep `workbench.editorAssociations` in sync with `apps` and `rules`. You are asked before anything changes |
| `clickToOpenExternally.remote.mode` | `ask` | How to open remote files: `ask`, `readonly`, or `writeBack` |
| `clickToOpenExternally.remote.pollIntervalSeconds` | `3` | In write-back mode, how often to check for changes that file watching may have missed |

### Launch arguments

If an app needs launch arguments, use `rules` in `settings.json`. `${file}`, `${fileBasename}`, and `${fileDirname}` are replaced. If an extension is in both `apps` and `rules`, `apps` wins.

```jsonc
"clickToOpenExternally.rules": [
  { "extensions": [".docx"], "app": "C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE", "args": ["/q", "${file}"] }
]
```

## Remote files (SSH, WSL, Dev Containers)

The extension runs on your own PC, so there is nothing to install on the remote. It downloads the file to a temporary folder and opens it in one of two modes. By default, you choose the mode each time.

| Mode | What happens |
|---|---|
| Read-only | Opens a read-only copy. The remote file is not changed |
| Write back | Each time you save, the file is uploaded to the remote |

Before uploading, the extension checks whether the remote file has changed since you opened it. If it has, you can overwrite it, save yours as a copy next to it, or cancel.

- Write-back works while the VS Code window you opened the file from is open.
- If changes were not uploaded, you are notified the next time you open that remote.
- Use **Upload Local Changes Now** in the Command Palette if a save was not detected.

## Good to know

- **A tab flashes briefly** when you click a file. The VS Code API does not allow opening a file without one.
- **A single click opens the app**, because that is how VS Code opens files by default. To require a double-click, set `"workbench.list.openMode": "doubleClick"` (this applies to all files).
- **Before uninstalling**, run **Remove editorAssociations Added by This Extension** in the Command Palette. Otherwise the entries stay in your user settings.
- Excel cannot open two workbooks with the same name at once, even from different folders.
- If someone else saves the remote file in the instant between the check and the upload, their change cannot be detected.
- On Windows, the default app is started through `cmd`, so a path containing `%` may be expanded as an environment variable.

## Feedback

Please report bugs and requests in [GitHub Issues](https://github.com/mu-777/vscode-click-to-open-externally/issues). English and Japanese are both welcome.
