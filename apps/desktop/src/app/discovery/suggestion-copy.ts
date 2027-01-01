import { redesignCopy } from '@/i18n/redesign-copy'
import type { BundledLocale } from '@/i18n/types'

interface SuggestionCopy {
  draft: string
  hide: string
  label: string
  memory: string
  question: string
}

const COPY: Record<BundledLocale, SuggestionCopy> = {
  en: {
    draft: 'Draft a question',
    hide: 'Hide memory',
    label: 'Related memory',
    memory: 'Show related memory',
    question: 'Does this fit what I’m trying to do? Check the source, flag anything uncertain and suggest one next step. Don’t take action.'
  },
  de: {
    draft: 'Frage entwerfen',
    hide: 'Erinnerung ausblenden',
    label: 'Passende Erinnerung',
    memory: 'Passende Erinnerung zeigen',
    question: 'Passt das zu meinem Vorhaben? Prüfe die Quelle, nenne offene Fragen und schlage einen nächsten Schritt vor. Unternimm sonst nichts.'
  },
  es: {
    draft: 'Preparar una pregunta',
    hide: 'Ocultar recuerdo',
    label: 'Recuerdo relacionado',
    memory: 'Mostrar recuerdo relacionado',
    question: '¿Me sirve para lo que quiero conseguir? Comprueba la fuente, indica qué dudas quedan y sugiere un siguiente paso. No actúes.'
  },
  fr: {
    draft: 'Préparer une question',
    hide: 'Masquer le souvenir',
    label: 'Souvenir associé',
    memory: 'Voir le souvenir associé',
    question: 'Est-ce utile pour mon projet ? Vérifie la source, signale les incertitudes et propose une prochaine étape. Ne fais rien d’autre.'
  },
  ru: {
    draft: 'Подготовить вопрос',
    hide: 'Скрыть запись',
    label: 'Связанная запись',
    memory: 'Показать связанную запись',
    question: 'Подходит ли это для моей цели? Проверь источник, укажи, что пока неясно, и предложи следующий шаг. Не выполняй его.'
  },
  ja: {
    draft: '質問を下書き',
    hide: 'メモリを隠す',
    label: '関連するメモリ',
    memory: '関連するメモリを表示',
    question: 'これは私の目的に合っていますか？ 情報源を確認し、不明点を挙げ、次の一歩を提案してください。実行はしないでください。'
  },
  zh: {
    draft: '起草问题',
    hide: '隐藏记忆',
    label: '相关记忆',
    memory: '查看相关记忆',
    question: '这符合我的目标吗？请核实来源，指出不确定之处并建议一个后续步骤。不要采取行动。'
  },
  'zh-hant': {
    draft: '草擬問題',
    hide: '隱藏記憶',
    label: '相關記憶',
    memory: '查看相關記憶',
    question: '這符合我的目標嗎？請確認來源，指出不確定之處並建議下一步。不要採取行動。'
  },
  ar: {
    draft: 'صياغة سؤال',
    hide: 'إخفاء الذكرى',
    label: 'الذكرى ذات الصلة',
    memory: 'عرض الذكرى ذات الصلة',
    question: 'هل يناسب هذا ما أسعى إليه؟ تحقّق من المصدر ووضّح ما لم يتأكد واقترح خطوة تالية واحدة. لا تنفّذ أي إجراء.'
  }
}

export const suggestionCopy = redesignCopy('suggestion', COPY)
