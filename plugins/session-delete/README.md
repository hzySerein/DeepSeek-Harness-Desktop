# DSH Session Delete

为 DeepSeek Harness Web 左侧工作区的会话菜单增加“删除会话”。

删除前会显示不可撤销确认。确认后插件会停止当前会话活动、清理工作区引用与会话投影缓存，并删除 `$DSH_HOME/sessions` 下该会话独占的日志目录。工作区源码文件不会被删除。

清理范围：

- 会话独占的 `session.jsonl` / `session.jsonl.zstd` 目录
- `session_projcache` 中该会话的投影缓存
- 所有工作区中的该会话引用
- 运行中会话的待办输入与侧栏可见项；宿主释放内存句柄后再次核对落盘文件

不会删除 `$DSH_HOME/attachments` 下的内容寻址图片对象。DSH 的恢复会话和分叉会话可能共享这些不可变对象，`rc.6` 尚未提供引用感知垃圾回收，强删会破坏其他会话。

本插件针对 `@deepseek-ai/dsh 0.1.0-rc.6` 构建。安装到 `web` profile 后需要重启 `dsh web`。
