# 自定义 API 模板与 Python 节点扩展

## 范围与使用

节点面板或画布添加菜单中的「自定义节点 · API / 代码」打开模板库。

1. 新建 API 或代码模板，填写稳定 ID、`x.y.z` 版本、名称、说明。
2. 可视化声明输入、配置表单、输出的名称、类型、必填性与默认值。字符串字段支持枚举。输出用 JSON Pointer 指定响应位置，空路径代表整个结果。
3. API 模板配置方法、URL、请求头 JSON、请求体 JSON。代码模板编写 Python `main(payload)`，返回 JSON。
4. 保存后从「自定义」分类添加节点。检查器中配置固定输入、工作流变量绑定和表单参数。输出直接作为已声明的工作流变量供下游选择。
5. 在检查器「调试预览」提供模拟变量和响应，检查输入、请求替换、输出映射。本地预览**不发送请求、不执行 Python**；请求头值隐藏。修改模拟变量、响应或预览所用的节点配置（包括撤销、重做）后，旧结果或错误会清除，模拟样本保留；点击「生成调试预览」重新检查。实际调用使用正常工作流执行和日志入口。

模板库保存于**当前浏览器当前站点**的 localStorage，最多 128 个版本；清除站点数据会移除库。JSON 模板包可下载、复制或从文件导入，最多 1 MiB。库读取失败时保留原数据、阻止普通保存，并提供读取原数据及显式导入恢复入口；恢复前应备份原数据。库不是账户同步存储，不新增身份、租户或文件访问组件。

文件读取完成后，未被其他操作取代的导入会按现有流程自动校验并写入本机模板库。等待期间如果编辑模板包 JSON（包括改动后恢复原文），迟到文件不会覆盖或自动保存，界面保留当前内容并提示重新选择文件。显式校验导入、生成/下载导出包或读取原数据会接管此前的文件读取；关闭、切换模板或选择较新文件同样使旧读取失效。需要继续载入时可直接重选同一文件。

同源新版窗口使用 Web Locks 独占写入锁，在锁内比较加载时的完整库快照、重新校验同版本内容并递增 `libraryRevision` 后保存，不使用普通 localStorage 读后写模拟互斥。其他窗口写入会通过 storage 事件同步列表，编辑草稿保留。若保存或删除的快照已过期，本次写入被拒绝、列表同步，并提示核对后重试；重试添加会合入最新列表，版本冲突仍必须提升版本。等待锁时可以取消/关闭，排队中的旧操作不会在重新打开后落库。

写入需要支持 Web Locks 的 HTTPS 或 localhost 页面；锁不可用时明确拒绝保存，读取和导出仍可用。该协议适用于使用新版写入接口的窗口，旧版页面或外部直接修改 localStorage 不参与 Web Lock，不能算作已经验收的并发保证。旧模板包仍可读取；`libraryRevision` 仅是本机库元数据，不改变导入导出格式版本。

同 ID、同版本内容不可修改；提升版本保存新版本。重复导入相同内容幂等。已添加节点持有完整快照，更新、移除本机模板不会修改已有工作流。新模板不会覆盖内置节点或其他模板。

从已保存版本切换到版本列表的「新模板」，会同「新建 API 模板」一样，从默认 API 草稿开始，清除上一版的未保存编辑及其操作提示。新建代码草稿请使用「新建代码模板」。切换本身不会保存或移除任何模板，只有显式保存才会尝试写入模板库。

## Copilot 生成模板草稿

在工作流 Copilot 的画布编辑模式中，可以要求「为这个 API 生成自定义模板」或「生成 Python 文本处理节点，并添加到画布」。API 地址需由用户提供；代码使用上述 `main(payload)` 契约。

