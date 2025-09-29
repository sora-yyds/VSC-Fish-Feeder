// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import * as fs from 'fs';

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {
	console.log('Stealth Reader activated');

	const state = new StealthState(context);

	// Commands
	context.subscriptions.push(
		vscode.commands.registerCommand('stealthReader.start', () => state.start()),
		vscode.commands.registerCommand('stealthReader.stop', () => state.stop()),
		vscode.commands.registerCommand('stealthReader.loadFile', () => state.loadFileViaPicker()),
		vscode.commands.registerCommand('stealthReader.toggleFakeLog', () => state.toggleFakeLog()),
		vscode.commands.registerCommand('stealthReader.bossKey', () => state.bossKey())
	);

	// Auto-load configured file on activation
	state.tryAutoLoadConfiguredFile();

	// Register side panel webview view
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider('stealthReader.view', new StealthViewProvider(state))
	);
}

// This method is called when your extension is deactivated
export function deactivate() {}

class StealthState {
	private ctx: vscode.ExtensionContext;
	private enabled = false;
	private text: string = '';
	private idx = 0;
	private disposables: vscode.Disposable[] = [];
	private lastSavedDocText: Map<string, string> = new Map();
	private lastBossHidden: Map<string, string> = new Map();
	private outputChannel: vscode.OutputChannel | undefined;
	private logTimer: NodeJS.Timeout | undefined;
	private statusEmitter = new vscode.EventEmitter<void>();

	constructor(ctx: vscode.ExtensionContext) {
		this.ctx = ctx;
	}

	// Configuration helpers
	private get config() {
		return vscode.workspace.getConfiguration();
	}

	private get charsPerKeypress(): number {
		const n = this.config.get<number>('stealthReader.display.charsPerKeypress', 1);
		return Math.max(1, Math.floor(n));
	}

	private get useFakeCodeComment(): boolean {
		return this.config.get<boolean>('stealthReader.rendering.useFakeCodeComment', true);
	}

	private get configuredFilePath(): string | undefined {
		const p = this.config.get<string>('stealthReader.content.filePath', '').trim();
		return p || undefined;
	}

	async tryAutoLoadConfiguredFile() {
		const file = this.configuredFilePath;
		if (file) {
			await this.loadTextFromFile(file);
		}
	}

	async loadFileViaPicker() {
		const allowAny = this.config.get<boolean>('stealthReader.content.allowAnyFile', true);
		const uri = await vscode.window.showOpenDialog({
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: false,
			openLabel: 'Load Text',
			filters: allowAny ? undefined : {
				'Text/Markdown（文本/标记）': ['txt', 'md'],
				'C/C++': ['c', 'h', 'hpp', 'hh', 'cpp', 'cc', 'cxx', 'ino'],
				'C#': ['cs'],
				'Java/Scala/Kotlin': ['java', 'scala', 'kt', 'kts'],
				'JavaScript/TypeScript': ['js', 'mjs', 'cjs', 'ts', 'tsx'],
				'Python/Ruby/R': ['py', 'rb', 'r'],
				'Go/Rust': ['go', 'rs'],
				'Shell/Batch/PowerShell': ['sh', 'bash', 'zsh', 'cmd', 'bat', 'ps1', 'psm1'],
				'Other Code（其它代码）': ['php', 'swift', 'sql', 'lua', 'hs'],
				'All Files（所有文件）': ['*']
			}
		});
		if (!uri || uri.length === 0) {
			return;
		}
		const file = uri[0].fsPath;
		await this.loadTextFromFile(file);
		await this.config.update('stealthReader.content.filePath', file, vscode.ConfigurationTarget.Global);
		vscode.window.showInformationMessage('Stealth Reader: 已加载文本源');
	}

	private async loadTextFromFile(file: string) {
		try {
			const content = await fs.promises.readFile(file, 'utf8');
			// Normalize newlines
			this.text = content.replace(/\r\n/g, '\n');
			this.idx = 0;
		} catch (e: any) {
			vscode.window.showErrorMessage(`无法读取文件: ${e?.message ?? e}`);
		}
	}

