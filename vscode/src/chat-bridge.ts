/**
 * AI 对话宿主适配：VS Code / Cursor / Windsurf / CodeBuddy / Trae / Cline / Continue / Roo Code。
 * 参考 fshell 的 chat-capability 实现：命令能力优先，宿主名只作辅助判断。
 * @module vscode/chat-bridge
 */

import * as vscode from 'vscode';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLocale } from '@jproxy/core/ui/i18n';

type ChatAdapter = 'codebuddy' | 'trae' | 'workbench-chat' | 'clipboard-focus' | 'clipboard';

interface ChatCapability {
  available: boolean;
  adapter?: ChatAdapter;
  focusCommand?: string;
  host?: string;
}

interface FocusAdapter {
  id: string;
  command: string;
  matches: (id: string) => boolean;
}

const CHAT_COMMANDS = {
  codebuddy: 'tencentcloud.codingcopilot.codeAction',
  trae: 'workbench.action.chat.icube.open',
  workbenchChat: 'workbench.action.chat.open',
  paste: 'editor.action.clipboardPasteAction'
};

const AI_CHAT_EXTENSION_HINT =
  /(copilot-chat|coding-copilot|codingcopilot|codebuddy|cline|continue|genie|windsurf|codeium|cursor|trae|kiro|qoder|anthropic|claude|chatgpt)/i;

const FOCUS_ADAPTERS: FocusAdapter[] = [
  { id: 'cline', command: 'cline.focusChatInput', matches: (id) => id.includes('claude-dev') || id.includes('cline') },
  { id: 'continue', command: 'continue.focusContinueInput', matches: (id) => id.startsWith('continue.') },
  { id: 'roo-code', command: 'roo-cline.focusInput', matches: (id) => id.includes('roo-cline') || id.includes('roo-code') }
];

const KNOWN_FORK_TOKENS = ['codebuddy', 'codingcopilot', 'trae', 'cursor', 'windsurf', 'codeium', 'zcode', 'kiro', 'qoder'];
const CHAT_VIEW_COMMANDS = [
  'workbench.view.chat',
  'workbench.panel.chat.view.copilot',
  'workbench.panel.chat.view.github.copilot-chat'
];

const isZh = () => getLocale() === 'zh-CN';

function vsCodeAtLeast(major: number, minor: number): boolean {
  const [currentMajor, currentMinor] = vscode.version.split('.').map(Number);
  return currentMajor > major || (currentMajor === major && currentMinor >= minor);
}

function hostName(): string {
  const env = vscode.env as typeof vscode.env & { appName?: string; appHost?: string };
  return `${env.appName || ''} ${env.appHost || ''}`.toLowerCase();
}

function aiChatExtensions(): string[] {
  return vscode.extensions.all.filter((extension) => AI_CHAT_EXTENSION_HINT.test(extension.id)).map((extension) => extension.id.toLowerCase());
}

function isOfficialVsCode(host: string): boolean {
  return !KNOWN_FORK_TOKENS.some((token) => host.includes(token)) && (host.includes('visual studio code') || /\bvscode\b/.test(host));
}

/** 按命令能力推断可用的对话注入方式 */
export function detectChatCapability(commands: string[], host: string, active: string[]): ChatCapability {
  const has = (command: string) => commands.includes(command);
  if (has(CHAT_COMMANDS.codebuddy)) return { available: true, adapter: 'codebuddy', host };
  if (has(CHAT_COMMANDS.trae)) return { available: true, adapter: 'trae', host };

  if (!isOfficialVsCode(host) && has(CHAT_COMMANDS.workbenchChat)) {
    return { available: true, adapter: 'workbench-chat', host };
  }
  if (isOfficialVsCode(host)) {
    for (const plugin of FOCUS_ADAPTERS) {
      if (active.some(plugin.matches) && has(plugin.command) && has(CHAT_COMMANDS.paste)) {
        return { available: true, adapter: 'clipboard-focus', focusCommand: plugin.command, host };
      }
    }
    if (has(CHAT_COMMANDS.workbenchChat)) return { available: true, adapter: 'workbench-chat', host };
  }
  for (const plugin of FOCUS_ADAPTERS) {
    if (has(plugin.command) && has(CHAT_COMMANDS.paste)) {
      return { available: true, adapter: 'clipboard-focus', focusCommand: plugin.command, host };
    }
  }
  if (active.length || KNOWN_FORK_TOKENS.some((token) => host.includes(token))) {
    return { available: true, adapter: 'clipboard', host };
  }
  return { available: false, host };
}