1. Copilot 返回草稿后，面板展示模板名称、ID、版本、完整字段定义和请求配置或 Python 源码，以及同批待应用的画布修改。此时不保存、不修改画布。
2. 检查后点击「确认保存模板」或「确认保存并应用到画布」。有画布修改时先调用现有结构校验，再通过已有 Web Lock 与修订检查保存本机模板库，最后一次应用候选图。保存和添加均不执行请求或代码。
3. 新节点使用明确的 `customNodeId` 和 `customNodeVersion` 选择模板，完整定义快照随节点保留。多个同 kind 模板不会按目录顺序误选；没有模板引用的普通节点仍选择内置模板。
4. 草稿确认前或等待校验、保存锁时可以取消。切换会话、关闭面板也会中止未完成操作。已完成的本机保存不会因后来取消画布应用而被删除，面板会说明模板仍保留。
5. 保存失败时保留草稿，重试仍走原有模板库校验。同版本不同内容拒绝保存；需重新生成更高版本。模板保存成功而画布应用失败时，重试只重试画布步骤，不重复保存。画布或版本在确认过程中发生变化时停止应用，已有图保持不变；需要基于当前画布重新生成。

重复点击确认不会重复保存或添加；成功后的卡片不可再应用。画布更改可用已有撤销/重做，撤销画布不删除本机模板。预览卡片只保存在当前面板会话内，不把未确认草稿自动保存到历史或本机库；重新打开面板后需重新生成。已保存的模板仍从现有自定义节点库管理。

Python 运行时不可用时，已经确认并准确匹配本机库版本的 CODE 节点可作为 `idle` 草稿加入画布，并显示运行能力提示。此流程不启用 Python，不跳过运行时预检，也不宣称代码已经运行。现有自定义节点的独立快照继续可编辑，不依赖模板仍在本机库中。

协议是可选扩展：客户端通过 `context.capabilities.customNodeDrafts: true` 声明支持。新增 `create_custom_node {draftId, definition}` 只携带待确认草稿；需要添加时，同批使用 `add_node {nodeId, kind, customNodeId, customNodeVersion}`。只生成模板可以不附画布操作。未声明支持的旧客户端继续使用五种已有操作，服务端不会接受新草稿或精确引用字段。普通操作的 `config.customDefinition` 不作为生成草稿入口。新增 `customNodeCatalog` 只提供本机模板 ID、版本与目录元数据；原有画布上下文继续沿用既有脱敏行为。

新前端连接旧后端时，五种普通画布操作仍兼容；旧后端没有草稿协议，不能提供此闭环，需前后端同时升级。不会通过内联定义或执行代码代替缺失能力；旧后端无法生成合规草稿时，只会保留其说明或显示协议错误。新前端的能力标记是客户端声明，不代表已探测确认旧服务端支持。

如果切到「对话」后确认较早的自定义节点草稿，等待校验或保存时仍可输入后续问题。回车与发送按钮一样暂不提交，输入会保留；确认结束后再手动发送，不会自动重发。

本次 Copilot 验证使用模型响应、结构校验响应与 Web Locks 的受控替身，以及真实前端 store/localStorage 的 DOM 集成测试。它们验证确认顺序、版本选择、取消和失败重试，不等同于真实模型生成、真实 API/Python 执行或多窗口浏览器验收。

## 契约

模板包：`{"format":"aetherflow-custom-nodes","formatVersion":1,"nodes":[...]}`。

单个定义包含 `formatVersion:1`、`id`、`version`、`name`、`description`、`kind`（`API` / `CODE`）、`inputs`、`fields`、`outputs`。单个定义上限 64 KiB；每组最多 32 个字段。字段类型是 `STRING`、`NUMBER`、`BOOLEAN`、`OBJECT`、`ARRAY`，支持 `required`、`defaultValue` 和字符串 `options`。输出另有 `path`。

模板编辑器添加字段时，从当前组字段数加一开始选取未使用的 `fieldN`，删除旧字段后重新添加也不会生成重名。新输出的默认路径是 `/fieldN`；已有字段的名称和路径不变。手动填写的重复名称仍由现有保存校验拒绝。

输入、表单和输出字段从 STRING 改为非字符串类型时，编辑器移除不适用的 `options`（包括空数组），保留字段名称、必填性、路径和默认值。默认值与新类型不兼容时显示提示，用户可修改或显式清空；不会自动转换或丢弃默认值。切回 STRING 不恢复旧枚举选项。导入的非字符串字段若仍含 `options`，两端校验继续明确拒绝。