	start() {
		if (this.enabled) {
			vscode.window.showInformationMessage('Stealth Reader 已在运行');
			return;
		}
		if (!this.text) {
			vscode.window.showWarningMessage('尚未加载文本源，请先执行 Stealth Reader: Load Text File');
		}

		this.enabled = true;
		this.hookTyping();
		vscode.window.setStatusBarMessage('$(eye) Stealth Reader ON', 3000);
	this.statusEmitter.fire();
	}

	stop() {
		if (!this.enabled) {
			return;
		}
		this.enabled = false;
		this.unhookTyping();
		vscode.window.setStatusBarMessage('Stealth Reader OFF', 2000);
	this.statusEmitter.fire();
	}

	private hookTyping() {
		// Intercept type and paste commands
		// 1) type
		this.disposables.push(
			vscode.commands.registerCommand('type', async (args) => {
				if (!this.enabled) {
					return await vscode.commands.executeCommand('default:type', args);
				}
				await this.insertNextChunk();
			})
		);
		// 2) paste (two possible ids)
		this.disposables.push(
			vscode.commands.registerCommand('paste', async () => {
				if (!this.enabled) {
					return await vscode.commands.executeCommand('default:paste');
				}
				await this.insertNextChunk();
			})
		);
		this.disposables.push(
			vscode.commands.registerCommand('editor.action.clipboardPasteAction', async () => {
				if (!this.enabled) {
					return await vscode.commands.executeCommand('default:paste');
				}
				await this.insertNextChunk();
			})
		);
		// 3) cut
		this.disposables.push(
			vscode.commands.registerCommand('editor.action.clipboardCutAction', async () => {
				if (!this.enabled) {
					return await vscode.commands.executeCommand('default:cut');
				}
				await this.insertNextChunk();
			})
		);
		// 4) delete keys
		this.disposables.push(
			vscode.commands.registerCommand('deleteLeft', async () => {
				if (!this.enabled) {
					return await vscode.commands.executeCommand('default:deleteLeft');
				}
				await this.insertNextChunk();
			})
		);
		this.disposables.push(
			vscode.commands.registerCommand('deleteRight', async () => {
				if (!this.enabled) {
					return await vscode.commands.executeCommand('default:deleteRight');
				}
				await this.insertNextChunk();
			})
		);
		// 3) handle enter/backspace etc: they call type/replace via default normally, but we intercept similarly via type handler above
	}

	private unhookTyping() {
		vscode.Disposable.from(...this.disposables).dispose();
		this.disposables = [];
	}

	private getLanguageCommentPrefix(langId?: string): string | undefined {
		const id = langId ?? vscode.window.activeTextEditor?.document.languageId;
	switch (id) {
			case 'javascript':
			case 'typescript':
			case 'java':
			case 'c':
			case 'cpp':
			case 'csharp':
			case 'go':
			case 'rust':
			case 'kotlin':
			case 'swift':
			case 'scala':
			case 'php':
			case 'jsonc':
				return '// ';
			case 'python':
			case 'ruby':
			case 'shellscript':
			case 'makefile':
			case 'r':
			case 'yaml':
			case 'yml':
			case 'toml':
				return '# ';
			case 'haskell':
				return "-- ";
			case 'plaintext':
				return '// ';
			default:
				return '// ';
		}
	}

	private formatForFakeCode(chunk: string, editor: vscode.TextEditor): string {
		if (!this.useFakeCodeComment) {
			return chunk;
		}
		const lang = editor.document.languageId;
		const breakLine = vscode.workspace.getConfiguration().get<boolean>('stealthReader.rendering.breakLineForComments', false);
		if (lang === 'markdown') {
			// Render as Markdown comment lines using link-ref trick: [//]: # (text)
			const sel = editor.selection;
			const atLineStart = sel.active.character === 0;
			const text = chunk
				.split('\n')
				.map(l => `[//]: # (${l})`)
				.join('\n');
			if (breakLine && !chunk.includes('\n') && !atLineStart) {
				return '\n' + text;
			}
			return text;
		}
		const prefix = this.getLanguageCommentPrefix(lang);
		if (!prefix) {
			return chunk;
		}
		// Apply prefix at each line start; if chunk has no newline and cursor not at line start,
		// insert a newline before to make it more“注释行”的观感
		const sel = editor.selection;
		const atLineStart = sel.active.character === 0;
		const text = chunk.split('\n').map(l => (l.length ? prefix + l : prefix.trim())).join('\n');
		if (breakLine && !chunk.includes('\n') && !atLineStart) {
			return '\n' + text;
		}
		return text;
	}

