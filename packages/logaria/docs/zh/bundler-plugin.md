# 构建插件

`logaria/plugin` 适用于以下两个目的：

1. **以构建期常量的形式注入运行时日志器配置**，并接管默认作用域。
2. **可选地在生产构建中裁掉静态可证明被关闭的日志调用**。

插件基于 [unplugin](https://github.com/unjs/unplugin)，一个导入就能拿到主流打包工具的全部适配器。

::: warning 归属权变化
安装插件后，默认作用域会变成**受控**状态。应用代码必须通过更新插件 `config` 选项来修改可见性，而不是再去调用 `setLoggerConfig()` / `resetLoggerConfig()`——这两者在插件控制下会抛错。详见 [运行时配置 — 构建工具控制的运行时](./runtime-config.md#构建工具控制的运行时)。
:::

## Vite 示例

```ts
import { defineConfig } from 'vite';
import { loggerPlugin } from 'logaria/plugin';

export default defineConfig({
  plugins: [
    loggerPlugin.vite({
      config: {
        levels: ['warn', 'error'],
      },
      treeshake: true,
    }),
  ],
});
```

## 适配器

`loggerPlugin` 为每个打包工具暴露一个适配器：

::: code-group

```ts [Vite]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.vite({ config, treeshake });
```

```ts [Rollup]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.rollup({ config, treeshake });
```

```ts [Rolldown]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.rolldown({ config, treeshake });
```

```ts [esbuild]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.esbuild({ config, treeshake });
```

```ts [webpack]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.webpack({ config, treeshake });
```

```ts [Rspack]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.rspack({ config, treeshake });
```

```ts [Farm]
import { loggerPlugin } from 'logaria/plugin';

loggerPlugin.farm({ config, treeshake });
```

:::

每个插件实例编译自己的裁剪策略。创建另一个实例不会替换该策略，也不会修改构建进程的默认运行时作用域。注入配置归属于该实例生成的打包产物。

请将 `logaria` 运行时打入产物，让插件能注入配置。Vite SSR 默认会将它打入产物。在 Vite SSR 或 esbuild 中显式外置 `logaria` 时，构建会报告配置冲突。可以移除外置设置，也可以移除插件并通过 [`setLoggerConfig()`](./runtime-config.md#levels) 配置外置的运行时。

esbuild 适配器只裁剪 JavaScript 和 TypeScript 文件。资源加载器、数据 URL 和不需要裁剪的文件仍由 esbuild 处理。

## 选项

| 选项        | 含义                                                              |
| ----------- | ----------------------------------------------------------------- |
| `config`    | 注入到打包产物的运行时 `LoggerConfig`。省略时使用默认可见性策略。 |
| `treeshake` | 默认 `false`。设为 `true` 以启用构建期裁剪。                      |

::: tip 开发与构建的差异
裁剪只在**构建**上下文运行。在 dev 与 watch 模式下，所有调用保持原样，仅由运行时过滤决定输出。这样可以让源码映射保持干净，HMR 保持迅速。
:::

## Rollup 对等依赖

Rollup 宿主需要在使用 `loggerPlugin.rollup(...)` 之前安装 `@rollup/plugin-replace`：

```sh
pnpm add -D @rollup/plugin-replace
```

Rollup 适配器仅对 Logaria 运行时模块应用 `@rollup/plugin-replace`。Rolldown 使用原生的 `transform.define` 选项。两者都会保留应用中与 Logaria 内部常量同名的字符串和对象键。

## 裁剪覆盖范围

裁剪是**刻意保守**的。一条日志调用只有在插件能证明以下**全部**静态事实时才会被移除：

- `createLogger` 从 `logaria` 以原名（无别名）命名导入。
- `main`、`group`、message 都是字符串字面量。
- `createLogger` 选项只有一个无歧义的 `main`，不含对象展开、计算属性或方法。
- 日志器绑定从未被重新赋值。
- 这条日志是独立表达式。
- 没有额外参数需要求值；允许的例外是数值字面量耗时选项对象（含一元 `+`/`-`）。
- 插件运行于构建上下文且 `treeshake: true`。

### 支持的静态形态

```ts
import { createLogger } from 'logaria';

const logger = createLogger({
  main: '@acme/docs',
}).getLoggerByGroup('userland.metrics');

logger.info('static metric ready');
logger.warn('static metric delayed');
logger.error('static metric failed');
logger.success('static metric uploaded');
logger.debug('static metric details');
```

### 保留的调用形态（回退到运行时）

任何插件无法静态验证的调用形态都会保留，由运行时过滤作为最终依据：

- 动态的 `main`、`group` 或 message。
- 选项含对象展开、计算属性、方法或重复的 `main` 键。
- 耗时选项需要计算，或包含额外参数、展开参数的调用；保留它们的求值。
- 别名导入（`import { createLogger as cl } from 'logaria'`）。
- 重新赋值过的日志器绑定。
- 解构出来的方法（`const { info } = logger`）。
- 计算属性访问（`logger['info']`）。
- 非独立表达式，如把日志调用结果赋给变量。

可以裁剪的隐藏语句会被替换为空语句，保留无花括号 `if`/`else` 和循环的语法结构。运行时过滤会先求值调用参数，再隐藏输出；裁剪不能删除这些参数的副作用。

::: info 为什么如此保守
错过一次移除只损失几个字节；错误移除则在真实事故现场少一条本该出现的日志。Logaria 主动避免后者。详见 [为什么是 Logaria — 为什么裁剪那么保守](./why.md#为什么裁剪那么保守)。
:::

## 下一步阅读

- [运行时配置](./runtime-config.md)：所有未被移除的调用仍然要过的那道门。
- [规则与预设](./rules-and-presets.md)：按 `main`、`group`、message 匹配。
- [常见问题](./troubleshooting.md)：调用未被裁剪时的常见原因。
