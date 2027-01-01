import { redesignCopy } from '@/i18n/redesign-copy'
import type { BundledLocale } from '@/i18n/types'

interface DiscoveryFeedsCopy {
  add: string
  check: string
  duplicate: string
  model: string
  unavailable: string
}

const COPY: Record<BundledLocale, DiscoveryFeedsCopy> = {
  en: {
    add: 'Add source',
    check: 'Check site',
    duplicate: 'This source is already on your list.',
    model: 'Model and reasoning',
    unavailable: 'No public feed found. Try a direct HTTPS link to an RSS or Atom feed.'
  },
  de: {
    add: 'Quelle hinzufügen',
    check: 'Seite prüfen',
    duplicate: 'Diese Quelle ist schon in deiner Liste.',
    model: 'Modell und Denkaufwand',
    unavailable: 'Kein öffentlicher Feed gefunden. Versuche einen direkten HTTPS-Link zu einem RSS- oder Atom-Feed.'
  },
  es: {
    add: 'Añadir fuente',
    check: 'Comprobar sitio',
    duplicate: 'Esta fuente ya está en tu lista.',
    model: 'Modelo y razonamiento',
    unavailable: 'No se encontró una fuente pública. Prueba con un enlace HTTPS directo a una fuente RSS o Atom.'
  },
  fr: {
    add: 'Ajouter la source',
    check: 'Vérifier le site',
    duplicate: 'Cette source est déjà dans votre liste.',
    model: 'Modèle et raisonnement',
    unavailable: 'Aucun flux public trouvé. Essayez un lien HTTPS direct vers un flux RSS ou Atom.'
  },
  ru: {
    add: 'Добавить источник',
    check: 'Проверить сайт',
    duplicate: 'Этот источник уже в списке.',
    model: 'Модель и глубина рассуждений',
    unavailable: 'Открытая лента не найдена. Попробуйте прямую HTTPS-ссылку на ленту RSS или Atom.'
  },
  ja: {
    add: '追加',
    check: 'サイトを確認',
    duplicate: 'このサイトはすでに追加されています。',
    model: 'モデルと推論の設定',
    unavailable: '公開フィードが見つかりません。RSS または Atom フィードへの直接の HTTPS リンクをお試しください。'
  },
  zh: {
    add: '添加来源',
    check: '检查网站',
    duplicate: '此来源已在列表中。',
    model: '模型和推理',
    unavailable: '未找到公开订阅源。请尝试直接指向 RSS 或 Atom 订阅源的 HTTPS 链接。'
  },
  'zh-hant': {
    add: '新增來源',
    check: '檢查網站',
    duplicate: '此來源已在清單中。',
    model: '模型與推理',
    unavailable: '找不到公開訂閱源。請嘗試直接連到 RSS 或 Atom 訂閱源的 HTTPS 連結。'
  },
  ar: {
    add: 'إضافة المصدر',
    check: 'فحص الموقع',
    duplicate: 'هذا المصدر موجود في قائمتك بالفعل.',
    model: 'النموذج ومستوى التفكير',
    unavailable: 'لم تُعثر على خلاصة عامة. جرّب رابط HTTPS مباشرًا لخلاصة RSS أو Atom.'
  }
}

export const discoveryFeedsCopy = redesignCopy('discoveryFeeds', COPY)
