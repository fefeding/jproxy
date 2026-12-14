import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import dts from 'rollup-plugin-dts';
import fs from 'node:fs';
import path from 'node:path';

const pkg = JSON.parse(fs.readFileSync(path.resolve('./package.json'), 'utf-8'));

const banner = `/**
 * ${pkg.name} v${pkg.version}
 * ${pkg.description}
 * MIT License
 */`;

// 控制台 bundle 不应打进 Node 端产物；类型声明也不包含 ui 入口
const nodeBuiltins = ['node:tls', 'node:net', 'node:http', 'node:https', 'node:crypto', 'node:fs', 'node:path', 'node:os', 'node:stream', 'node:http2', 'node:util'];

export default [
  {
    input: 'src/index.ts',
    output: [
      {
        file: './dist/jproxy.esm.js',
        format: 'es',
        banner,
        sourcemap: true,
        exports: 'named'
      },
      {
        file: './dist/jproxy.cjs',
        format: 'cjs',
        banner,
        sourcemap: true,
        exports: 'named'
      }
    ],
    plugins: [
      nodeResolve({ extensions: ['.ts', '.js', '.json'] }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.json',
        compilerOptions: { checkJs: false, noEmitOnError: false }
      })
    ],
    external: [...Object.keys(pkg.dependencies)],
    treeshake: true
  },
  {
    input: 'src/ui/entry.ts',
    output: [
      {
        file: './dist/console.js',
        format: 'iife',
        sourcemap: false
      }
    ],
    plugins: [
      nodeResolve({ extensions: ['.ts', '.js', '.json'] }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.json',
        compilerOptions: { checkJs: false, noEmitOnError: false, lib: ['ES2020', 'DOM'], sourceMap: false },
        sourceMap: false
      })
    ],
    treeshake: true
  },
  {
    input: 'src/index.ts',
    output: [{ file: './dist/index.d.ts', format: 'es' }],
    plugins: [dts()],
    external: [...Object.keys(pkg.dependencies), ...nodeBuiltins]
  }
];
