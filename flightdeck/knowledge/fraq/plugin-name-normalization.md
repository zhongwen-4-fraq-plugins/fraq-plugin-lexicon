# ⚠ Fraq 插件名规范化陷阱
SUMMARY: Fraq CLI 把无 scope 的插件名解析为 `fraq-plugin-<name>`；官方插件必须写成 `fraqjs/<name>`，否则 `versions.yml` 和 `cache/package-json` 会去 npm 拉不存在的 `fraq-plugin-<name>@<version>` 并报 Not Found。
READ WHEN: when `fraq start` reports `Failed to fetch package.json for fraq-plugin-<name>@<version>: Not Found` after adding a plugin to fraq.yml

---

- `fraq.yml` 的 `plugins` 键与 `versions.yml` 的键是 Fraq 插件名，不是 npm 包名。CLI 用 `normalizePluginName` 转换：
  - `lexicon` → `fraq-plugin-lexicon`（社区插件，无 scope 时自动加 `fraq-plugin-` 前缀）
  - `fraqjs/random` → `@fraqjs/plugin-random`（官方插件，`fraqjs/` scope 映射为 `@fraqjs/plugin-`）
  - `<scope>/<name>` → `@<scope>/fraq-plugin-<name>`（其他 scope）
- 把官方插件写成裸名 `random` 会被解析成 `fraq-plugin-random@1.1.0`，npm 上不存在，启动时在 `getPluginDependencyDiagnostic` 阶段以 `Not Found` 失败。
- 同样，`@fraqjs/plugin-random` 这类官方包的 peer 是 `@fraqjs/kernel`，不是 `@fraqjs/fraq`；社区插件 `fraq-plugin-lexicon` 的 peer 才是 `@fraqjs/fraq` + `@fraqjs/plugin-random`。在 `fraq.yml` 同时声明 `fraqjs/random` 和 `lexicon` 后，CLI 生成的 `app/index.js` 会先 install random 再 install lexicon，`inject: { random: RandomService }` 能正常解析。