输出路径遵循 JSON Pointer：数组仅接受规范的非负整数下标，例如 `/0`、`/1`；前导零、负数、`-`、非数字、越界值及 `/length` 不读取数组元素。对象仍按成员名读取，因此对象的 `length`、`01`、`-` 和空键合法。`~1` 表示 `/`，`~0` 表示 `~`，转义只解码一次；空路径读取整个响应。缺失或 null 的必填输出报错，可选输出省略。前端预览和 Java 映射共用 `custom-node-pointer-cases.json` 的 40 个对照用例，覆盖数组、对象、根值与转义边界。

可选枚举选择「请选择」保存为显式 `null`，覆盖默认值并在执行参数中省略该字段；必填枚举清空仍被拒绝。预览会先解析和校验请求头占位符及其值，再遮蔽显示，缺失值不能被遮蔽逻辑绕过。

检查器的 NUMBER 输入和配置字段按数值控件解析，支持常用小数（如 `.5`）和前导零（如 `007`），保存时分别是数字 `0.5` 和 `7`。清空仍保存显式 `null`；必填字段继续由原有校验拒绝空值。

检查器的 OBJECT / ARRAY 字段在当前编辑中保留输入的换行、缩进与光标位置，画布仍保存解析后的 JSON 值。字段值被撤销、重做或外部更新时显示新值；切换节点不会带入之前的文本格式。清空仍保存显式 `null` 并保持输入框空白，原有必填与类型校验不变。

API 例子见 [custom-nodes-example.json](custom-nodes-example.json)。模板和默认值随导出及工作流保存，**不要放入密钥**。本次不新增凭据存储，也不自动读取环境变量或现有连接密钥。

API 的 `request` 含 `method`、`url`、`headers`，以及可选 `body`。只支持同步 JSON 请求；不轮询、不自动重放。占位符仅允许 `{{inputs.name}}` 和 `{{config.name}}`，没有表达式求值。整个 JSON 值为占位符时保留数字、数组和对象类型；嵌入文本时必须是标量。URL 替换值编码，保留模板原有 URL 字符。GET/HEAD 不能有请求体；传输控制请求头不能覆盖。最终 URL 仍由原有 `UrlRequestPolicy` 校验，沿用 `HttpJsonRequestService` 的网络范围、截止时间、请求与响应大小限制及禁止重定向行为，不增加网络权限。

Python 入口：

```python
def main(payload):
    text = payload["inputs"]["text"]
    prefix = payload["config"].get("prefix", "")
    return {"result": prefix + text.upper()}
```

扩展只接收声明输入与表单值，不转发整个工作流上下文。现有独立运行时的 Python 语法限制仍适用，不支持导入第三方依赖、任意语言插件或业务服务进程内执行。stdout、耗时和截断状态进入正常节点输出日志。所有输出先校验，再一次性发布；类型错误或必填输出缺失时不发布部分变量。

持久化保持 `HTTP_REQUEST` / `CODE` 节点类型，新增 `config.customDefinition`、`customInputs`、`customValues`、`inputBindings`；路由继续使用既有 `nextNodes`。不改变旧工作流格式和旧内置节点默认行为。服务端保存校验识别快照，并在执行前再次校验；未知格式版本或类型不匹配明确拒绝。字段绑定的值在执行时校验。

## 代码执行与部署边界

代码节点仍要求既有 `codeExecutionEnabled` 与 `codeRuntimeIsolationConfirmed` 门禁，默认关闭。模板不能启用这些开关、指定运行时地址或申请权限。本次未修改部署文件、运行时实现、宿主设置、凭据或网络，也未启动/重启 Docker。

复用仓库已有 `code-runtime-service` 与 HTTP 运行时适配器：业务 JVM 不解释 Python；独立服务再创建可超时终止的子进程。现有 Compose 声明只读根、无新增宿主挂载、临时 `/tmp`、移除 capabilities、禁止提权、512 MiB 容器内存、1 CPU、64 PID，以及内部运行时网络。子进程既有 CPU/地址空间/输出限制和进程组清理逻辑保持不变。**这些是现有部署声明，不是本次执行验证的隔离保证**；本地 Windows 环境未验收这些资源与网络边界。