	private async insertNextChunk() {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return;
		}

		// Initialize lastSaved snapshot for this document on first write
		const key = editor.document.uri.toString();
		if (!this.lastSavedDocText.has(key)) {
			const uri = editor.document.uri;
			if (uri.scheme === 'file') {
				try {
					const disk = fs.readFileSync(uri.fsPath, 'utf8');
					this.lastSavedDocText.set(key, disk);
				} catch {
					this.lastSavedDocText.set(key, editor.document.getText());
				}
			} else {
				this.lastSavedDocText.set(key, editor.document.getText());
			}
		}

		const n = this.charsPerKeypress;
		if (!this.text) {
			// fallback: echo a comment to avoid obvious no-op
			await editor.edit((eb) => eb.insert(editor.selection.active, this.formatForFakeCode('.', editor)));
			return;
		}
		const endIdx = Math.min(this.idx + n, this.text.length);
		let chunk = this.text.slice(this.idx, endIdx);
		if (chunk.length === 0) {
			// loop to start
			this.idx = 0;
			const end2 = Math.min(n, this.text.length);
			chunk = this.text.slice(0, end2);
		}
		this.idx += chunk.length;

		const rendered = this.formatForFakeCode(chunk, editor);
		await editor.edit((eb) => {
			// Replace selection if exists, else insert at cursor
			if (!editor.selection.isEmpty) {
				eb.replace(editor.selection, rendered);
			} else {
				eb.insert(editor.selection.active, rendered);
			}
		}, { undoStopAfter: false, undoStopBefore: false });
	}

	async bossKey() {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			return;
		}
		const key = editor.document.uri.toString();

		// Toggle behavior: if currently showing real code (due to previous panic), restore hidden text
		if (this.lastBossHidden.has(key)) {
			const hidden = this.lastBossHidden.get(key)!;
			await this.replaceWholeDocument(editor, hidden);
			this.lastBossHidden.delete(key);
			vscode.window.setStatusBarMessage('Boss Key: 恢复到上次阅读进度', 2000);
			return;
		}

		// Save current (possibly fake) content then restore latest saved real content from disk if possible
		const current = editor.document.getText();
		this.lastBossHidden.set(key, current);

		const uri = editor.document.uri;
		let restored = '';
		let restoredOk = false;
		if (uri.scheme === 'file') {
			try {
				restored = fs.readFileSync(uri.fsPath, 'utf8');
				restoredOk = true;
			} catch {
				// ignore
			}
		}
		if (!restoredOk) {
			const snap = this.lastSavedDocText.get(key);
			if (snap !== undefined) {
				restored = snap;
				restoredOk = true;
			}
		}
		if (!restoredOk) {
			// Fallback to VS Code revert
			await vscode.commands.executeCommand('workbench.action.files.revert');
			vscode.window.setStatusBarMessage('Boss Key: 已恢复为已保存内容', 2000);
			return;
		}

		await this.replaceWholeDocument(editor, restored);
		vscode.window.setStatusBarMessage('Boss Key: 已恢复真实代码', 2000);
	}

	private async replaceWholeDocument(editor: vscode.TextEditor, text: string) {
		const doc = editor.document;
		const lastLine = doc.lineAt(doc.lineCount - 1);
		const range = new vscode.Range(new vscode.Position(0, 0), lastLine.range.end);
		await editor.edit(eb => eb.replace(range, text), { undoStopAfter: false, undoStopBefore: false });
	}

	toggleFakeLog() {
		if (!this.outputChannel) {
			this.outputChannel = vscode.window.createOutputChannel('Stealth Reader Logs');
		}
		if (this.logTimer) {
			clearInterval(this.logTimer);
			this.logTimer = undefined;
			this.outputChannel.appendLine('[stopped fake log]');
			vscode.window.setStatusBarMessage('Fake Log 停止', 2000);
			return;
		}
		this.outputChannel.show(true);
		this.outputChannel.appendLine('[start fake log]');
		this.logTimer = setInterval(() => this.emitFakeLog(), 900);
		vscode.window.setStatusBarMessage('Fake Log 运行中...', 1500);
	}

	private emitFakeLog() {
		if (!this.outputChannel) {
			return;
		}
		const msgs = [
			'Compiling modules...',
			'Compiling module core',
			'Running unit tests...',
			'Test case passed',
			'Linting completed with 0 warnings',
			'Deploy step: copying artifacts',
			'Service started on port 8080',
			'Processing batch job...',
			'Cache warmed',
			'Build successful',
		];
		const pick = msgs[Math.floor(Math.random() * msgs.length)];
		const time = new Date().toISOString();
		this.outputChannel.appendLine(`${time} - ${pick}`);
	}
}

