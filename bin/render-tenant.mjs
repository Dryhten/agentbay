#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseEnvFile, renderTenantConfig } from '../lib/render.mjs';

function main() {
  const envPathArg = process.argv[2];
  const outputDirArg = process.argv[3];
  if (!envPathArg || !outputDirArg) {
    throw Error('用法: node bin/render-tenant.mjs <tenant.env> <output-dir>');
  }

  const rawConfig = parseEnvFile(fs.readFileSync(path.resolve(envPathArg), 'utf8'));
  const { outputRoot, config } = renderTenantConfig(rawConfig, outputDirArg);
  console.log(`已为项目 ${config.TENANT_ID}（${config.RUNTIME_PRESET} / db=${config.DB_MODE}）生成服务端与客户端配置：${outputRoot}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