实际启用前需要维护者另外决定并授权：采用哪个已审查的隔离执行环境；确认实际网络仅允许必要的工作流调用且阻止用户程序访问业务服务和外网；确认没有宿主目录、业务密钥或 Docker socket 进入代码执行环境；配置独立运行时专用凭据及生命周期；批准启动和真实沙箱资源/清理验收。不能仅设置「已确认隔离」来替代这些验收。若实际环境不能满足边界，保持代码功能关闭。这里没有自动安装运行时或调整权限的脚本。

运行协调器保存本轮所有派发 Future，消费完成项后移除；取消、并行失败或其他退出路径先关闭本轮派发，再 `cancel(true)` 回收尚未完成的任务。工作线程在开始、返回和重试前检查取消与本轮关闭标记，协调器在消费结果及继续派发时检查取消，避免迟到成功或失败触发下游/重试。自定义 API 在请求前、返回后均检查中断；已有 HTTP 服务会取消等待中的 future。代码节点在调用前后检查中断；远端 worker 可能继续至原有超时上限后才被回收，**未新增远端即时取消协议**。取消或失败后不自动重放 API 写入；手动重跑可能重复远端副作用，调用方应使用业务幂等键。表单预览失败保留编辑值，关闭模板编辑器不保存；重新打开清空未保存草稿。

## 验收与验证限制

| 条目 | 本次证据 |
| --- | --- |
| 两类模板创建、保存与恢复 | Vue DOM 交互测试 |
| 版本、导入导出、原子失败、损坏库恢复 | TypeScript 契约与存储测试 |
| 多窗口旧快照、同时提交、版本不可变、冲突重试与删除、锁等待取消 | 受控 Web Lock 交错测试与 Vue DOM 测试；未做真实多窗口验收 |
| 工作流往返、输出变量类型、旧节点兼容 | 前端 mapper / preflight / 变量测试，Java 受控执行器测试 |
| API 占位符与类型、响应映射、失败后重跑 | Java/TypeScript 受控数据测试 |
| 代码独立适配、仅声明参数、超时/输出上限、关闭门禁 | Java 运行时替身测试；未执行用户 Python |
| 在途 API/代码取消、完成瞬间取消、重试等待取消、并行失败清理 | 真实引擎派发/线程与受控 HTTP/代码替身整合测试 |
| 可选枚举 null 保存往返、执行参数省略、编辑取消与 Tab 环绕 | Java 保存校验/执行器替身、TypeScript mapper 与 Vue DOM 测试 |
| 真 HTTP、真实 Python 沙箱、资源/网络拒绝与进程清理 | 未执行；需要另外授权的真实部署验收 |
| 浏览器视觉、桌面和窄屏布局 | 独立标签连接本地隔离预览超时；本次仅 DOM 验证 |

定点测试命令（不运行全量测试）：

```powershell
cd frontend
node node_modules/vitest/vitest.mjs run src/components/workflow/CustomFieldSchemaEditor.test.ts src/utils/customNodePointers.test.ts src/utils/customNodes.test.ts src/customNodeReviewRegression.test.ts src/components/workflow/CustomNodeLibrary.test.ts
node node_modules/vue-tsc/bin/vue-tsc.js -b
node node_modules/vite/bin/vite.js build
```

如测试临时目录受沙箱限制，将当前测试进程的 `TEMP` / `TMP` 指向授权的临时目录。不要修改系统环境设置。

```powershell
mvn -o -Pcustom-node-contract-tests -pl backend/workflow-service -am '-Dtest=CustomNodeDefinitionTest,CustomNodeExecutorTest,WorkflowNodeConfigValidatorTest,WorkflowRuntimeCancellationTest,WorkflowRuntimeEngineTest' '-Dsurefire.failIfNoSpecifiedTests=false' '-DforkCount=0' test
```

该 opt-in Maven profile 仅限制 workflow-service 的测试编译范围；默认构建不变。当前基线另有三个无关测试编译错误（`StructuredDataMapperTest`、`NestedWorkflowRecoveryTest`、`WorkflowVersionServiceTest`），本次未修改。此环境中的默认 Mockito 动态 attach 与 Java 回环连接受限，执行器测试使用显式注入的受控替身，无需 Mockito attach 或创建真实 HTTP 客户端。通过这些测试不能宣称真实沙箱通过。
