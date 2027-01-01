import type { AuxTaskCopyMap } from './types_aux_tasks'

export const zhHantAuxTasks: AuxTaskCopyMap = {
  proactivity: { label: '主動建議', hint: '將公開訂閱源的更新與已儲存的記憶比對' },
  vision: { label: '視覺', hint: '圖片分析' },
  compression: { label: '壓縮', hint: '上下文壓縮' },
  approval: { label: '核准', hint: '智慧自動核准' },
  mcp: { label: 'MCP', hint: 'MCP 工具路由' },
  title_generation: { label: '標題生成', hint: '工作階段標題' },
  review: { label: '評審', hint: '/review 評審子代理' },
  voice_chat: { label: '語音聊天', hint: '語音模式回覆' },
  triage_specifier: { label: '分類指定', hint: '看板任務規格補全' },
  kanban_decomposer: { label: '看板分解', hint: '任務拆解' },
  profile_describer: { label: '設定檔描述', hint: '自動生成設定檔描述' },
  curator: { label: '策展器', hint: '技能使用審查' }
}
