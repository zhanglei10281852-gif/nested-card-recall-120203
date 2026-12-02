// server.mjs —— 常规启动入口：node server.mjs（等价于 node workbench.mjs）
import { main } from './workbench.mjs';

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
