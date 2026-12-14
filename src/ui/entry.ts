/**
 * 浏览器端入口：挂载控制台到 #root。
 * @module ui/entry
 */

import { mountConsole, createFetchTransport } from './console-app';

const root = document.getElementById('root');
if (root) mountConsole(root, { transport: createFetchTransport() });
