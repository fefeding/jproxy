import type { CaptureJson } from '@jproxy/core';

/** 扩展宿主 → Webview */
export type HostMessage =
  | {
      type: 'state';
      running: boolean;
      port: number;
      rulesFile: string;
      rules: string;
    }
  | { type: 'captures'; items: CaptureJson[] }
  | { type: 'notice'; message: string };

/** Webview → 扩展宿主 */
export type WebviewMessage =
  | { type: 'saveRules'; raw: string }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'clearCaptures' }
  | { type: 'refresh' };

declare global {
  function acquireVsCodeApi(): {
    postMessage(message: WebviewMessage): void;
    onDidReceiveMessage(callback: (message: HostMessage) => void): void;
  };
}

export {};
