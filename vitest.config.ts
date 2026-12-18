import { defineConfig } from 'vitest/config'
import path from 'node:path'

// 纯逻辑单元测试配置（store/工具函数层，不测组件渲染，无需 jsdom）
// 测试文件放 tests/ 目录，不进 src，这样 vite 打包不会把它们收进产物；但类型检查要覆盖它们，tsconfig 的 include 里有 tests，vue-tsc 跑的是同一份配置
// vitest 本身不做类型检查，所以"测试全绿"证明不了签名对得上，这两件事别混；也不要去开 test.typecheck，那个开关是给 *.test-d.ts 里的类型断言用的，会另起一趟 tsc 重复做功
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
})
