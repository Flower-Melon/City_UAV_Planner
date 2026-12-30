'use strict';

const { PATHS, configError, loadEnv } = require('../server/config.cjs');

const DEFAULT_MODEL = 'qwen3.8-flash';
const clientError = configError;

function configure(root = PATHS.root, env = process.env) {
  const projectRoot = root || PATHS.root;
  const { get } = loadEnv(projectRoot, env);
  const apiKey = get('OPENAI_API_KEY');
  if (!apiKey) {
    throw clientError(env.PLANNER_ROOT ? '请在桌面模型设置中填写 API Key。' : '未配置 OPENAI_API_KEY，请在 .env 中填写。', 503);
  }
  const apiBase = get('OPENAI_BASE_URL');
  if (!apiBase) throw clientError(env.PLANNER_ROOT ? '请在桌面模型设置中填写接口地址。' : '请在 .env 中配置 OPENAI_BASE_URL', 503);
  const url = new URL(apiBase);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
    throw clientError('请使用 HTTPS 或本机模型服务',503);
  }
  return {
    model: get('OPENAI_MODEL') || DEFAULT_MODEL,
    apiBase,
    apiKey,
    enableThinking: ['1', 'true', 'yes'].includes(get('OPENAI_ENABLE_THINKING').toLowerCase()),
  };
}

module.exports = { configure };
