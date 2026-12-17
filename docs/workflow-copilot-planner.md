# Workflow Copilot planner (initial scope)

The workflow Copilot can turn an ordinary-language request into a structured,
editable workflow plan. The first version deliberately supports only two
recipes:

- **Media summary**: run-time file input → upload → audio extraction →
  transcription → summary → export
- **Public URL summary**: run-time URL input → fetch page text → summary →
  export

It does not promise arbitrary workflow generation or arbitrary edits to an
existing graph. The planner may ask a follow-up question; answers are retained
with the conversation's structured requirements so users can clarify or
correct them over multiple turns. Requests outside the recipes are explained
as unsupported instead of being mapped to a guessed template.

在编辑器中，Copilot 默认处于「直接编辑画布」模式。若要先看媒体或公开网址摘要的结构化方案，不直接改动当前画布，先选择「对话」，再点「设计工作流」。如有澄清问题，在同一面板回复即可。

媒体方案应用后，在「开始」节点选择已上传的音频或视频，确认 Whisper 环境和摘要模型可用，再手动保存并运行。应用方案本身不会保存或启动工作流。

## Review and safety

The model returns a schema-constrained plan, not executable code or a free-form
node list. The frontend deterministically compiles the plan into one of the
fixed recipe graphs, with allowlisted node configuration. The server
independently validates the recipe, graph/dataflow, ownership/version and
available runtime capabilities. Draft validation is read-only: it does not
persist, save, start or invoke workflow nodes.

For an existing graph, the candidate is shown as a replacement preview and is
applied only after explicit confirmation. The client revalidates the server
version and local graph revision before replacing the canvas; a changed graph
requires a fresh plan. Apply remains undoable and does not save or run the
workflow. Saving and running continue to use their existing explicit controls.

Conversation ownership is enforced on the server for planner state and draft
validation. Planner context is allowlisted and bounded; workflow secrets and
node credentials are excluded. The URL recipe only uses the existing
`URL_FETCH` executor and URL-ingestion policy (HTTP(S), allowlist/private-host
settings, and response bounds); it does not add a new fetch implementation.

## Model catalog recovery

A model-list read failure is different from a successfully read list with no
selectable models. Use **Retry loading models** in the Copilot panel after a
read failure; it reloads only the catalog without resetting the conversation or
an unsent prompt. This does not send a message or change default routing when
no model is selected.

Closing and reopening Copilot in the same workflow editor keeps the explicitly
chosen model if it is still selectable, including after a successful catalog
retry. If it is no longer listed or is disabled, the picker uses its existing
fallback. This choice is not a saved setting and is not carried to a different
workflow or copied into the generated Summary node.

## Deployment note

The Docker MySQL migrations now have a unique sequence: V25 adds the workflow
instance definition snapshot, V26 adds the workflow notification outbox lease,
and V27 adds the Copilot plan JSON column. The two renumbered SQL files retain
their original contents.

For the target database confirmed for this change, neither of the colliding
V25 migrations has been applied. After deploying this revision, run the
existing `mysql-migrate` service normally; no history-table edits, checksum
repair, or database rebuild are needed for that database. This does not cover
other databases where an earlier V25 may already have been applied. If one
has, stop before running these renumbered files and review that database's
Flyway history and schema with its owner. No database was accessed or changed
as part of this implementation.

## 预览校验与失败恢复

规划已生成，但初次预览校验因可重试的请求错误（例如 HTTP 503）中断时，使用「重试校验预览」即可重新检查同一份草稿，不用再请模型生成。通过后才出现「应用到画布」；重试本身不应用、不保存或运行。若服务端明确判定结构或运行条件不满足、拒绝不可重试的请求，或原画布已变更，不会提供此重试入口。新对话、退出规划或切换画布后，迟到的校验也不会恢复旧预览。

在同一画布上补充需求时，若本轮规划请求遇到临时错误，仍可继续补充或手动应用上一份已通过校验的方案。提示会说明本次未收到新方案。恢复不会自动请求模型、应用或保存；手动应用仍会重新校验。画布变更、退出规划、取消或开始新对话均不会恢复旧预览。

若方案已收到、仍在校验时明确点「取消规划」，同一浏览器标签页重新打开 Copilot 时保留会话里的方案正文和取消提示，但不再自动校验或显示该方案的应用入口。仅关闭面板仍可恢复未取消的方案；同一会话生成新方案后照常校验。取消记录只在当前标签页保存方案 ID，不会删除或修改服务端会话、应用画布、保存或运行。

## 最终应用校验的预览归属

- “应用方案”只锁住点击时的预览。同一会话里继续补充需求（或退出规划再重新规划）后，新预览通过初次校验即可手动应用，无需等待已被替换的校验请求。新建会话、切换工作流或离开后返回原工作流，也会使旧预览的最终校验失效
- 旧请求迟到成功或失败，不得解除新预览尚在等待的应用锁，不能因此重复发起校验或覆盖新方案已应用的提示
- 同一预览重复点击只发起一次最终校验。若最终校验因可重试的请求错误中断（例如 HTTP 503），可在原预览点「重试应用到画布」，无需重新生成方案。每次仍完整校验；画布变更、不可重试的错误，或服务端明确判定结构或运行条件不满足时，不允许用原预览重试应用。成功应用保留一次撤销/重做
- 最终校验期间「应用到画布」和重试按钮仍可聚焦，但不会重复提交。可重试失败后保持同一个按钮。结果使按钮消失时，仅在焦点仍归该按钮所有的情况下，将焦点留在同一预览结果区，便于读取成功、失败或预览过期提示；不从输入框、新会话或其他控件抢回焦点
- 替换预览或离开会话不承诺撤销服务器已收到的只读校验；旧请求不能改动新预览或画布。这里只修正前端等待状态，不改变保存、启动、后端校验或会话持久化

回归使用 jsdom、真实 Vue/Pinia/组件和工作流 store，API 响应受控；覆盖同一会话替换预览、旧请求迟到成功/失败、新会话、工作流切换、A→B→A、重复点击与失败恢复，以及媒体摘要澄清、预览后最终校验返回 503 的重试。不是实际浏览器、网络时序、后端或 Provider 验收。

## 首次保存打断在途直接编辑或规划

在新建画布生成或校验直接编辑候选时首次保存，当前画布会获得真实工作流 ID 和版本。本次候选不自动重新绑定或应用；面板立即结束等待，保留已有说明，并明确提示未修改画布。原要求会在输入框为空时恢复，用户已输入的新草稿不覆盖。重新发送以已保存画布开启一段新对话，不沿用旧草稿范围的会话 ID，也不会删除旧对话历史。迟到的成功、失败或会话元数据均不能覆盖新一轮状态。普通聊天、规划预览、用户已取消的请求和跨工作流切换仍按原规则处理。

在规划追问仍在等待生成回复时首次保存，同样立即结束旧草稿的请求并提示重新发送；保留已显示的对话，把本轮要求恢复到空输入框，但不覆盖用户后来输入的新草稿。显式重发使用已保存的工作流 ID 并开启新会话。旧回执即使迟到，也不会替换提示、改变已保存画布或解除新请求的等待状态。已收到的旧规划预览仍按原有版本规则处理。