class StealthViewProvider implements vscode.WebviewViewProvider {
		constructor(private readonly state: StealthState) {}

		resolveWebviewView(view: vscode.WebviewView) {
				view.webview.options = { enableScripts: true };
				const updateHtml = () => {
						const cfg = vscode.workspace.getConfiguration();
						const useComment = cfg.get<boolean>('stealthReader.rendering.useFakeCodeComment', true);
						const allowAny = cfg.get<boolean>('stealthReader.content.allowAnyFile', true);
						const filePath = cfg.get<string>('stealthReader.content.filePath', '') || '';
						const chars = cfg.get<number>('stealthReader.display.charsPerKeypress', 1) ?? 1;
						const enabled = (this.state as any).enabled === true ? true : false;
						view.webview.html = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
	<meta charset="UTF-8" />
	<style>
		:root { color-scheme: light dark; }
		body { font-family: var(--vscode-font-family); padding: 8px; }
		.section { border: 1px solid var(--vscode-editorWidget-border); border-radius: 6px; padding: 8px; margin-bottom: 10px; }
		.item { display: grid; grid-template-columns: 1fr auto; grid-column-gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--vscode-editorWidget-border); }
		.item:last-child { border-bottom: none; }
		.title { font-weight: 600; }
		.desc { font-size: 12px; opacity: 0.7; margin-top: 2px; }
		.actions { display: flex; align-items: center; gap: 6px; }
		button { padding: 4px 10px; }
		.muted { opacity: 0.8; }
		.code { font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); padding: 4px; border-radius: 4px; border: 1px solid var(--vscode-editorWidget-border); }
		input[type="text"], input[type="number"] { width: 100%; box-sizing: border-box; }
		.status-ok { color: var(--vscode-testing-iconPassed); }
		.status-off { opacity: 0.75; }
	</style>
</head>
<body>
	<div class="section">
		<div class="item">
			<div>
				<div class="title">状态｜Status</div>
				<div class="desc">当前模式：<span class="${enabled ? 'status-ok' : 'status-off'}">${enabled ? '已启动（拦截输入中）' : '未启动'}</span></div>
			</div>
			<div class="actions">
				<button id="start">启动</button>
				<button id="stop">停止</button>
			</div>
		</div>
		<div class="item">
			<div>
				<div class="title">加载文件｜Load File</div>
				<div class="desc">选择本地文件作为阅读源（支持任意类型，按原始文本读取）</div>
			</div>
			<div class="actions">
				<button id="load">加载文件</button>
			</div>
		</div>
		<div class="item">
			<div>
				<div class="title">老板键｜Boss Key</div>
				<div class="desc">一键恢复到已保存的真实代码；再次触发恢复摸鱼内容 <code>Alt+\\</code></div>
			</div>
			<div class="actions">
				<button id="boss">老板键</button>
			</div>
		</div>
		<div class="item">
			<div>
				<div class="title">伪日志｜Fake Log</div>
				<div class="desc">在“输出”面板滚动编译/测试等伪造日志</div>
			</div>
			<div class="actions">
				<button id="log">切换伪日志</button>
			</div>
		</div>
	</div>

