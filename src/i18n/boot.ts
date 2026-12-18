/**
 * App-shell strings that must work before (or without) the lazily loaded game dictionaries:
 * the boot-failure dialog, the graphics-reset notice and the canvas label. Inline in the game chunk on
 * purpose — they are shown exactly when a dictionary chunk, WebGPU or the GPU may have failed.
 * Owned by the app shell (src/app); all five languages are required for every key.
 */
import type { Lang } from '../app/contracts';
import { getLang } from './index';

export type BootKey =
  | 'fatal.title'
  | 'fatal.webgpu'
  | 'fatal.generic'
  | 'fatal.back'
  | 'view.label'
  | 'gpu.title'
  | 'gpu.text'
  | 'gpu.restoring'
  | 'gpu.reload';

export const BOOT_STRINGS: Record<Lang, Record<BootKey, string>> = {
  en: {
    'fatal.title': 'STEELWAKE could not start',
    'fatal.webgpu': 'This device or browser does not support WebGPU. Please use a recent Chrome or Edge, Safari 26 or later, or Firefox 141 or later.',
    'fatal.generic': 'An unexpected error occurred while loading the 3D engine. Please reload the page and try again.',
    'fatal.back': 'Back to title',
    'view.label': 'Battle view',
    'gpu.title': 'Graphics interrupted',
    'gpu.text': 'The graphics device was reset. The battle is paused while the 3D view is restored.',
    'gpu.restoring': 'Restoring graphics…',
    'gpu.reload': 'Reload the game',
  },
  ja: {
    'fatal.title': 'STEELWAKE を起動できませんでした',
    'fatal.webgpu': 'お使いの端末またはブラウザは WebGPU に対応していません。最新の Chrome / Edge、Safari 26 以降、または Firefox 141 以降でお試しください。',
    'fatal.generic': '3D エンジンの読み込み中に予期しないエラーが発生しました。ページを再読み込みして、もう一度お試しください。',
    'fatal.back': 'タイトルに戻る',
    'view.label': '戦闘ビュー',
    'gpu.title': 'グラフィックが中断されました',
    'gpu.text': 'グラフィックデバイスがリセットされました。3D 表示を復元するまで戦闘を一時停止しています。',
    'gpu.restoring': 'グラフィックを復元しています…',
    'gpu.reload': 'ゲームを再読み込み',
  },
  zh: {
    'fatal.title': 'STEELWAKE 无法启动',
    'fatal.webgpu': '此设备或浏览器不支持 WebGPU。请使用最新版 Chrome 或 Edge、Safari 26 及以上版本，或 Firefox 141 及以上版本。',
    'fatal.generic': '加载 3D 引擎时发生意外错误。请重新加载页面后重试。',
    'fatal.back': '返回标题',
    'view.label': '战斗画面',
    'gpu.title': '图形已中断',
    'gpu.text': '图形设备已重置。正在恢复 3D 画面，战斗已暂停。',
    'gpu.restoring': '正在恢复图形…',
    'gpu.reload': '重新加载游戏',
  },
  ko: {
    'fatal.title': 'STEELWAKE를 시작할 수 없습니다',
    'fatal.webgpu': '이 기기 또는 브라우저는 WebGPU를 지원하지 않습니다. 최신 Chrome 또는 Edge, Safari 26 이상, Firefox 141 이상을 사용해 주세요.',
    'fatal.generic': '3D 엔진을 불러오는 중 예기치 않은 오류가 발생했습니다. 페이지를 새로 고친 뒤 다시 시도해 주세요.',
    'fatal.back': '타이틀로 돌아가기',
    'view.label': '전투 화면',
    'gpu.title': '그래픽이 중단되었습니다',
    'gpu.text': '그래픽 장치가 재설정되었습니다. 3D 화면을 복원하는 동안 전투가 일시 정지됩니다.',
    'gpu.restoring': '그래픽을 복원하는 중…',
    'gpu.reload': '게임 다시 불러오기',
  },
  vi: {
    'fatal.title': 'Không thể khởi động STEELWAKE',
    'fatal.webgpu': 'Thiết bị hoặc trình duyệt này không hỗ trợ WebGPU. Hãy dùng Chrome hoặc Edge mới nhất, Safari 26 trở lên, hoặc Firefox 141 trở lên.',
    'fatal.generic': 'Đã xảy ra lỗi không mong muốn khi tải công cụ 3D. Hãy tải lại trang rồi thử lại.',
    'fatal.back': 'Về màn hình chính',
    'view.label': 'Khung cảnh trận đánh',
    'gpu.title': 'Đồ họa bị gián đoạn',
    'gpu.text': 'Thiết bị đồ họa đã được khởi động lại. Trận đánh tạm dừng trong khi khôi phục hình ảnh 3D.',
    'gpu.restoring': 'Đang khôi phục đồ họa…',
    'gpu.reload': 'Tải lại trò chơi',
  },
};

/** Boot/app-shell string in the current language (English fallback). */
export function bootText(key: BootKey, lang: Lang = getLang()): string {
  return (BOOT_STRINGS[lang] ?? BOOT_STRINGS.en)[key] ?? BOOT_STRINGS.en[key];
}
