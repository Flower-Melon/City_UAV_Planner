'use strict';

const city = require('./City/server/index.cjs');
const forest = require('./Forest/server/index.cjs');

// 两个页面的场景标签使用固定端口。统一启动时禁止自动换端口。
async function main() {
  const cityUrl = await city.start();
  const forestUrl = await forest.start();
  console.log(`城市巡查  ${cityUrl}\n森林救火  ${forestUrl}\n按 Ctrl+C 同时停止两个服务。`);
  if (!process.argv.includes('--no-open')) forest.openBrowser(cityUrl);
}

process.once('exit', forest.shutdown);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));
main().catch(error => {
  console.error(error.code === 'EADDRINUSE'
    ? `端口 ${error.port} 已被占用，请先停止占用该端口的服务再重新启动。`
    : error.message);
  process.exit(1);
});