	<div class="section">
		<div class="item">
			<div>
				<div class="title">伪装为注释｜Use Fake Code Comment</div>
				<div class="desc">根据当前语言，为每行添加注释前缀</div>
			</div>
			<div class="actions">
				<label class="muted"><input id="useComment" type="checkbox" ${useComment ? 'checked' : ''}/> 启用</label>
			</div>
		</div>
		<div class="item">
			<div>
				<div class="title">允许任意文件类型｜Allow Any File</div>
				<div class="desc">文件选择器不过滤后缀，任意文件都可作为阅读源</div>
			</div>
			<div class="actions">
				<label class="muted"><input id="allowAny" type="checkbox" ${allowAny ? 'checked' : ''}/> 启用</label>
			</div>
		</div>
		<div class="item">
			<div>
				<div class="title">每次按键显示字符数｜Chars Per Keypress</div>
				<div class="desc">调整每次按键插入的字符数量（≥1）</div>
			</div>
			<div class="actions" style="min-width:160px">
				<input id="chars" type="number" min="1" step="1" value="${chars}"/>
				<button id="applyChars">应用</button>
			</div>
		</div>
	</div>

	<div class="section">
		<div class="title">当前文件｜Current File</div>
		<div class="desc">${filePath ? '' : '尚未选择文件；请选择一个文件作为阅读源。'}</div>
		<div class="code" style="margin-top:6px; white-space: nowrap; overflow: auto;">${(filePath||'').replace(/&/g,'&amp;').replace(/</g,'&lt;')}</div>
	</div>
	<script>
		const vscode = acquireVsCodeApi();
		const byId = (id) => document.getElementById(id);
		byId('load').onclick = () => vscode.postMessage({ type: 'cmd', value: 'load' });
		byId('start').onclick = () => vscode.postMessage({ type: 'cmd', value: 'start' });
		byId('stop').onclick = () => vscode.postMessage({ type: 'cmd', value: 'stop' });
		byId('boss').onclick = () => vscode.postMessage({ type: 'cmd', value: 'boss' });
		byId('log').onclick = () => vscode.postMessage({ type: 'cmd', value: 'log' });
		byId('useComment').onchange = (e) => vscode.postMessage({ type: 'setting', key: 'stealthReader.rendering.useFakeCodeComment', value: e.target.checked });
		byId('allowAny').onchange = (e) => vscode.postMessage({ type: 'setting', key: 'stealthReader.content.allowAnyFile', value: e.target.checked });
		byId('applyChars').onclick = () => {
			const v = parseInt(byId('chars').value, 10);
			if (isFinite(v) && v >= 1) {
				vscode.postMessage({ type: 'setting', key: 'stealthReader.display.charsPerKeypress', value: v });
			}
		};
	</script>
</body>
</html>`;
				};

				updateHtml();

				// reflect config changes
				const cfgListener = vscode.workspace.onDidChangeConfiguration((e) => {
						if (e.affectsConfiguration('stealthReader.rendering.useFakeCodeComment') || e.affectsConfiguration('stealthReader.content.allowAnyFile') || e.affectsConfiguration('stealthReader.content.filePath')) {
								updateHtml();
						}
				});
				// reflect start/stop status
				const disp2 = this.state['statusEmitter'].event(updateHtml);
				view.onDidDispose(() => { cfgListener.dispose(); disp2.dispose?.(); });

				view.webview.onDidReceiveMessage(async (msg) => {
						if (msg.type === 'cmd') {
								switch (msg.value) {
										case 'load': return vscode.commands.executeCommand('stealthReader.loadFile');
										case 'start': return vscode.commands.executeCommand('stealthReader.start');
										case 'stop': return vscode.commands.executeCommand('stealthReader.stop');
										case 'boss': return vscode.commands.executeCommand('stealthReader.bossKey');
										case 'log': return vscode.commands.executeCommand('stealthReader.toggleFakeLog');
								}
						} else if (msg.type === 'setting' && typeof msg.key === 'string') {
								await vscode.workspace.getConfiguration().update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
								updateHtml();
						}
				});
		}
}