/** 用引用文件把上下文作为 chip 加入输入框（官方 VS Code 1.105+） */
function referenceFile(text: string): vscode.Uri {
  const dir = path.join(os.tmpdir(), 'jproxy-chat');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `capture-${Date.now()}.md`);
  fs.writeFileSync(file, text, 'utf8');
  return vscode.Uri.file(file);
}

/** 打开聊天视图并把文本预填到输入框，不自动发送 */
async function openWorkbenchChat(text: string, extra: Record<string, unknown> = {}): Promise<void> {
  const commands = await vscode.commands.getCommands(true);
  for (const id of CHAT_VIEW_COMMANDS) {
    if (!commands.includes(id)) continue;
    try {
      await vscode.commands.executeCommand(id);
      break;
    } catch {
      /* 继续尝试下一个 */
    }
  }
  try {
    await vscode.commands.executeCommand(CHAT_COMMANDS.workbenchChat, {
      query: text,
      isPartialQuery: true,
      ...extra
    });
    return;
  } catch {
    /* 部分 fork 不支持 isPartialQuery，继续兜底 */
  }
  await vscode.commands.executeCommand('workbench.action.quickChat', { query: text });
}

/** 将抓包上下文送入当前编辑器的 AI 对话框；探测失败时退化为剪贴板 */
export async function sendToAiChat(text: string): Promise<void> {
  const host = hostName();
  const detected = await detectChatCapability(await vscode.commands.getCommands(true), host, aiChatExtensions());
  const capability: ChatCapability = detected.available && detected.adapter ? detected : { available: true, adapter: 'clipboard', host };
  const lines = text.split('\n');

  switch (capability.adapter) {
    case 'codebuddy':
      await vscode.commands.executeCommand(CHAT_COMMANDS.codebuddy, {
        contextsInfo: [
          {
            type: 'context',
            mentionType: 'file',
            label: 'jProxy',
            value: text,
            displayText: isZh() ? 'jProxy 抓包' : 'jProxy captures',
            title: text,
            selection: text,
            lineCount: lines.length
          }
        ],
        options: { autoSend: false }
      });
      return;
    case 'trae':
      await vscode.commands.executeCommand(CHAT_COMMANDS.trae, {
        addToChat: true,
        keepOpen: true,
        terminalPayload: {
          terminalId: `jproxy:${Date.now()}`,
          command: '',
          output: text,
          selection: text,
          selectionLines: lines,
          range: {
            start: { x: 0, y: 0 },
            end: { x: lines[lines.length - 1]?.length || 0, y: lines.length - 1 }
          }
        }
      });
      return;
    case 'workbench-chat':
      if (isOfficialVsCode(host) && vsCodeAtLeast(1, 105)) {
        await openWorkbenchChat(' ', { attachFiles: [referenceFile(text)] });
      } else {
        await openWorkbenchChat(text);
      }
      return;
    case 'clipboard-focus':
      await vscode.env.clipboard.writeText(text);
      if (capability.focusCommand) await vscode.commands.executeCommand(capability.focusCommand);
      await vscode.commands.executeCommand(CHAT_COMMANDS.paste);
      return;
    case 'clipboard':
      try {
        await openWorkbenchChat(text);
      } catch {
        await vscode.env.clipboard.writeText(text);
        void vscode.window.showInformationMessage(
          isZh() ? '抓包内容已复制，请粘贴到 AI 对话框' : 'Capture details copied. Paste them into your AI chat.'
        );
      }
      return;
  }
}
