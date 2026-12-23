# agh-plugin-marketplace

把「插件市场」的检索面搬进 AGH：在随包索引快照里离线检索插件仓库与技能仓库，查看仓库详情，并给出安装命令建议。

## 工具

| 工具 | 作用 |
| --- | --- |
| `marketplace_search` | 关键词检索插件仓库，按 Star / 7 日增速 / 更新时间 / 名称排序，可按已验证、归档筛选并分页；传入已安装清单时标注已安装与可更新 |
| `marketplace_repo` | 单仓库详情：Star、索引内最新版本、分类、主题、许可证、包名、风险档与风险标记明细、安装命令建议 |
| `marketplace_skills` | 检索技能索引（已剔除 `has_skill: false` 的非技能条目），标注技能形态（根级 / 子目录）与安装脚本 |
| `marketplace_snapshot` | 报告快照生成时间、条数与来源 |

四个工具全部只读：不解压到磁盘、不写缓存、不发网络请求、不执行子进程。

## 数据

`data/registry.json.gz` 与 `data/skills.json.gz` 是上游市场的静态索引压缩快照，随包分发。快照是发布时的切片；新增仓库需要更新插件包才会出现。

## 与上游的差异

上游是一个 Web 端市场面板，除检索外还包含：设置页卡片渲染、宿主 HTTP 路由、多级降级拉取索引、进程内安装/更新/反馈流程。这些依赖宿主自己的运行时面（HTTP 服务、客户端渲染、profile 安装器），社区插件不复制、不伪造：

- 索引刷新与安装执行交给 AGH 宿主的包管理流程（`agh package add`）；
- 本插件只回答「市场里有什么、这个仓库是什么、建议怎么装」。

## 安装

```sh
agh package add <本包路径或 npm 包名>
```

安装后 `agh tools --json` 应出现上述四个工具，`agh skills list` 应出现 `marketplace-discovery`。
