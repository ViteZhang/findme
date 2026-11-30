import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const apiDir = path.join(root, 'api');
fs.mkdirSync(apiDir, { recursive: true });

// 创建临时入口源码并打包为纯标准 Node ESM (.js)，彻底消除 Vercel Node 运行时对 .ts 后缀的解析报错
const entries = [
  {
    out: path.join(apiDir, 'app.js'),
    stdin: `
      import { handleAppApi } from './server/api-handler.ts';
      export default async function handler(req, res) {
        return handleAppApi(req, res);
      }
    `,
  },
  {
    out: path.join(apiDir, 'stream.js'),
    stdin: `
      import { handleStreamApi } from './server/api-handler.ts';
      export default async function handler(req, res) {
        return handleStreamApi(req, res);
      }
    `,
  },
];

for (const item of entries) {
  await build({
    stdin: {
      contents: item.stdin,
      resolveDir: root,
      sourcefile: 'vercel-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile: item.out,
    packages: 'external',
    logLevel: 'silent',
  });
}

console.log('Bundled Vercel Serverless functions: api/app.js, api/stream.js');
